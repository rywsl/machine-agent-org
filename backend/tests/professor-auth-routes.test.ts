import { expect, test } from "bun:test";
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
