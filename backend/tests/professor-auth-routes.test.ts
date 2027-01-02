import { expect, test } from "bun:test";
import { handleHumanLockHttp } from "../src/human-lock-http";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createApp } from "../src/server";
import { createAsyncApp } from "../src/async-server";

test("sync routes enforce Professor production write denial while preserving scoped reads and Foreman/Admin writes", async () => {
  const app = createApp({ dbPath: ":memory:", legacyPath: ":memory:", dispatchWork: false });
  const previous = process.env.MAO_AUTH_SCOPES_JSON;
  try {
    const system = app.store.createBusinessSystem({ name: "Professor sync" });
    const project = app.store.createIntake({ business_system_id: system.id, name: "Project", skip_default_units: true });
    process.env.MAO_AUTH_SCOPES_JSON = JSON.stringify({
      professor: { role: "professor", professor_id: "professor:one", business_systems: [system.id], projects: [project.id] },
      projectOnly: { role: "professor", professor_id: "professor:one", projects: [project.id] },
      foreman: { role: "foreman", business_systems: [system.id] },
      admin: { role: "admin" },
    });
    process.env.MAO_CSRF_TOKEN = "professor-csrf";
    const professorHeaders = { authorization: "Bearer professor", "x-mao-csrf": "professor-csrf" };
    const read = await app.fetch(new Request(`http://remote.example/api/v1/business-systems/${system.id}`, { headers: professorHeaders }));
    expect(read.status).toBe(200);
    const projectRead = await app.fetch(new Request(`http://remote.example/api/v1/projects/${project.id}`, { headers: professorHeaders }));
    expect(projectRead.status).toBe(200);
    const projectScopedSystemRead = await app.fetch(new Request(`http://remote.example/api/v1/business-systems/${system.id}`, { headers: { ...professorHeaders, authorization: "Bearer projectOnly" } }));
    expect(projectScopedSystemRead.status).toBe(200);
    expect((await projectScopedSystemRead.json()).projects.map((item: { id: string }) => item.id)).toEqual([project.id]);
    const write = await app.fetch(new Request(`http://remote.example/api/v1/business-systems/${system.id}`, { method: "PATCH", headers: { ...professorHeaders, "content-type": "application/json" }, body: JSON.stringify({ hidden: true }) }));
    expect(write.status).toBe(403);
    expect(await write.json()).toMatchObject({ code: "PROFESSOR_PRODUCTION_WRITE_FORBIDDEN" });
    for (const token of ["foreman", "admin"]) {
      const allowed = await app.fetch(new Request(`http://remote.example/api/v1/business-systems/${system.id}`, {
        method: "PATCH",
        headers: { authorization: `Bearer ${token}`, "x-mao-csrf": "professor-csrf", "content-type": "application/json" },
        body: JSON.stringify({ hidden: token === "foreman" }),
      }));
      expect(allowed.status).toBe(200);
    }
  } finally {
    if (previous === undefined) delete process.env.MAO_AUTH_SCOPES_JSON;
    else process.env.MAO_AUTH_SCOPES_JSON = previous;
    delete process.env.MAO_CSRF_TOKEN;
    app.stop();
  }
});

test("async routes enforce Professor production write denial while preserving project reads and Foreman/Admin writes", async () => {
  const root = mkdtempSync(join(tmpdir(), "mao-professor-auth-routes-"));
  const app = createAsyncApp({ root, env: { MAO_STORAGE_MODE: "local", FACTORY_ROOT: root, MAO_SQLITE_DSN: "sqlite://:memory:" } });
  const previous = process.env.MAO_AUTH_SCOPES_JSON;
  try {
    const store = await app.store;
    const system = await store.createBusinessSystem({ name: "Professor async" });
    const project = await store.createProject({ businessSystemId: system.id, name: "Project" });
    process.env.MAO_AUTH_SCOPES_JSON = JSON.stringify({
      professor: { role: "professor", professor_id: "professor:one", projects: [project.id] },
      foreman: { role: "foreman", business_systems: [system.id] },
      admin: { role: "admin" },
    });
    process.env.MAO_CSRF_TOKEN = "professor-csrf";
    const professorHeaders = { authorization: "Bearer professor", "x-mao-csrf": "professor-csrf" };
    const read = await app.fetch(new Request(`http://remote.example/api/async/business-systems/${system.id}`, { headers: professorHeaders }));
    expect(read.status).toBe(200);
    const projectRead = await app.fetch(new Request(`http://remote.example/api/async/projects/${project.id}`, { headers: professorHeaders }));
    expect(projectRead.status).toBe(200);
    const write = await app.fetch(new Request(`http://remote.example/api/async/business-systems/${system.id}`, { method: "PATCH", headers: { ...professorHeaders, "content-type": "application/json" }, body: JSON.stringify({ hidden: true }) }));
    expect(write.status).toBe(403);
    expect(await write.json()).toMatchObject({ code: "PROFESSOR_PRODUCTION_WRITE_FORBIDDEN" });
    for (const token of ["foreman", "admin"]) {
      const allowed = await app.fetch(new Request(`http://remote.example/api/async/business-systems/${system.id}`, {
        method: "PATCH",
        headers: { authorization: `Bearer ${token}`, "x-mao-csrf": "professor-csrf", "content-type": "application/json" },
        body: JSON.stringify({ hidden: token === "foreman" }),
      }));
      expect(allowed.status).toBe(200);
    }
  } finally {
    if (previous === undefined) delete process.env.MAO_AUTH_SCOPES_JSON;
    else process.env.MAO_AUTH_SCOPES_JSON = previous;
    delete process.env.MAO_CSRF_TOKEN;
    await app.shutdown();
    rmSync(root, { recursive: true, force: true });
  }
});

