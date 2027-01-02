// @external-acceptance-file
import { expect, test } from "bun:test";
import { createPrivateKey, generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "../src/db";
import { VaultStore } from "../src/vault";
import { ProfessorRuntime } from "../src/professor-runtime";
import { TcpSshSessionFactory } from "../src/git-core/ssh/client";
import { engineeringCommand } from "../src/performance-engineering";
import { handleSshMachineHttp } from "../src/ssh-machine-http";
import { createSshMachineService } from "../src/ssh-machine-service";
import { sshDigest } from "../src/ssh-machine";
import { frameDeltaBundle, frameDeltaReference } from "../src/ssh-perf";

test.skipIf(!process.env.MAO_TEST_WSL)("Windows Perf Professor transfers and measures a bounded frame project on Ubuntu WSL through SSH Machine", { timeout: 90_000 }, async () => {
  const distro = process.env.MAO_TEST_WSL!;
  if (process.platform !== "win32" || !/^Ubuntu(?:-\d\d\.\d\d)?$/.test(distro)) throw new Error("Set MAO_TEST_WSL to the local Ubuntu distribution on Windows");
  const pair = generateKeyPairSync("ed25519");
  const keyBlob = Buffer.concat([Buffer.from("0000000b7373682d6564323535313900000020", "hex"), Buffer.from(pair.publicKey.export({ format: "jwk" }).x!, "base64url")]);
  const root = mkdtempSync(join(tmpdir(), "mao-perf-ssh-"));
  const store = new SqliteStore(":memory:", ":memory:");
  const repo = store.professorDevelopment;
  const oracle = Bun.spawn(["wsl.exe", "-d", distro, "--exec", "/usr/local/bin/bun", "--no-env-file",
    "backend/tests/ssh-performance-wsl.ts", keyBlob.toString("base64")], { cwd: join(import.meta.dir, "../.."), stdin: "pipe",
    stdout: "pipe", stderr: "inherit", windowsHide: true, timeout: 80_000 });
  let stopped = false;
  const stop = async () => {
    if (!stopped) {
      stopped = true;
      oracle.stdin.end();
      expect(await oracle.exited).toBe(0);
    }
  };
  try {
    const stream = oracle.stdout.getReader();
    let line = "";
    while (!line.includes("\n")) {
      const chunk = await stream.read();
      if (chunk.done) throw new Error("Could not start WSL sshd");
      line += Buffer.from(chunk.value).toString();
    }
    const { host, port, fingerprint, user, releases } = JSON.parse(line.trim());
    expect(host).toBe("127.0.0.1");
    const projectId = "perf-ssh", machineId = "ssh-wsl", serverId = "ubuntu";
    const credentialRef = "vault://ssh/benchmark";
    const vault = new VaultStore(join(root, "vault.json"), join(root, "vault.key"), undefined, {});
    vault.put(credentialRef, pair.privateKey.export({ format: "pem", type: "pkcs8" }).toString());
    let state = 42;
    const frame = () => Uint8Array.from({ length: 262144 }, () => {
      state = (Math.imul(1664525, state) + 1013904223) >>> 0;
      return state >>> 24;
    });
    const archive = frameDeltaBundle(frame(), frame());
    const tcp = new TcpSshSessionFactory();
    let writes = 0, executions = 0, dropped = false, enabled = true;
    const scriptBundleDigest = sshDigest("approved-script-v1");
    const service = createSshMachineService(repo, {
      remoteRoot: () => releases,
      resolveSource: async () => ({ projectId, sourceRevision: 1, archive, archiveDigest: sshDigest(archive) }),
      resolveCredential: async (ref, server) => {
        if (ref !== credentialRef || server.host !== host || server.port !== port || server.user !== user || server.hostKeyPin.fingerprint !== fingerprint) {
          throw new Error("Unbound SSH identity");
        }
        const key = createPrivateKey(vault.get(ref)!);
        return { keyId: "disposable", publicKeyBlob: keyBlob, algorithmNames: ["ssh-ed25519"],
          async sign(data) { return new Uint8Array(sign(null, Buffer.from(data), key)); }, async close() {} };
      },
      performance: {
        environment: (project, machine) => enabled && project === projectId && machine === machineId ? { environmentId: "wsl-dev", kind: "development", revision: 1 } : undefined,
        authorizePerformanceCommand: async input => input.principalId === "professor.perf" ? {
          skillId: input.operation, skillVersion: "1.0.0", scriptBundleDigest, scriptVersionId: "script:perf:v1", leaseToken: "operator-lease", generation: 1,
        } : undefined,
      },
      authorizeScript: async grant => grant.machineId === machineId && grant.projectId === projectId && grant.generation === 1 &&
        grant.scriptBundleDigest === scriptBundleDigest && grant.scriptVersionId === "script:perf:v1" && grant.leaseToken === "operator-lease" &&
        (grant.write ? grant.operation === "project.upload" : grant.operation === "perf.benchmark"),
      factory: { async connect(...args) {
        const channel = await tcp.connect(...args);
        return {
          close: () => channel.close(), exec: (...call) => channel.exec(...call),
          async execDuplex(command, options) {
            if (command.includes("mv -nT") || command.includes("mkdir -m")) writes++;
            if (command.includes("/usr/bin/python3")) executions++;
            const result = await channel.execDuplex(command, options);
            if (!dropped && command.includes("mv -nT") && !command.includes(".mao-upload-")) {
              dropped = true;
              throw new Error("SSH disconnected");
            }
            return result;
          },
        };
      } },
    });
    const post = async (path: string, body: object) => {
      const route = "/api/v1/ssh" + path;
      const response = await handleSshMachineHttp(new Request("http://localhost" + route, { method: "POST", body: JSON.stringify(body) }),
        route, { role: "foreman", principalId: "foreman" }, repo, (body, status = 200) => Response.json(body, { status }), "/api/v1", { service });
      const value = await response?.json();
      if (!response?.ok) throw new Error(path + " " + JSON.stringify(value));
      return value;
    };
    await post("/servers/" + serverId, { projectId, host, port, user, credentialRef, hostKeyPin: { fingerprint, host, port, algorithm: "ssh-ed25519" } });
    await post("/machines/" + machineId, { projectId, serverId });
    for (const operation of ["project.upload", "perf.benchmark"]) {
      const write = operation === "project.upload";
      await post("/machines/" + machineId + "/skills", { skillId: operation, operation, skillVersion: "1.0.0", effect: write ? "write" : "read", writeAllowed: write });
    }
    await Bun.sleep(750);
    expect((await post("/machines/" + machineId + "/health", {})).result.output).toBe("Linux");
    await repo.saveEnvironment({ id: "wsl-dev", status: "ready", revision: 1, payload: { projectId, kind: "development", enabled: true } });
    const runtime = new ProfessorRuntime(store.db);
    const grants = await repo.list("professor_grants", "professor_id=?", ["professor.perf"]);
    const run = await runtime.start({ professorId: "professor.perf", projectId, effort: "high", permissionDigest: sshDigest(JSON.stringify(grants)),
      environmentRevision: "1", codeRevisions: { workload: sshDigest(archive) }, task: "Test frame delta on the development SSH Machine" });
    const done = await runtime.execute(run.id!, async ctx => {
      const actor = { role: "professor", principalId: "professor.perf", professorId: "professor.perf", projectId,
        runId: ctx.runId, generation: ctx.generation, leaseToken: ctx.leaseToken };
      const upload = { machineId, projectId, requestId: "upload", sourceRevision: 1 };
      const transferStart = performance.now();
      await expect(engineeringCommand(repo, actor, "project.upload", upload)).rejects.toThrow("SSH_UNKNOWN_EFFECT");
      expect(dropped).toBe(true);
      const transfer = (await repo.list("ssh_transfers", "request_id=?", ["upload"]))[0]!;
      expect(transfer.status).toBe("unknown");
      const payload = { machineId, projectId, requestId: "benchmark", transferId: transfer.id };
      await expect(engineeringCommand(repo, actor, "ssh.machine.call", { ...payload, requestId: "unresolved" })).rejects.toThrow("SSH_RECONCILE_REQUIRED");
      const count = writes;
      const reconciled = await post("/transfers/" + transfer.id + "/reconcile", { requestId: "verify-upload" });
      const transferMs = performance.now() - transferStart;
      expect(reconciled.transfer.status).toBe("verified");
      expect(reconciled.transfer.archiveDigest).toBe(sshDigest(archive));
      expect(writes).toBe(count);
      const local = frameDeltaReference(archive);
      const localMs = Array.from({ length: 7 }, () => {
        const start = performance.now(), result = frameDeltaReference(archive), ms = performance.now() - start;
        expect(result).toEqual(local);
        return ms;
      });
      const start = performance.now();
      const { result, receipt } = await engineeringCommand(repo, actor, "ssh.machine.call", payload);
      const roundTripMs = performance.now() - start;
      expect(result.correctness).toBe("equivalent");
      expect(result.result).toEqual(local);
      expect(result.samplesNs).toHaveLength(7);
      expect(result.sourceTransferId).toBe(transfer.id);
      expect(receipt.actor.principalId).toBe("professor.perf");
      expect((await engineeringCommand(repo, actor, "ssh.machine.call", payload)).receipt.receiptId).toBe(receipt.receiptId);
      expect(executions).toBe(1);
      const measurements = await repo.list("performance_records", "project_id=? AND kind=?", [projectId, "ssh_benchmark"]);
      expect(measurements).toHaveLength(1);
      expect(measurements[0]!.payload).toMatchObject({ receiptId: receipt.receiptId, runSnapshotDigest: ctx.snapshot.snapshotDigest, measurement: result });
      enabled = false;
      await expect(engineeringCommand(repo, actor, "ssh.machine.call", payload)).rejects.toThrow("SSH_PERF_ENVIRONMENT_FORBIDDEN");
      enabled = true;
      await stop();
      await expect(engineeringCommand(repo, actor, "ssh.machine.call", { ...payload, requestId: "offline" })).rejects.toThrow("SSH_SERVER_OFFLINE");
      expect((await repo.list("ssh_call_receipts", "request_id=?", ["offline"]))[0]!.status).toBe("failed");
      expect(writes).toBe(count);
      expect(executions).toBe(1);
      const output = { localMs, transferMs, roundTripMs, receiptId: receipt.receiptId, snapshot: ctx.snapshot.snapshotDigest, result };
      expect(JSON.stringify(output)).not.toMatch(/PRIVATE KEY|vault:\/\/|operator-lease/);
      console.log("MAO_SSH_PERF " + JSON.stringify(output));
      return { output, artifacts: [receipt.receiptId] };
    });
    if (done.status !== "completed") throw new Error("Perf run failed " + JSON.stringify(done.error));
    expect(done.receiptId).toBeTruthy();
  } finally {
    await stop();
    store.db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
