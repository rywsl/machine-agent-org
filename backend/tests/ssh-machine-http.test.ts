import { describe, expect, test } from "bun:test";
import { SqliteStore } from "../src/db";
import { professorDevelopmentRepository } from "../src/professor-development-store";
import { handleSshMachineHttp } from "../src/ssh-machine-http";

const principal = { role: "user", principalId: "user:1", principalKind: "human" };
const open = () => professorDevelopmentRepository(new SqliteStore(":memory:", ":memory:").db);
const req = (method: string, path: string, body?: unknown) => new Request(`http://localhost/api/v1${path}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
const run = (repository: ReturnType<typeof open>, method: string, path: string, body?: unknown, actor = principal, service?: any) => handleSshMachineHttp(req(method, path, body), `/api/v1${path}`, actor, repository, (value, status = 200) => new Response(JSON.stringify(value), { status }), "/api/v1", { uuid: () => "fixed", service });

describe("SSH Machine HTTP", () => {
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
