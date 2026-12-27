import { expect, test } from "bun:test";
import { randomUUID, sign } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitRepository } from "../src/git-core/repository";
import { SHA256_FORMAT } from "../src/git-core/types";
import { encodeAdvertisement, encodePktLine, parseReceivePackCommands, parseUploadPackRequest, pktFlush } from "../src/git-core/protocol";
import { readSshString, sshString, sshU32 } from "../src/git-core/ssh/wire";
import { sshFingerprint } from "../src/git-ssh-policy";
import { executeHostGit } from "../src/host-git";
import { gitTarget } from "../src/host-git-protocol";
import { provisionHostGitSecret } from "../src/host-git-secret";
import { OwnerResources } from "../src/owner-resources";
import { digestBytes } from "../src/legacy/foundation";
import { sshTestServer } from "./ssh-git-server";
import { gitHttpResponse } from "./git-http-response";

const base = { hostId: "host-one", scope: "site", account: "git", branch: "release", repoId: "project", enabled: true };
const ref = "refs/heads/release";
const signal = new AbortController().signal;

test("paired Git Vault binds the precise HTTPS target, fences rotation and rejects legacy manager", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "mao-owner-vault-")));
  const original = globalThis.fetch;
  const context = { root, resourceId: "reader", hostId: base.hostId, scope: base.scope, authorize: async () => {} };
  const rule = { ...base, login: "token", identityId: "local-owner", url: "https://forge.invalid:9443/group/orders.git" };
  const policy = async (fields: Record<string, unknown>) => writeFile(join(root, "git.json"), JSON.stringify({ reader: fields }));
  const owner = new OwnerResources(root, base.hostId, "private", { git: executeHostGit });
  const read = () => executeHostGit({ operation: "git.read" }, signal, context);
  const secret = randomUUID();
  const oid = "3".repeat(64);
  let calls = 0;
  try {
    await policy(rule);
    expect(await owner.report()).toHaveLength(0);
    const cli = Bun.spawnSync([process.execPath, "--no-env-file", "tools/execution-node.ts", "git-secret", "reader"],
      { env: { ...process.env, MAO_NODE_ROOT: root }, stdin: Buffer.from(secret + "\r\n"), stdout: "pipe", stderr: "pipe" });
    expect(cli.exitCode).toBe(0);
    const report = await owner.report();
    expect(report).toHaveLength(1);
    const output = JSON.stringify(report) + cli.stdout.toString() + cli.stderr.toString() + await readFile(join(root, "git-vault.json"), "utf8");
    for (const hidden of [secret, rule.url, rule.identityId]) expect(output).not.toContain(hidden);
    globalThis.fetch = (async (input, init) => {
      calls++;
      expect(String(input)).toBe(rule.url + "/info/refs?service=git-upload-pack");
      expect(init?.redirect).toBe("error");
      expect(new Headers(init?.headers).get("authorization")).toBe("Basic " + Buffer.from("git:" + secret).toString("base64"));
      return gitHttpResponse(String(input), encodeAdvertisement({ service: "git-upload-pack", protocol: 1,
        refs: [{ name: ref, oid }], capabilities: new Set(), symrefs: new Map(), shallow: new Set() }));
    }) as typeof fetch;
    expect(await read()).toEqual({ oid });
    const approval = { kind: "host" as const, service: "git" as const, resourceId: "reader", grantVersion: 1, ownerVersion: report[0]!.ownerVersion };
    await owner.check(approval, base.scope);
    await expect(executeHostGit({ operation: "git.read" }, signal, { ...context, gitAction: "git.push" })).rejects.toThrow();
    await expect(executeHostGit({ operation: "git.read" }, signal, { ...context, authorize: undefined })).rejects.toHaveProperty("code", "EXECUTION_FENCED");
    let checks = 0;
    await expect(executeHostGit({ operation: "git.read" }, signal, { ...context, authorize: async () => {
      if (++checks === 2) throw Error("revoked while loading credential");
    } })).rejects.toThrow("revoked while loading credential");
    provisionHostGitSecret(root, "reader", randomUUID());
    await expect(owner.check(approval, base.scope)).rejects.toHaveProperty("code", "HOST_OWNER_REQUIRED");
    await policy({ ...rule, url: "https://other.invalid/group/orders.git" });
    await expect(read()).rejects.toHaveProperty("code", "GIT_LOGIN_REQUIRED");
    await policy({ ...rule, expiresAt: 1 });
    await expect(read()).rejects.toHaveProperty("code", "GIT_LOGIN_REQUIRED");
    await policy({ ...base, login: "manager", url: rule.url });
    await expect(read()).rejects.toHaveProperty("code", "GIT_CREDENTIAL_PROVIDER_UNSUPPORTED");
    expect(calls).toBe(1);
  } finally {
    globalThis.fetch = original;
    await rm(root, { recursive: true, force: true, maxRetries: 4 });
  }
});

