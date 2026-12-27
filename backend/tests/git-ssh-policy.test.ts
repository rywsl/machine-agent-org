import { expect, test } from "bun:test";
import { createServer } from "node:net";
import { generateKeyPairSync, randomUUID, sign, verify } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadDeployKeySigner, parseGitRemote } from "../src/git-credentials";
import { openGitSshCredential, sshFingerprint } from "../src/git-ssh-policy";
import { GitProjection } from "../src/git-projection";
import { loadRepository } from "../src/git-gateway";
import { GitRepository } from "../src/git-core/repository";
import { encodeAdvertisement, encodePktLine, encodeSideBand, parseReceivePackCommands, parseUploadPackRequest, pktFlush } from "../src/git-core/protocol";
import { readSshString, sshString, sshU32 } from "../src/git-core/ssh/wire";
import { createSshAgentChannelFromEnvironment } from "../src/git-core/ssh/agent";
import { createApp } from "../src/server";
import { createAsyncApp } from "../src/async-server";
import type { ManagementPlane } from "../src/management-plane";
import { VaultStore } from "../src/vault";
import { publicBlob, sshTestServer } from "./ssh-git-server";

const branch = "refs/heads/main";
const tracking = "refs/remotes/origin/main";
const repoId = "orders";

async function fixture(root: string) {
  const source = await GitRepository.init(join(root, "source"));
  const blob = await source.objects.write({ kind: "blob", body: Buffer.from("original\n") });
  const tree = await source.objects.write({ kind: "tree", body: Buffer.concat([Buffer.from("100644 README\0"), Buffer.from(blob, "hex")]) });
  const initial = await source.commit({ tree, author: "Fixture <fixture@example.invalid> 1 +0000", message: "Initial\n" });
  await source.refs.update(branch, initial, null);
  let tip = initial;
  let pushes = 0;
  const server = await sshTestServer({
    advertise(command) {
      expect(["git-upload-pack 'team/repo.git'", "git-receive-pack 'team/repo.git'"]).toContain(command);
      return encodeAdvertisement({ protocol: 0, refs: [{ name: branch, oid: tip }],
        capabilities: new Set(["report-status", "side-band-64k", "ofs-delta"]), shallow: new Set(), symrefs: new Map() });
    },
    async reply(command, request) {
      if (command.startsWith("git-upload-pack")) {
        expect(parseUploadPackRequest(request)).toMatchObject({ wants: [tip], done: true });
        return Buffer.concat([encodePktLine(Buffer.from("NAK\n")), encodeSideBand(1, await source.exportPack([tip])), pktFlush()]);
      }
      if (request.equals(pktFlush())) return Buffer.alloc(0);
      const { commands, pack } = parseReceivePackCommands(request);
      expect(commands).toHaveLength(1);
      expect(commands[0]).toMatchObject({ ref: branch, oldOid: tip });
      await source.importPack(pack);
      await source.refs.update(branch, commands[0].newOid, tip);
      tip = commands[0].newOid;
      pushes++;
      const report = Buffer.concat([encodePktLine(Buffer.from("unpack ok\n")), encodePktLine(Buffer.from("ok " + branch + "\n")), pktFlush()]);
      return Buffer.concat([encodeSideBand(1, report), pktFlush()]);
    },
  });
  const pin = { host: server.remote.host, port: server.remote.port, algorithm: "ssh-ed25519", fingerprint: sshFingerprint(server.hostKeyBlob) };
  const identity = { identityId: "orders-reader", fingerprint: sshFingerprint(server.userKeyBlob) };
  const connection = { account: "git", url: server.remote.canonical, write: true };
  return { server, pin, identity, connection, source, initial, get pushes() { return pushes; } };
}

function requests(management: ManagementPlane) {
  const url = "http://localhost/api/v1/git/";
  return async (operation: string, data?: Record<string, unknown>) => {
    const response = await management.admin(new Request(url + operation, data && {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ repoId, requestId: randomUUID(), ...data }),
    }), true);
    return await response.json() as Record<string, any>;
  };
}

