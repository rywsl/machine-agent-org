// @external-acceptance-file
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { loadDeployKeySigner } from "../src/git-credentials";
import { TcpSshSessionFactory } from "../src/git-core/ssh/client";
import { sshDigest } from "../src/ssh-machine";
import type { SshMachineServiceOptions } from "../src/ssh-machine-service";
import { createApp } from "../src/server";
import { createAsyncApp } from "../src/async-server";
import { runSshCommand } from "../src/cli";

// The oracle is disposable and listens only on loopback. No system SSH client
// is used. Drop precisely one acknowledgement after OpenSSH completes rename.
test.skipIf(!process.env.MAO_TEST_SSHD)("SSH Machine publishes and reconciles immutable project bundles on a disposable OpenSSH server", { timeout: 60_000 }, async () => {
  const sshd = process.env.MAO_TEST_SSHD;
  if (!sshd?.startsWith("/") || process.platform === "win32" || !process.getuid?.()) throw new Error("Set MAO_TEST_SSHD to an absolute sshd path as a non-root Unix user");
  const root = mkdtempSync(join(homedir(), ".mao-ssh-"));
  const env = { PATH: "/usr/bin:/bin:/usr/local/bin", HOME: root };
  const run = (...args: string[]) => {
    const result = Bun.spawnSync(args, { cwd: root, env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 10_000 });
    if (result.exitCode !== 0) throw new Error(Buffer.from(result.stderr).toString());
    return Buffer.from(result.stdout).toString().trim();
  };
  const host = "127.0.0.1", projectId = "project-ssh", credentialRef = "vault://ssh/ephemeral";
  const releases = join(root, "releases");
  const allowed = join(root, "allowed");
  let daemon: ReturnType<typeof Bun.spawn> | undefined;
  try {
    if (!/^\/[a-zA-Z0-9._/-]+$/.test(root)) throw new Error("Use a simple absolute home directory");
    const user = run("id", "-un");
    const reservation = Bun.serve({ hostname: host, port: 0, fetch: () => new Response() });
    const port = reservation.port;
    reservation.stop(true);
    mkdirSync(join(root, "git-keys"), { mode: 0o700 });
    mkdirSync(releases, { mode: 0o700 });
    run("ssh-keygen", "-q", "-t", "ed25519", "-f", "host", "-N", "");
    run("ssh-keygen", "-q", "-t", "ecdsa", "-b", "256", "-m", "PEM", "-f", "git-keys/test.key", "-N", "");
    const key = readFileSync(join(root, "git-keys/test.key.pub"));
    const blob = Buffer.from(readFileSync(join(root, "host.pub"), "utf8").split(" ")[1]!, "base64");
    const fingerprint = "SHA256:" + createHash("sha256").update(blob).digest("base64").replace(/=+$/, "");
    writeFileSync(allowed, key, { mode: 0o600 });
    const pid = join(root, "test.pid");
    writeFileSync(join(root, "sshd_config"), [
      "ListenAddress " + host, "Port " + port, "PidFile " + pid, "HostKey " + join(root, "host"),
      "AuthorizedKeysFile " + allowed, "AllowUsers " + user, "AuthenticationMethods publickey",
      "DisableForwarding yes", "PermitTTY no", "PasswordAuthentication no", "PermitRootLogin no", "",
    ].join("\n"));
    const child = Bun.spawn([sshd, "-D", "-e", "-f", join(root, "sshd_config")], { cwd: root, env, stdin: "ignore", stdout: "ignore", stderr: "pipe" });
    daemon = child;
    for (let n = 0; n < 200 && !existsSync(pid); n++) await Bun.sleep(10);
    if (!existsSync(pid)) {
      child.kill();
      throw new Error("sshd startup failed " + await new Response(child.stderr).text());
    }
    const archive = Buffer.alloc(128 * 1024 + 3);
    for (let i = 0; i < archive.length; i++) archive[i] = i % 256;
    const scriptBundleDigest = sshDigest("test-script");
    let dropped = false, writes = 0, connections = 0, vaultEnabled = true;
    const tcp = new TcpSshSessionFactory();
    const sshMachine: SshMachineServiceOptions = {
      remoteRoot: () => releases,
      resolveCredential: async (ref, server) => {
        if (!vaultEnabled || ref !== credentialRef || server.projectId !== projectId || server.host !== host || server.port !== port || server.user !== user) throw new Error("Missing credential");
        return loadDeployKeySigner(root, "test");
      },
      resolveSource: async ({ projectId, sourceRevision }) => ({ projectId, sourceRevision: sourceRevision!, archive }),
      authorizeScript: async input => input.projectId === projectId && input.generation === 1 && input.scriptBundleDigest === scriptBundleDigest
        && input.scriptVersionId === "script:v1" && input.leaseToken === "operator-lease" && (!input.write || input.operation === "project.upload"),
      factory: {
        async connect(...args) {
          connections++;
          const channel = await tcp.connect(...args);
          return {
            close: () => channel.close(),
            exec: (...call) => channel.exec(...call),
            async execDuplex(command, options) {
              if (command.includes("mkdir -m") || command.includes("mv -nT")) writes++;
              const response = await channel.execDuplex(command, options);
              if (!dropped && command.includes("mv -nT") && command.includes("/release-2.mao-stage-") && !command.includes(".mao-upload-")) {
                dropped = true;
                throw new Error("SSH disconnected");
              }
              return response;
            },
          };
        },
      },
    };
    const sync = createApp({ dbPath: ":memory:", legacyPath: ":memory:", dispatchWork: false, sshMachine });
    const asyncRoot = join(root, "async");
    const asyncApp = createAsyncApp({ root: asyncRoot, env: { MAO_STORAGE_MODE: "local", FACTORY_ROOT: asyncRoot, MAO_SQLITE_DSN: "sqlite://:memory:" }, sshMachine });
    try {
      for (const asyncMode of [false, true]) {
        const app = asyncMode ? asyncApp : sync;
        const prefix = asyncMode ? "/api/async/ssh" : "/api/v1/ssh";
        const send = async (route: string, input?: unknown, status = 201) => {
          const response = await app.fetch(new Request("http://localhost" + prefix + route, {
            method: input === undefined ? "GET" : "POST", headers: { "content-type": "application/json" },
            body: input === undefined ? undefined : JSON.stringify(input),
          }));
          const text = await response.text();
          expect(text).not.toMatch(/vault:\/\/|operator-lease|leaseToken|PRIVATE KEY/);
          if (response.status !== status) throw new Error(route + " returned " + response.status + " " + text.slice(0, 1000));
          return JSON.parse(text);
        };
        const register = async (pin: string) => {
          const { server } = await send("/servers", { projectId, host, user, port, credentialRef, hostKeyPin: { host, port, algorithm: "ssh-ed25519", fingerprint: pin } });
          const { machine } = await send("/machines", { projectId, serverId: server.serverId });
          return machine;
        };
        const { serverId, machineId } = await register(fingerprint);
        const machine = "/machines/" + machineId;
        expect((await send(machine + "/health", {}, 200)).result.output).toBe("Linux");
        const script = { scriptVersionId: "script:v1", scriptBundleDigest, leaseToken: "operator-lease", generation: 1 };
        const read = { skillId: "linux.audit", skillVersion: "1.0.0", operation: "system_version" };
        await send(machine + "/skills", read);
        for (const requestId of ["audit-1", "audit-2"]) {
          const call = await send(machine + "/call", { ...script, ...read, requestId });
          expect(call.result.output).toBe(run("uname", "-sr"));
          expect((await send("/receipts/" + call.receipt.receiptId, undefined, 200)).receipt).toMatchObject({ requestId, machineId, status: "completed" });
        }
        const write = { skillId: "project.bundle", skillVersion: "1.0.0", operation: "project.upload" };
        await send(machine + "/skills", { ...write, effect: "write", writeAllowed: true });
        if (!asyncMode) {
          expect(await runSshCommand(["project-upload", projectId, machineId, "--source-revision", "rev-1", "--request-id", "cli-upload"], sync)).toBe(0);
          const receipt = (await send("/transfers", undefined, 200)).transfers[0];
          expect(receipt).toMatchObject({ requestId: "cli-upload", status: "verified", archiveDigest: sshDigest(archive), archiveSize: archive.length, hostKeyFingerprint: fingerprint });
          expect(readFileSync(join(releases, "release-1/bundle")).equals(archive)).toBe(true);
          const manifest = readFileSync(join(releases, "release-1/manifest"));
          expect(sshDigest(manifest)).toBe(receipt.manifestDigest);
          expect(JSON.parse(manifest.toString())).toMatchObject({ transferId: receipt.transferId, machineId, serverId });
          const conflict = await send("/commands/project.upload", { projectId, machineId, sourceRevision: 1, requestId: "no-clobber" }, 409);
          expect(conflict.code).toBe("SSH_PUBLISH_REFUSED");
          expect(readFileSync(join(releases, "release-1/manifest")).equals(manifest)).toBe(true);
          const payload = { ...script, ...write, args: { sourceRevision: 2 }, requestId: "lost-ack" };
          const unknown = await send(machine + "/call", payload, 503);
          expect(dropped).toBe(true);
          expect(unknown.result.status).toBe("unknown");
          const count = writes;
          expect((await send(machine + "/call", payload, 503)).result.transferId).toBe(unknown.result.transferId);
          const route = "/transfers/" + unknown.result.transferId + "/reconcile";
          const path = join(releases, "release-2/manifest");
          const backup = readFileSync(path);
          writeFileSync(path, "stale");
          expect((await send(route, {}, 503)).transfer.status).toBe("needs_reconcile");
          writeFileSync(path, backup);
          const reconciled = await send("/commands/server.reconcile", { projectId, machineId: serverId, transferId: unknown.result.transferId });
          expect(reconciled.result.status).toBe("verified");
          expect(reconciled.result.reconcileReceiptId).toBeTruthy();
          expect(readFileSync(join(releases, "release-2/bundle")).equals(archive)).toBe(true);
          expect(writes).toBe(count);
        } else {
          const published = await send(machine + "/call", { ...script, ...write, args: { sourceRevision: 3 }, requestId: "script-upload" });
          expect(published.result.status).toBe("verified");
          expect(readFileSync(join(releases, "release-3/bundle")).equals(archive)).toBe(true);
        }
        const other = await register("SHA256:" + "A".repeat(43));
        expect((await send("/machines/" + other.machineId + "/health", {}, 409)).code).toBe("SSH_HOST_KEY_CHANGED");
        writeFileSync(allowed, "");
        expect((await send(machine + "/health", {}, 503)).code).toBe("SSH_CREDENTIAL_UNAVAILABLE");
        writeFileSync(allowed, key);
        expect((await send(machine + "/health", {}, 200)).result.output).toBe("Linux");
        const before = connections;
        vaultEnabled = false;
        expect((await send(machine + "/health", {}, 503)).code).toBe("SSH_CREDENTIAL_UNAVAILABLE");
        vaultEnabled = true;
        await send("/servers/" + serverId + (asyncMode ? "/revoke-credential" : "/revoke"), {}, 200);
        expect((await send(machine + "/health", {}, 409)).code).toBe("SSH_SERVER_REVOKED");
        expect(connections).toBe(before);
      }
    } finally {
      await asyncApp.shutdown();
      await sync.shutdown();
    }
  } finally {
    if (daemon) { daemon.kill(); await daemon.exited; }
    rmSync(root, { recursive: true, force: true });
  }
});