test("paired SSH validates host pins and local identities for encrypted deploy-key and agent SHA-256 transfers", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "mao-owner-ssh-")));
  const source = await GitRepository.init(join(root, "remote"), SHA256_FORMAT);
  const tree = await source.objects.write({ kind: "tree", body: Buffer.alloc(0) });
  const author = "Owner <owner@example.invalid> 946684800 +0000";
  const initial = await source.commit({ author, tree, message: "initial" });
  const other = await source.commit({ author, tree, message: "other" });
  const next = await source.commit({ author, tree, message: "next", parents: [initial] });
  let tip = initial, pushes = 0, signatures = 0;
  const server = await sshTestServer({
    advertise() {
      return encodeAdvertisement({ protocol: 0, objectFormat: "sha256",
        refs: [{ name: "refs/heads/main", oid: other }, { name: ref, oid: tip }],
        capabilities: new Set(["report-status"]), symrefs: new Map([["HEAD", "refs/heads/main"]]), shallow: new Set() });
    },
    async reply(command, bytes) {
      if (bytes.equals(pktFlush())) return Buffer.alloc(0);
      if (command.startsWith("git-upload-pack")) {
        expect(parseUploadPackRequest(bytes, "sha256").wants).toEqual([tip]);
        return Buffer.concat([encodePktLine(Buffer.from("NAK\n")), await source.exportPack([tip, other])]);
      }
      const { commands, pack } = parseReceivePackCommands(bytes, "sha256");
      expect(commands).toHaveLength(1);
      expect(commands[0]).toMatchObject({ ref, oldOid: tip, newOid: next });
      expect((await source.importPack(pack)).objects.has(other)).toBe(false);
      pushes++;
      tip = next;
      return Buffer.concat([encodePktLine(Buffer.from("unpack ok\n")), encodePktLine(Buffer.from("ok " + ref + "\n")), pktFlush()]);
    },
  });
  const pin = { host: server.remote.host, port: server.remote.port, algorithm: "ssh-ed25519", fingerprint: sshFingerprint(server.hostKeyBlob) };
  const identity = { identityId: "key-one", fingerprint: sshFingerprint(server.userKeyBlob) };
  const agentPath = process.platform === "win32" ? "\\\\.\\pipe\\mao-test-" + randomUUID() : join(root, "agent.sock");
  const agent = createServer(socket => {
    let input = Buffer.alloc(0);
    socket.on("data", part => {
      input = Buffer.concat([input, Buffer.from(part)]);
      if (input.length < 4 || input.length < 4 + input.readUInt32BE(0)) return;
      if (input[4] === 11) {
        socket.write(sshString(Buffer.concat([Buffer.from([12]), sshU32(2), sshString(server.hostKeyBlob), sshString("other"),
          sshString(server.userKeyBlob), sshString("approved")])));
      } else {
        const key = readSshString(input, 5);
        expect(key.value).toEqual(server.userKeyBlob);
        const data = readSshString(input, key.next);
        const signed = sign(null, data.value, server.userKeys.privateKey);
        signatures++;
        socket.write(sshString(Buffer.concat([Buffer.from([14]), sshString(Buffer.concat([sshString("ssh-ed25519"), sshString(signed)]))])));
      }
    });
  });
  const url = server.remote.canonical;
  const deploy = { ...base, url, login: "deploy-key", pin, identity, passphraseId: "owner-key", action: "git.fetch" };
  const agentRule = { ...base, url, login: "ssh-agent", pin, identity, agentPath };
  const policy = async (reader = deploy, inspector = agentRule) => writeFile(join(root, "git.json"), JSON.stringify({
    reader, inspector, writer: { ...deploy, action: "git.push" },
  }));
  const context = { root, hostId: base.hostId, scope: base.scope, repoId: base.repoId, connectionId: "bound", authorize: async () => {} };
  const invoke = (step: "fetch" | "stage" | "push", fields: Record<string, unknown> = {}, effect = false) => {
    const action = step === "fetch" ? "git.fetch" : "git.push";
    return executeHostGit({ target: gitTarget(base.repoId, action, deploy.login, base.account, url, ref), operation: "git." + step, ...fields },
      signal, { ...context, resourceId: step === "fetch" ? "reader" : "writer", gitStep: step, gitAction: action,
        ...(effect && { effect: { effectId: "authorized", epoch: "current", fence: 1, expiresAt: Date.now() + 60000 } }) });
  };
  try {
    await new Promise<void>((resolve, reject) => { agent.once("error", reject); agent.listen(agentPath, resolve); });
    const passphrase = randomUUID();
    const pem = server.userKeys.privateKey.export({ format: "pem", type: "pkcs8", cipher: "aes-256-cbc", passphrase });
    await mkdir(join(root, "git-keys"), { mode: 0o700 });
    await writeFile(join(root, "git-keys", base.repoId + ".key"), pem, { mode: 0o600 });
    await policy();
    provisionHostGitSecret(root, "reader", passphrase);
    const owner = new OwnerResources(root, base.hostId, "secret", { git: executeHostGit });
    const report = await owner.report();
    expect(report).toHaveLength(3);
    for (const hidden of [url, passphrase, agentPath, pin.fingerprint, identity.fingerprint, "PRIVATE KEY"]) expect(JSON.stringify(report)).not.toContain(hidden);
    const inspect = () => executeHostGit({ operation: "git.read" }, signal, { ...context, resourceId: "inspector" });
    await policy(deploy, { ...agentRule, pin: { ...pin, fingerprint: identity.fingerprint } });
    await expect(inspect()).rejects.toHaveProperty("code", "GIT_SSH_HOST_KEY_CHANGED");
    expect(signatures).toBe(0);
    await policy();
    expect(await inspect()).toEqual({ oid: initial });
    expect(signatures).toBe(1);
    expect(server.seenCommand).toBe("git-upload-pack 'team/repo.git'");
    const fetched = await invoke("fetch");
    expect(fetched).toMatchObject({ oid: initial, digest: digestBytes(await source.exportPack([initial])) });
    const pack = await source.exportPack([next]);
    await invoke("stage", { oid: next, size: pack.length, digest: digestBytes(pack), index: 0, chunk: pack.toString("base64") });
    await expect(invoke("push", { oid: next, expectedRemoteOid: initial })).rejects.toThrow();
    await expect(invoke("push", { oid: next, expectedRemoteOid: "1".repeat(40) }, true)).rejects.toHaveProperty("code", "GIT_PACK_INVALID");
    expect(pushes).toBe(0);
    expect(await invoke("push", { oid: next, expectedRemoteOid: initial }, true)).toEqual({ oid: next });
    expect(pushes).toBe(1);
    expect(tip).toBe(next);
  } finally {
    await new Promise<void>(resolve => agent.close(() => resolve()));
    await server.close();
    await rm(root, { recursive: true, force: true, maxRetries: 4 });
  }
});