test("default application persists deploy key passphrases in Vault and verifies SSH fetch and push after restart", async () => {
  const root = await mkdtemp(join(tmpdir(), "mao-pinned-deploy-"));
  const f = await fixture(root);
  const passphrase = "fixture-" + randomUUID();
  const pem = f.server.userKeys.privateKey.export({ type: "pkcs8", format: "pem", cipher: "aes-256-cbc", passphrase });
  const open = () => createApp({ storageRoot: root, dbPath: join(root, "factory.db"), legacyPath: ":memory:", dispatchWork: false,
    vault: new VaultStore(join(root, "vault.json"), join(root, "vault.key")) });
  let app = open();
  try {
    await mkdir(join(root, "git-keys"), { mode: 0o700 });
    const keyPath = join(root, "git-keys", repoId + ".key");
    await writeFile(keyPath, pem, { mode: 0o600 });
    let send = requests(app.management);
    await send("repositories", {});
    const { result: { connectionId } } = await send("connect", { ...f.connection, login: "deploy-key" });
    const registration = { connectionId, pin: f.pin, identities: [f.identity], expectedPolicyId: null };
    expect(await send("ssh-policy", { ...registration, privateKey: pem })).toEqual({ code: "GIT_GRANT_INVALID" });
    expect(await send("ssh-policy", registration)).toEqual({ code: "GIT_DEPLOY_KEY_LOCKED" });
    expect(await send("ssh-policy", { ...registration, passphrase: "wrong" })).toEqual({ code: "GIT_DEPLOY_KEY_LOCKED" });
    expect(await send("ssh-policy", { ...registration, passphrase,
      identities: [{ ...f.identity, fingerprint: f.pin.fingerprint }] })).toEqual({ code: "GIT_IDENTITY_INVALID" });
    const input = { ...registration, passphrase, requestId: randomUUID() };
    const saved = await send("ssh-policy", input);
    expect(saved).toMatchObject({ replay: false, result: { connectionId } });
    const policyId = saved.result.policyId;
    expect(await send("ssh-policy", input)).toMatchObject({ replay: true, result: { policyId } });
    expect(await send("ssh-policy", { ...input, requestId: randomUUID() })).toEqual({ code: "GIT_REF_MOVED" });
    expect(app.vault.refs()).toHaveLength(1);
    await app.shutdown();
    app = open();
    send = requests(app.management);
    const view = await send("repositories");
    expect(view.repositories[0].remote.sshPolicy).toMatchObject({ policyId, pin: f.pin, identities: [f.identity] });
    expect(JSON.stringify(view)).not.toContain("vault://");
    expect(await send("fetch", {})).toMatchObject({ result: { refs: { [tracking]: f.initial } } });
    const { git, db } = await app.management.start();
    const gateway = await git();
    const repo = await loadRepository(db, repoId);
    const commit = await GitProjection.with(gateway.blob, repo, async git => {
      const id = await git.exportRevision(new Map([["README", Buffer.from("updated\n")]]), "new", [f.initial], new Map());
      await git.repository.refs.update(branch, id, null);
      await gateway.publish(repo, await git.snapshot("push"), "git.receive", randomUUID(), "administrator", async () => undefined);
      return id;
    });
    const push = { branch: "main", oid: commit, expectedRemoteOid: f.initial, requestId: randomUUID() };
    expect(await send("push", push)).toMatchObject({ status: "confirmed", oid: commit });
    expect(await send("push", push)).toMatchObject({ replay: true, status: "confirmed" });
    expect(f.pushes).toBe(1);
    expect((await f.source.files(commit)).get("README")?.data?.toString()).toBe("updated\n");
    expect(await db.query("SELECT identity_id FROM management_git_identity_matches").all()).toEqual([{ identity_id: f.identity.identityId }]);
    const persisted = JSON.stringify([view, await db.query("SELECT remote_json FROM management_git_repositories").all(),
      await db.query("SELECT * FROM management_intents").all(), await readFile(join(root, "vault.json"), "utf8")]);
    for (const secret of [passphrase, "BEGIN ENCRYPTED PRIVATE KEY", keyPath]) expect(persisted).not.toContain(secret);
    await writeFile(keyPath, generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }));
    expect(await send("fetch", {})).toEqual({ code: "GIT_IDENTITY_INVALID" });
    const revoke = { connectionId, expectedPolicyId: policyId, requestId: randomUUID() };
    expect(await send("ssh-revoke", revoke)).toMatchObject({ replay: false, result: { policyId: null } });
    expect(await send("ssh-revoke", revoke)).toMatchObject({ replay: true });
    expect(app.vault.refs()).toEqual([]);
    expect(await db.query("SELECT * FROM management_git_identity_matches").all()).toEqual([]);
    expect(await send("fetch", {})).toEqual({ code: "GIT_LOGIN_REQUIRED" });
  } finally {
    await app.shutdown();
    await f.server.close();
    await rm(root, { recursive: true, force: true, maxRetries: 4 });
  }
});