for (const prefix of ["/api/v1", "/api/async"] as const) {
  test(`server dispatches only a committed human approval and recovers an interrupted delivery on ${prefix}`, async () => {
    const root = mkdtempSync(join(tmpdir(), "mao-professor-approved-"));
    const seen: string[] = [];
    const professor = { executor: async (turn: { input: Record<string, unknown> }) => {
      seen.push(String((turn.input.workItem as { id: string }).id));
      return { output: "ok" };
    } };
    const app = prefix === "/api/v1" ? createApp({ dbPath: ":memory:", legacyPath: ":memory:", dispatchWork: false, professor }) :
      createAsyncApp({ root, env: { MAO_STORAGE_MODE: "local", FACTORY_ROOT: root, MAO_SQLITE_DSN: "sqlite://:memory:" }, professor });
    const previous = process.env.MAO_AUTH_SCOPES_JSON;
    const csrf = process.env.MAO_CSRF_TOKEN;
    try {
      const store = await app.store;
      const repo = store.professorDevelopment;
      const projectId = "human-approved";
      const principal = { role: "admin", principalId: "user-1", principalKind: "human" };
      process.env.MAO_AUTH_SCOPES_JSON = JSON.stringify({ owner: { role: "admin", principal_id: "user-1", principal_kind: "human" } });
      process.env.MAO_CSRF_TOKEN = "approval-csrf";
      const request = (path: string, body: unknown) => new Request("http://remote.example" + prefix + path, {
        method: "POST", headers: { authorization: "Bearer owner", "x-mao-csrf": "approval-csrf", "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const rule = await app.fetch(request("/human-locks", { projectId, selectorType: "item_type", selector: { itemType: "task" }, reason: "human gate", requestId: "lock" }));
      expect(rule.status).toBe(201);
      const decide = "/human-locks/" + (await rule.json() as any).lock.lockId + "/decide";
      await repo.saveSubscription({ id: "sub", status: "active", payload: {
        id: "sub", projectId, professorId: "professor.backend_developer", enabled: true, priority: 1, statuses: ["todo"], types: ["task"], eventTypes: ["work_item.todo"],
      } });
      for (const id of ["direct", "restart", "stale"]) {
        await repo.saveWorkItem({ id, status: "todo", revision: 1, payload: { id, projectId, title: id, status: "todo", revision: 1, type: "task" } });
        const data = { projectId, subjectId: id, subjectType: "task", subjectRevision: 1, decision: "human_approved", reason: "approved", requestId: "approval-" + id };
        if (id === "direct") {
          expect((await app.fetch(request(decide, data))).status).toBe(201);
          expect((await app.fetch(request(decide, data))).status).toBe(200);
        } else {
          // Commit the decision but simulate host termination before the wake.
          const response = await handleHumanLockHttp(request(decide, data), prefix + decide, principal, repo,
            (body, status = 200) => new Response(JSON.stringify(body), { status }), prefix);
          expect(response?.status).toBe(201);
          if (id === "stale") await repo.saveWorkItem({ id, status: "todo", revision: 2, payload: { id, projectId, title: id, status: "todo", revision: 2, type: "task" } });
        }
      }
      const completed = async (count: number) => {
        for (let i = 0; i < 200; i++) {
          const claims = await repo.list("development_work_item_claims", "status=?", ["completed"]);
          if (claims.length >= count) break;
          await new Promise(resolve => setTimeout(resolve, 10));
        }
      };
      await completed(1);
      expect(seen).toEqual(["direct"]);
      await app.recoverQueuedWork();
      await completed(2);
      expect(seen).toEqual(["direct", "restart"]);
      expect(await repo.list("development_work_item_claims")).toHaveLength(2);
      expect(await repo.list("professor_development_outbox", "event_type=? AND status=?", ["work_item.human_approved", "superseded"])).toHaveLength(1);
    } finally {
      if (previous === undefined) delete process.env.MAO_AUTH_SCOPES_JSON; else process.env.MAO_AUTH_SCOPES_JSON = previous;
      if (csrf === undefined) delete process.env.MAO_CSRF_TOKEN; else process.env.MAO_CSRF_TOKEN = csrf;
      await app.shutdown();
      rmSync(root, { recursive: true, force: true });
    }
  });
}
