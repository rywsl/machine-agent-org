import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/server";
import { createAsyncApp } from "../src/async-server";
import { main, runSshCommand } from "../src/cli";

function appFixture() {
  const calls: Array<{ path: string; method: string; body?: unknown }> = [];
  return {
    calls,
    app: {
      fetch: async (request: Request) => {
        const body = request.method === "POST" ? await request.json() : undefined;
        calls.push({ path: new URL(request.url).pathname, method: request.method, body });
        return new Response(JSON.stringify({ ok: true, receiptId: "receipt:ssh" }), { status: 200, headers: { "content-type": "application/json" } });
      },
    } as any,
  };
}

describe("SSH CLI contracts", () => {
  test("project upload uses structured arguments and shared HTTP service", async () => {
    const fixture = appFixture();
    await runSshCommand(["project-upload", "project-1", "machine-1", "--source-revision", "rev-7", "--remote-path", "/srv/stage", "--request-id", "req-1"], fixture.app);
    expect(fixture.calls).toEqual([{
      path: "/api/v1/ssh/commands/project.upload",
      method: "POST",
      body: { projectId: "project-1", machineId: "machine-1", sourceRevision: "rev-7", remotePath: "/srv/stage", requestId: "req-1" },
    }]);
  });

  test("server commands expose typed operations and reject arbitrary shell", async () => {
    const fixture = appFixture();
    await runSshCommand(["server", "health", "server-1", "--project-id", "project-1"], fixture.app);
    expect(fixture.calls[0]).toMatchObject({ path: "/api/v1/ssh/commands/server.health", method: "POST", body: { projectId: "project-1", machineId: "server-1" } });
    await expect(runSshCommand(["server", "inspect", "server-1", "--project-id", "project-1", "--command", "uname -a"], fixture.app)).rejects.toThrow();
  });
});