test("async application restricts the local SSH agent to live grants and caches only verified identities", async () => {
  const root = await mkdtemp(join(tmpdir(), "mao-agent-"));
  const path = process.platform === "win32" ? "\\\\.\\pipe\\mao-ssh-agent-" + randomUUID() : join(root, "agent.sock");
  const f = await fixture(root);
  const other = publicBlob(generateKeyPairSync("ed25519").publicKey);
  const refused = { identityId: "refused", fingerprint: sshFingerprint(other) };
  const signatures: string[] = [];
  let onSign: (() => Promise<void>) | undefined;
  let agentError: unknown;
  const agent = createServer(socket => {
    let buffer = Buffer.alloc(0);
    socket.on("data", chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length < 4 || buffer.length < 4 + buffer.readUInt32BE(0)) return;
      void (async () => {
        const message = readSshString(buffer, 0);
        expect(message.next).toBe(buffer.length);
        const packet = message.value;
        if (packet[0] === 11) {
          socket.end(sshString(Buffer.concat([Buffer.from([12]), sshU32(2),
            sshString(other), sshString("other"), sshString(f.server.userKeyBlob), sshString("approved")])));
          return;
        }
        expect(packet[0]).toBe(13);
        const key = readSshString(packet, 1);
        const data = readSshString(packet, key.next);
        expect(packet.readUInt32BE(data.next)).toBe(0);
        signatures.push(sshFingerprint(key.value));
        if (other.equals(key.value)) {
          socket.end(sshString(Buffer.from([5])));
          return;
        }
        expect(f.server.userKeyBlob.equals(key.value)).toBe(true);
        await onSign?.();
        const signature = sign(null, data.value, f.server.userKeys.privateKey);
        const blob = Buffer.concat([sshString("ssh-ed25519"), sshString(signature)]);
        socket.end(sshString(Buffer.concat([Buffer.from([14]), sshString(blob)])));
      })().catch(error => { agentError = error; socket.destroy(); });
    });
  });
  const app = createAsyncApp({ root, env: { MAO_STORAGE_MODE: "local", FACTORY_ROOT: root,
    MAO_SQLITE_DSN: "sqlite://:memory:", ...(process.platform === "win32"
      ? { MAO_GIT_SSH_AGENT_PATH: path } : { SSH_AUTH_SOCK: path }) } });
  try {
    await new Promise<void>((resolve, reject) => { agent.once("error", reject); agent.listen(path, resolve); });
    const send = requests(app.management);
    const { db } = await app.management.start();
    const matches = () => db.query("SELECT identity_id FROM management_git_identity_matches").all();
    await send("repositories", {});
    const connection = { ...f.connection, login: "ssh-agent" };
    expect(await send("connect", { ...connection, sshAgentPath: path })).toEqual({ code: "GIT_HOST_GRANT_INVALID" });
    expect(await send("connect", { ...connection, url: "ssh://git@example.invalid:99999/team/repo" })).toEqual({ code: "GIT_REMOTE_INVALID" });
    const { result: { connectionId } } = await send("connect", connection);
    const registration = { connectionId, expectedPolicyId: null, identities: [refused, f.identity], pin: f.pin };
    expect(await send("ssh-policy", { ...registration, passphrase: "invalid" })).toEqual({ code: "GIT_GRANT_INVALID" });
    for (const pin of [null, { ...f.pin, port: 22 }, { ...f.pin, host: "localhost" }]) {
      expect(await send("ssh-policy", { ...registration, pin })).toEqual({ code: "GIT_SSH_HOST_KEY_UNKNOWN" });
    }
    const changed = await send("ssh-policy", { ...registration, pin: { ...f.pin, fingerprint: f.identity.fingerprint } });
    expect(await send("fetch", {})).toEqual({ code: "GIT_SSH_HOST_KEY_CHANGED" });
    expect(signatures).toEqual([]);
    expect(await matches()).toEqual([]);
    const rotate = { ...registration, expectedPolicyId: changed.result.policyId };
    const approved = await send("ssh-policy", rotate);
    expect(await send("ssh-policy", rotate)).toEqual({ code: "GIT_REF_MOVED" });
    expect(await send("fetch", {})).toMatchObject({ result: { refs: { [tracking]: f.initial } } });
    expect(signatures.splice(0)).toEqual([refused.fingerprint, f.identity.fingerprint]);
    expect(await matches()).toEqual([{ identity_id: f.identity.identityId }]);
    expect(await send("fetch", {})).toMatchObject({ result: { refs: { [tracking]: f.initial } } });
    expect(signatures.splice(0)).toEqual([f.identity.fingerprint]);
    const view = await send("repositories");
    expect(view.repositories[0].remote.sshPolicy.policyId).toBe(approved.result.policyId);
    expect(JSON.stringify(view)).not.toContain(path);
    const replacement = await send("connect", { ...connection, identityId: f.identity.identityId });
    expect(await matches()).toEqual([]);
    expect(await send("ssh-policy", registration)).toEqual({ code: "GIT_LOGIN_REQUIRED" });
    const manual = { ...registration, connectionId: replacement.result.connectionId };
    expect(await send("ssh-policy", { ...manual, identities: [refused] })).toEqual({ code: "GIT_IDENTITY_INVALID" });
    const pinned = await send("ssh-policy", manual);
    expect(await send("fetch", {})).toMatchObject({ result: { refs: { [tracking]: f.initial } } });
    expect(signatures.splice(0)).toEqual([f.identity.fingerprint]);
    onSign = async () => {
      const revoked = await send("ssh-revoke", { connectionId: manual.connectionId, expectedPolicyId: pinned.result.policyId });
      expect(revoked).toMatchObject({ result: { policyId: null } });
    };
    expect(await send("fetch", {})).toEqual({ code: "GIT_LOGIN_REQUIRED" });
    expect(signatures.splice(0)).toEqual([f.identity.fingerprint]);
    expect(await matches()).toEqual([]);
    expect(await send("fetch", {})).toEqual({ code: "GIT_LOGIN_REQUIRED" });
    await send("ssh-policy", manual);
    const remote = (await loadRepository(db, repoId)).remote!;
    remote.sshPolicy!.expiresAt = 0;
    await db.query("UPDATE management_git_repositories SET remote_json=? WHERE repo_id=?").run(JSON.stringify(remote), repoId);
    expect(await send("fetch", {})).toEqual({ code: "GIT_LOGIN_REQUIRED" });
    expect(signatures).toEqual([]);
    onSign = undefined;
    const byFingerprint = await send("connect", { ...connection, identityId: f.identity.fingerprint });
    await send("ssh-policy", { ...registration, connectionId: byFingerprint.result.connectionId });
    expect(await send("fetch", {})).toMatchObject({ result: { refs: { [tracking]: f.initial } } });
    expect(signatures).toEqual([f.identity.fingerprint]);
    if (agentError) throw agentError;
  } finally {
    await app.shutdown();
    await new Promise<void>(resolve => agent.close(() => resolve()));
    await f.server.close();
    await rm(root, { recursive: true, force: true, maxRetries: 4 });
  }
});

