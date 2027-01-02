import { describe, expect, test } from "bun:test";
import { SqliteStore } from "../src/db";
import { professorDevelopmentRepository } from "../src/professor-development-store";
import { createSshMachineService } from "../src/ssh-machine-service";
import { handleSshMachineHttp, performanceSshCommand, type SshMachineService } from "../src/ssh-machine-http";
import { frameDeltaBundle, frameDeltaReference, verifyFrameDelta } from "../src/ssh-perf";

const principal = { role: "user", principalId: "user:1", principalKind: "human" };
const open = () => professorDevelopmentRepository(new SqliteStore(":memory:", ":memory:").db);
const req = (method: string, path: string, body?: unknown) => new Request(`http://localhost/api/v1${path}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
const run = async (repository: ReturnType<typeof open>, method: string, path: string, body?: unknown, actor = principal, service?: SshMachineService) => {
  const response = await handleSshMachineHttp(req(method, path, body), `/api/v1${path}`, actor, repository,
    (value, status = 200) => Response.json(value, { status }), "/api/v1", { uuid: () => "fixed", service });
  if (!response) throw new Error(`SSH handler did not match ${method} ${path}`);
  return response;
};

describe("SSH Machine HTTP", () => {
  test("performance commands require a non-production revision and a separately promoted script", async () => {
    const repository = open();
    const projectId = "perf-proj", machineId = "perf-machine", serverId = "perf-server", environmentId = "env";
    const args = { projectId, machineId, requestId: "perf-read", transferId: "transfer" };
    const foreman = { principalId: "foreman", role: "foreman" };
    const machine = (actor = foreman, input = args) => performanceSshCommand(repository, actor, "ssh.machine.call", input);
    await expect(machine()).rejects.toThrow("SSH_SERVICE_UNAVAILABLE");
    let connections = 0, revision = 1;
    createSshMachineService(repository, {
      remoteRoot: () => "/srv/mao",
      resolveCredential: async () => { connections++; throw new Error("No open expected"); },
      resolveSource: async () => { throw new Error("No source expected"); },
      performance: {
        environment: () => ({ environmentId, kind: "development", revision }),
        authorizePerformanceCommand: async () => ({ generation: 1, leaseToken: "grant", skillId: "frame-delta",
          skillVersion: "1.0.0", scriptVersionId: "script:v1", scriptBundleDigest: "sha256:" + "a".repeat(64) }),
      },
      authorizeScript: async () => false,
    });
    const server = { projectId, host: "perf.invalid", user: "deploy", credentialRef: "vault://test",
      hostKeyPin: { host: "perf.invalid", port: 22, algorithm: "ssh-ed25519", fingerprint: "SHA256:" + "A".repeat(43) } };
    expect((await run(repository, "POST", "/ssh/servers/" + serverId, server)).status).toBe(201);
    expect((await run(repository, "POST", "/ssh/machines/" + machineId, { projectId, serverId })).status).toBe(201);
    expect((await run(repository, "POST", "/ssh/machines/" + machineId + "/skills",
      { skillId: "frame-delta", skillVersion: "1.0.0", operation: "perf.benchmark" })).status).toBe(201);
    const update = async (kind: string, revision: number) => repository.saveEnvironment({ id: environmentId, status: "ready", revision, payload: { projectId, kind, enabled: true } });
    await update("production", 1);
    await expect(machine()).rejects.toThrow("SSH_PERF_ENVIRONMENT_FORBIDDEN");
    await update("development", 2);
    await expect(machine()).rejects.toThrow("SSH_PERF_ENVIRONMENT_FORBIDDEN");
    revision++;
    await expect(machine({ role: "professor", principalId: "professor.perf" })).rejects.toThrow("SSH_PERF_PRINCIPAL_FORBIDDEN");
    await expect(performanceSshCommand(repository, foreman, "ssh.machine.call", { ...args, command: "anything" })).rejects.toThrow("SSH_PERF_INPUT_INVALID");
    await expect(machine()).rejects.toThrow("SSH_SCRIPT_GRANT_REQUIRED");
    expect(connections).toBe(0);
    expect(await repository.list("performance_records")).toHaveLength(0);
    await repository.stateDatabase().close();
  });

  test("frame benchmark rejects editable code, invalid measurements and non-equivalent results", () => {
    const frame = new Uint8Array(262144);
    const project = frameDeltaBundle(frame, frame);
    const good = { ...frameDeltaReference(project), samplesNs: Array(7).fill(123), python: "3.10.12", arch: "x86_64", system: "Linux", peakKiB: 1000 };
    expect(verifyFrameDelta(JSON.stringify(good), project).correctness).toBe("equivalent");
    expect(() => verifyFrameDelta(JSON.stringify({ ...good, samplesNs: [1] }), project)).toThrow("SSH_PERF_RESULT_INVALID");
    expect(() => verifyFrameDelta(JSON.stringify({ ...good, sad: 1 }), project)).toThrow("SSH_PERF_DIFFERENTIAL_FAILED");
    project[0] = 0;
    expect(() => frameDeltaReference(project)).toThrow("SSH_PERF_PROJECT_INVALID");
  });
  test("registers server and independent SSH Machine with Vault-only credential", async () => {
    const repository = open();
    const server = await run(repository, "POST", "/ssh/servers", { projectId: "project-1", host: "example.test", port: 2222, user: "mao", credentialRef: "vault://ssh/test", hostKeyPin: { host: "example.test", port: 2222, algorithm: "ssh-ed25519", fingerprint: "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" } });
    expect(server.status).toBe(201);
    const serverId = ((await server.json()) as any).server.serverId;
    const machine = await run(repository, "POST", "/ssh/machines", { projectId: "project-1", serverId });
    expect(machine.status).toBe(201);
    const machineBody = await machine.json();
    expect(machineBody.machine).toMatchObject({ transportKind: "ssh", host: "example.test" });
    expect(JSON.stringify(machineBody)).not.toContain("vault://ssh/prod");
    const listed = await run(repository, "GET", "/ssh/machines");
    expect((await listed.json()).machines).toHaveLength(1);
  });

  test("binds typed skill and rejects shell-shaped operation", async () => {
    const repository = open();
    const server = await run(repository, "POST", "/ssh/servers", { projectId: "project-1", host: "example.test", user: "mao", credentialRef: "vault://ssh/test", hostKeyPin: { host: "example.test", port: 22, algorithm: "ssh-ed25519", fingerprint: "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" } });
    const serverId = ((await server.json()) as any).server.serverId;
    const machine = await run(repository, "POST", "/ssh/machines", { projectId: "project-1", serverId });
    const machineId = ((await machine.json()) as any).machine.machineId;
    expect((await run(repository, "POST", `/ssh/machines/${machineId}/skills`, { skillId: "linux.audit", skillVersion: "1.0.0", operation: "check_ssh_config" })).status).toBe(201);
    expect((await run(repository, "POST", `/ssh/machines/${machineId}/call`, { skillId: "linux.audit", operation: "check_ssh_config;cat /etc/passwd" })).status).toBe(400);
  });

  test("machine call uses injected service and persists receipt", async () => {
    const repository = open();
    const service = { call: async (_machine: any, input: any) => ({ operation: input.operation, findings: [] }) };
    const server = await run(repository, "POST", "/ssh/servers", { projectId: "project-1", host: "example.test", user: "mao", credentialRef: "vault://ssh/test", hostKeyPin: { host: "example.test", port: 22, algorithm: "ssh-ed25519", fingerprint: "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" } });
    const serverId = ((await server.json()) as any).server.serverId;
    const machine = await run(repository, "POST", "/ssh/machines", { projectId: "project-1", serverId });
    const machineId = ((await machine.json()) as any).machine.machineId;
    await run(repository, "POST", `/ssh/machines/${machineId}/skills`, { skillId: "linux.audit", skillVersion: "1.0.0", operation: "check_ssh_config" });
    const result = await run(repository, "POST", `/ssh/machines/${machineId}/call`, { skillId: "linux.audit", skillVersion: "1.0.0", operation: "check_ssh_config", scriptVersionId: "script:daily:v1", leaseToken: "lease-1", generation: 1, requestId: "call-1" }, principal, service);
    expect(result.status).toBe(201);
    expect((await repository.list("ssh_call_receipts", "request_id=?", ["call-1"]))).toHaveLength(1);
  });

  test("machine call validates the host-owned input and output schemas", async () => {
    const repository = open();
    const server = await run(repository, "POST", "/ssh/servers", { projectId: "project-1", host: "example.test", user: "mao", credentialRef: "vault://ssh/test", hostKeyPin: { host: "example.test", port: 22, algorithm: "ssh-ed25519", fingerprint: "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" } });
    const serverId = ((await server.json()) as any).server.serverId;
    const machine = await run(repository, "POST", "/ssh/machines", { projectId: "project-1", serverId });
    const machineId = ((await machine.json()) as any).machine.machineId;
    expect((await run(repository, "POST", `/ssh/machines/${machineId}/skills`, { skillId: "linux.shell", skillVersion: "1.0.0", operation: "arbitrary_shell" })).status).toBe(400);
    await run(repository, "POST", `/ssh/machines/${machineId}/skills`, { skillId: "linux.audit", skillVersion: "1.0.0", operation: "check_ssh_config", inputSchema: { type: "object", required: ["path"], properties: { path: { type: "string" } }, additionalProperties: false }, outputSchema: { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } }, additionalProperties: false } });
    const invalid = await run(repository, "POST", `/ssh/machines/${machineId}/call`, { skillId: "linux.audit", skillVersion: "1.0.0", operation: "check_ssh_config", args: {}, scriptVersionId: "script:daily:v1", leaseToken: "lease-1", generation: 1, requestId: "schema-invalid" });
    expect(invalid.status).toBe(400);
    const outputMismatch = await run(repository, "POST", `/ssh/machines/${machineId}/call`, { skillId: "linux.audit", skillVersion: "1.0.0", operation: "check_ssh_config", args: { path: "/etc/ssh/sshd_config" }, scriptVersionId: "script:daily:v1", leaseToken: "lease-1", generation: 1, requestId: "schema-output" }, principal, { call: async () => ({ ok: "yes" }) });
    expect(outputMismatch.status).toBe(502);
    expect((await outputMismatch.json()).code).toBe("SSH_SKILL_OUTPUT_SCHEMA_INVALID");
  });

  test("command responses and receipts redact credential references and only expose host fingerprints", async () => {
    const repository = open();
    await run(repository, "POST", "/ssh/servers", { projectId: "project-1", host: "example.test", user: "mao", credentialRef: "vault://ssh/secret", hostKeyPin: { host: "example.test", port: 22, algorithm: "ssh-ed25519", fingerprint: "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" } });
    const response = await run(repository, "POST", "/ssh/commands/server.list", { projectId: "project-1", requestId: "list-1" });
    const body = await response.json();
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain("vault://ssh/secret");
    expect(body.result[0].hostKeyPin).toEqual({ fingerprint: "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" });
    const receipts = await repository.list("ssh_call_receipts");
    expect(JSON.stringify(receipts)).not.toContain("vault://ssh/secret");
  });

  test("project upload command persists the shared transfer receipt", async () => {
    const repository = open();
    const server = await run(repository, "POST", "/ssh/servers", { projectId: "project-1", host: "example.test", user: "mao", credentialRef: "vault://ssh/test", hostKeyPin: { host: "example.test", port: 22, algorithm: "ssh-ed25519", fingerprint: "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" } });
    const serverId = ((await server.json()) as any).server.serverId;
    const machine = await run(repository, "POST", "/ssh/machines", { projectId: "project-1", serverId });
    const machineId = ((await machine.json()) as any).machine.machineId;
    const service = { transfer: async () => ({ transferId: "ssh-transfer:one", projectId: "project-1", machineId, serverId, sourceRevision: 2, archiveDigest: `sha256:${"a".repeat(64)}`, remotePath: "/srv/app", requestId: "upload-1", hostKeyFingerprint: "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", connectionGeneration: 1, leaseToken: "lease-1", status: "verified" }) };
    const response = await run(repository, "POST", "/ssh/commands/project.upload", { projectId: "project-1", machineId, requestId: "upload-1" }, principal, service);
    expect(response.status).toBe(201);
    expect(await repository.get("ssh_transfers", "ssh-transfer:one")).toBeTruthy();
  });

  test("stale grants, cross-scope reconciliation, ambiguous receipts and revocation never become verified", async () => {
    const repository = open();
    const projectId = "project-test";
    const hostKeyFingerprint = "SHA256:" + "A".repeat(43);
    const target = async (name: string) => {
      const serverId = "server-" + name, machineId = "machine-" + name;
      const host = "example.test";
      const hostKeyPin = { host, port: 22, algorithm: "ssh-ed25519", fingerprint: hostKeyFingerprint };
      const server = await run(repository, "POST", "/ssh/servers/" + serverId, { projectId, host, user: "mao", credentialRef: "vault://ssh/test", hostKeyPin });
      expect(server.status).toBe(201);
      expect((await run(repository, "POST", "/ssh/machines/" + machineId, { projectId, serverId })).status).toBe(201);
      return { machineId, serverId };
    };
    const { machineId, serverId } = await target("one");
    const other = await target("two");
    const route = "/ssh/machines/" + machineId;
    const binding = { skillId: "linux.audit", skillVersion: "1.0.0", operation: "system_version" };
    expect((await run(repository, "POST", route + "/skills", binding)).status).toBe(201);
    expect((await run(repository, "POST", route + "/skills", binding)).status).toBe(409);
    let connections = 0;
    const real = createSshMachineService(repository, {
      remoteRoot: () => "/srv/mao", resolveSource: async () => { throw new Error(); },
      resolveCredential: async () => { connections++; throw new Error("vault://secret"); },
      authorizeScript: async input => input.scriptVersionId === "script:v2" && input.leaseToken === "current",
    });
    const script = { ...binding, scriptBundleDigest: "sha256:" + "c".repeat(64), scriptVersionId: "script:v1", generation: 1, leaseToken: "current" };
    expect((await run(repository, "POST", route + "/call", script, principal, real)).status).toBe(403);
    expect((await run(repository, "POST", route + "/call", { ...script, generation: 2 }, principal, real)).status).toBe(409);
    expect((await run(repository, "POST", route + "/call", { ...script, scriptVersionId: "script:v2", leaseToken: "old" }, principal, real)).status).toBe(403);
    expect(connections).toBe(0);
    const failure = await run(repository, "POST", route + "/call", { ...script, scriptVersionId: "script:v2" }, principal, real);
    expect(await failure.json()).toMatchObject({ code: "SSH_CREDENTIAL_UNAVAILABLE", receipt: { status: "failed", projectId, machineId } });
    expect(connections).toBe(1);
    const transfer = { machineId, serverId, transferId: "transfer:one", requestId: "transfer", status: "unknown",
      hostKeyFingerprint, projectId, sourceRevision: 1, archiveDigest: "sha256:" + "a".repeat(64), manifestDigest: "sha256:" + "b".repeat(64),
      remotePath: "/srv/mao/app", connectionGeneration: 1, leaseToken: "private-token" };
    const fixture = { transfer: async () => transfer, reconcile: async () => ({ status: "verified" }) };
    const upload = await run(repository, "POST", "/ssh/commands/project.upload", { projectId, machineId, requestId: "transfer" }, principal, fixture);
    expect(upload.status).toBe(503);
    expect(await upload.text()).not.toContain("private-token");
    const reconcile = "/ssh/transfers/" + transfer.transferId + "/reconcile";
    expect((await run(repository, "POST", reconcile, { machineId: other.machineId }, principal, fixture)).status).toBe(403);
    const uncertain = await run(repository, "POST", reconcile, {}, principal, fixture);
    expect(uncertain.status).toBe(503);
    expect((await repository.get("ssh_transfers", transfer.transferId))?.status).toBe("needs_reconcile");
    expect((await run(repository, "POST", "/ssh/servers/" + serverId + "/revoke-credential", {})).status).toBe(200);
    expect((await run(repository, "POST", route + "/health", {}, principal, real)).status).toBe(409);
    expect((await repository.get("ssh_machines", machineId))?.payload.generation).toBe(2);
    expect((await repository.get("ssh_machines", other.machineId))?.payload.generation).toBe(1);
    expect(connections).toBe(1);
    expect(JSON.stringify(await repository.list("ssh_call_receipts"))).not.toMatch(/vault:\/\/|private-token/);
    expect((await repository.list("professor_audit_events", "project_id=?", [projectId])).length).toBeGreaterThan(4);
  });

  test("sync and async prefixes expose the same route contract", async () => {
    const repository = open();
    const response = await handleSshMachineHttp(new Request("http://localhost/api/async/ssh/servers"), "/api/async/ssh/servers", principal, repository, (value, status = 200) => new Response(JSON.stringify(value), { status }), "/api/async", { uuid: () => "fixed" });
    expect(response?.status).toBe(200);
    expect((await response!.json()).servers).toEqual([]);
  });

  test("sync and async prefixes preserve SSH registration and typed call semantics", async () => {
    const invoke = async (prefix: "/api/v1" | "/api/async") => {
      const repository = open();
      const call = (method: string, path: string, body?: unknown, actor = principal, service?: any) =>
        handleSshMachineHttp(new Request(`http://localhost${prefix}${path}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }), `${prefix}${path}`, actor, repository, (value, status = 200) => new Response(JSON.stringify(value), { status }), prefix, { uuid: () => "fixed", service });
      const serverResponse = await call("POST", "/ssh/servers", { projectId: "project-parity", host: "example.test", user: "mao", credentialRef: "vault://ssh/test", hostKeyPin: { host: "example.test", port: 22, algorithm: "ssh-ed25519", fingerprint: "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" } });
      const serverId = ((await serverResponse!.json()) as any).server.serverId;
      const machineResponse = await call("POST", "/ssh/machines", { projectId: "project-parity", serverId });
      const machineId = ((await machineResponse!.json()) as any).machine.machineId;
      await call("POST", `/ssh/machines/${machineId}/skills`, { skillId: "linux.audit", skillVersion: "1.0.0", operation: "check_ssh_config" });
      const result = await call("POST", `/ssh/machines/${machineId}/call`, { skillId: "linux.audit", skillVersion: "1.0.0", operation: "check_ssh_config", scriptVersionId: "script:daily:v1", leaseToken: "lease-1", generation: 1, requestId: `${prefix}:call` }, principal, { call: async (_machine: any, input: any) => ({ operation: input.operation, findings: [] }) });
      return { serverStatus: serverResponse?.status, machineStatus: machineResponse?.status, callStatus: result?.status, repository };
    };
    const sync = await invoke("/api/v1");
    const asyncResult = await invoke("/api/async");
    expect(sync).toMatchObject({ serverStatus: 201, machineStatus: 201, callStatus: 201 });
    expect(asyncResult).toMatchObject({ serverStatus: 201, machineStatus: 201, callStatus: 201 });
    expect((await sync.repository.list("ssh_call_receipts"))).toHaveLength(1);
    expect((await asyncResult.repository.list("ssh_call_receipts"))).toHaveLength(1);
  });
});