test("standalone SSH CLI reaches authenticated loopback services without creating local state or following redirects", { timeout: 30_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "mao-ssh-cli-"));
  const clientRoot = join(root, "unused");
  const projectId = "project-ssh";
  const token = "ssh-test-" + crypto.randomUUID();
  const csrf = "csrf-test-" + crypto.randomUUID();
  const previous = { MAO_AUTH_SCOPES_JSON: process.env.MAO_AUTH_SCOPES_JSON, MAO_CSRF_TOKEN: process.env.MAO_CSRF_TOKEN,
    MAO_SSH_CLI_ENDPOINT: process.env.MAO_SSH_CLI_ENDPOINT, MAO_AUTH_TOKEN: process.env.MAO_AUTH_TOKEN };
  process.env.MAO_AUTH_SCOPES_JSON = JSON.stringify({ [token]: { role: "foreman", principal_id: "foreman:cli", projects: [projectId] } });
  process.env.MAO_CSRF_TOKEN = csrf;
  const calls: string[] = [];
  const sshMachineService = {
    health: async (machine: Record<string, unknown>, context: { requestId: string }) => {
      calls.push(context.requestId);
      return { operation: "health", serverId: machine.serverId, output: "Linux" };
    },
  };
  const sync = createApp({ storageRoot: join(root, "sync"), dbPath: ":memory:", legacyPath: ":memory:", dispatchWork: false, sshMachineService });
  const asyncRoot = join(root, "async");
  const asyncApp = createAsyncApp({ root: asyncRoot, env: { MAO_STORAGE_MODE: "local", FACTORY_ROOT: asyncRoot, MAO_SQLITE_DSN: "sqlite://:memory:" }, sshMachineService });
  let redirected = 0;
  let redirect = false;
  let requests = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async request => {
    requests++;
    const path = new URL(request.url).pathname;
    if (path === "/unexpected") { redirected++; return new Response("Unexpected"); }
    if (redirect) return Response.redirect(new URL("/unexpected", request.url), 307);
    return path.startsWith("/api/async/") ? asyncApp.fetch(request) : sync.fetch(request);
  } });
  const origin = "http://127.0.0.1:" + server.port;
  const childEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    /^(PATH|SystemRoot|WINDIR|PATHEXT|TEMP|TMP|HOME|USERPROFILE|APPDATA|LOCALAPPDATA)$/i.test(name)));
  const invoke = async (endpoint: string, requestId: string, credential = token) => {
    const client = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "../src/cli.ts"), "ssh", "server", "health", "server-cli",
      "--project-id", projectId, "--request-id", requestId], {
      env: { ...childEnv, FACTORY_ROOT: clientRoot, MAO_AUTH_TOKEN: credential, MAO_CSRF_TOKEN: csrf, MAO_SSH_CLI_ENDPOINT: endpoint,
        HTTP_PROXY: "http://127.0.0.1:1", http_proxy: "http://127.0.0.1:1" },
      stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true, timeout: 10_000,
    });
    const [code, output, errors] = await Promise.all([client.exited, new Response(client.stdout).text(), new Response(client.stderr).text()]);
    expect(output + errors).not.toContain(token);
    expect(output + errors).not.toContain(csrf);
    return { code, output, errors };
  };
  try {
    for (const prefix of ["/api/v1", "/api/async"] as const) {
      const register = async (path: string, data: object) => {
        const response = await fetch(origin + prefix + "/ssh/" + path, { method: "POST", proxy: "",
          headers: { "content-type": "application/json", authorization: "Bearer " + token, "x-mao-csrf": csrf },
          body: JSON.stringify({ projectId, ...data }) } as RequestInit);
        if (response.status !== 201) throw new Error(path + " registration failed " + response.status + " " + await response.text());
      };
      const host = "ssh.example.invalid";
      await register("servers/server-cli", { host, user: "deploy", credentialRef: "vault://ssh/fixture",
        hostKeyPin: { host, port: 22, algorithm: "ssh-ed25519", fingerprint: "SHA256:" + "A".repeat(43) } });
      await register("machines/machine-cli", { serverId: "server-cli" });
      const requestId = prefix === "/api/v1" ? "sync-cli" : "async-cli";
      const result = await invoke(prefix === "/api/v1" ? origin : origin + prefix, requestId);
      if (result.code !== 0) throw new Error(result.errors);
      expect(JSON.parse(result.output)).toMatchObject({ result: { output: "Linux" }, receipt: {
        requestId, projectId, machineId: "machine-cli", operation: "ssh.server.health", actor: { principalId: "foreman:cli" },
      } });
    }
    expect((await invoke(origin, "bad-auth", "rejected")).code).not.toBe(0);
    redirect = true;
    expect((await invoke(origin, "redirect")).code).not.toBe(0);
    expect(redirected).toBe(0);
    const before = requests;
    const print = console.error;
    try {
      console.error = () => {};
      process.env.MAO_AUTH_TOKEN = token;
      const args = ["ssh", "server", "list", "--project-id", projectId];
      for (const endpoint of ["", "http://example.invalid:3000", "http://localhost:3000@invalid:1234", origin + "/api/other", origin + "?url=evil", origin + "/../"]) {
        process.env.MAO_SSH_CLI_ENDPOINT = endpoint;
        expect(await main(args)).toBe(2);
      }
      process.env.MAO_SSH_CLI_ENDPOINT = origin;
      expect(await main([...args, "--token", "not-accepted"])).toBe(2);
      delete process.env.MAO_AUTH_TOKEN;
      expect(await main(args)).toBe(2);
    } finally { console.error = print; }
    expect(requests).toBe(before);
    expect(calls).toEqual(["sync-cli", "async-cli"]);
    expect(existsSync(clientRoot)).toBe(false);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    server.stop(true);
    await asyncApp.shutdown();
    await sync.shutdown();
    rmSync(root, { recursive: true, force: true });
  }
});