test("SSH remote validation rejects ambiguous paths before URL normalization", () => {
  for (const prefix of ["ssh://git@example.invalid/", "git@example.invalid:"]) {
    expect(parseGitRemote(prefix + "team/repo.git")?.canonical).toBe("ssh://git@example.invalid/team/repo.git");
    for (const path of ["team/../repo", "team/./repo", "team/%2e%2e/repo", "team//repo", "$team/repo",
      "team/repo;inject", "team/%2f", "team/-option", "team/repo.git "]) {
      expect(parseGitRemote(prefix + path)).toBeUndefined();
    }
  }
});

test("SSH agent policy accepts only explicit local endpoints and reports unavailability", async () => {
  const remote = parseGitRemote("ssh://git@example.invalid/team/repo.git")!;
  const pin = { host: remote.host, port: remote.port, algorithm: "ssh-ed25519" as const, fingerprint: sshFingerprint(Buffer.from("host")) };
  const identity = { identityId: "test", fingerprint: sshFingerprint(Buffer.from("user")) };
  const root = await mkdtemp(join(tmpdir(), "mao-agent-"));
  const options = { root, remote, login: "ssh-agent" as const, identity, pin, authorize: async () => {} };
  try {
    for (const path of ["agent.sock", "\\\\remote\\pipe\\agent", "//remote/agent", "/bad\nagent",
      process.platform === "win32" ? "/tmp/agent.sock" : "\\\\.\\pipe\\agent"]) {
      expect(() => createSshAgentChannelFromEnvironment({ path })).toThrow("SSH agent endpoint is unavailable");
      await expect(openGitSshCredential({ ...options, agentPath: path })).rejects.toMatchObject({ code: "GIT_SSH_AGENT_UNAVAILABLE" });
    }
    await expect(openGitSshCredential(options)).rejects.toMatchObject({ code: "GIT_SSH_AGENT_UNAVAILABLE" });
    const missing = process.platform === "win32" ? "\\\\.\\pipe\\mao-missing-" + randomUUID() : join(root, "missing.sock");
    await expect(openGitSshCredential({ ...options, agentPath: missing })).rejects.toMatchObject({ code: "GIT_SSH_AGENT_UNAVAILABLE" });
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 4 });
  }
});

