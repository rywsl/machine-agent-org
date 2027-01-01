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

  test("sync and async prefixes expose the same route contract", async () => {
    const repository = open();
    const response = await handleSshMachineHttp(new Request("http://localhost/api/async/ssh/servers"), "/api/async/ssh/servers", principal, repository, (value, status = 200) => new Response(JSON.stringify(value), { status }), "/api/async", { uuid: () => "fixed" });
    expect(response?.status).toBe(200);
    expect((await response!.json()).servers).toEqual([]);
  });
});
