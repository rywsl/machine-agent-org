import { describe, expect, test } from "bun:test";
import { runSshCommand } from "../src/cli";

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
      path: "/api/v1/ssh/projects/project-1/upload",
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