test("RSA SHA-2 and P-256 deploy keys sign once per pinned host verification", async () => {
  const root = await mkdtemp(join(tmpdir(), "mao-deploy-"));
  const remote = parseGitRemote("ssh://git@example.invalid/team/repo.git")!;
  const hostKey = publicBlob(generateKeyPairSync("ed25519").publicKey);
  const pin = { host: remote.host, port: remote.port, algorithm: "ssh-ed25519" as const, fingerprint: sshFingerprint(hostKey) };
  const data = Buffer.from("SSH user authentication fixture");
  try {
    await mkdir(join(root, "git-keys"), { mode: 0o700 });
    const keys = [generateKeyPairSync("rsa", { modulusLength: 2048 }), generateKeyPairSync("ec", { namedCurve: "prime256v1" })];
    for (const pair of keys) {
      const pem = pair.privateKey.export({ format: "pem", type: "pkcs8" });
      await writeFile(join(root, "git-keys", repoId + ".key"), pem, { mode: 0o600 });
      const local = loadDeployKeySigner(root, repoId);
      const identity = { identityId: "test", fingerprint: sshFingerprint(local.publicKeyBlob) };
      await local.close();
      const { signer, hostKeyPolicy } = await openGitSshCredential({ root, repoId, remote, login: "deploy-key",
        identity, pin, authorize: async () => {} });
      const rsa = pair.publicKey.asymmetricKeyType === "rsa";
      expect(signer.algorithmNames).toEqual(rsa ? ["rsa-sha2-512", "rsa-sha2-256"] : ["ecdsa-sha2-nistp256"]);
      const approve = () => hostKeyPolicy.allowed(remote.host, remote.port, pin.algorithm, hostKey);
      await approve();
      await expect(signer.sign(data, "ssh-rsa")).rejects.toMatchObject({ code: "GIT_LOGIN_REQUIRED" });
      for (const algorithm of signer.algorithmNames) {
        await approve();
        const signature = Buffer.from(await signer.sign(data, algorithm));
        if (rsa) expect(verify(algorithm.endsWith("512") ? "RSA-SHA512" : "RSA-SHA256", data, pair.publicKey, signature)).toBe(true);
        else {
          const r = readSshString(signature, 0);
          const s = readSshString(signature, r.next);
          expect(s.next).toBe(signature.length);
          const field = (n: Buffer) => Buffer.concat([Buffer.alloc(32), n]).subarray(-32);
          expect(verify("SHA256", data, { key: pair.publicKey, dsaEncoding: "ieee-p1363" },
            Buffer.concat([field(r.value), field(s.value)]))).toBe(true);
        }
        await expect(signer.sign(data, algorithm)).rejects.toMatchObject({ code: "GIT_LOGIN_REQUIRED" });
      }
      await approve();
      await signer.close();
      await expect(signer.sign(data, signer.algorithmNames[0])).rejects.toMatchObject({ code: "GIT_LOGIN_REQUIRED" });
    }
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 4 });
  }
});
