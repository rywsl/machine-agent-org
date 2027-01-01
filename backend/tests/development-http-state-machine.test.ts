import { expect, test } from "bun:test";
import { SqliteStore } from "../src/db";
import { CounterIds, FakeClock } from "../src/legacy/foundation";
import { handleProfessorDevelopmentHttp } from "../src/professor-development-http";

const respond = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const json = async (response: Response) => JSON.parse(await response.text()) as Record<string, unknown>;

function fixture() {
  const clock = new FakeClock();
  const ids = new CounterIds();
  const store = new SqliteStore(":memory:", ":memory:", { clock, uuid: () => ids.new("id") });
  return { clock, store, ids };
}

async function call(store: ReturnType<typeof fixture>["store"], path: string, principal: Record<string, unknown>, init: RequestInit = {}) {
  return handleProfessorDevelopmentHttp(new Request(`http://localhost${path}`, init), path, principal, store.professorDevelopment, respond, path.startsWith("/api/async") ? "/api/async" : "/api/v1");
}

test("claims are subscription-owned, project-scoped and idempotent on both HTTP prefixes", async () => {
  for (const prefix of ["/api/v1", "/api/async"] as const) {
    const { store } = fixture();
    await store.professorDevelopment.saveWorkItem({ id: "item", status: "todo", revision: 1, payload: { id: "item", projectId: "project", type: "task", title: "Ship", status: "todo", labels: [] } });
    await store.professorDevelopment.saveSubscription({ id: "sub", status: "active", revision: 1, payload: { id: "sub", projectId: "project", professorId: "professor", types: ["task"], statuses: ["todo"], eventTypes: ["work_item.todo"], enabled: true, priority: 1 } });
    const principal = { role: "professor", professorId: "professor", scoped: true, projects: new Set(["project"]) };
    const first = await call(store, `${prefix}/development/work-items/item/claim`, principal, { method: "POST", body: JSON.stringify({ subscriptionId: "sub" }) });
    expect(first?.status).toBe(201);
    const replay = await call(store, `${prefix}/development/work-items/item/claim`, principal, { method: "POST", body: JSON.stringify({ subscriptionId: "sub" }) });
    expect(replay?.status).toBe(200);
    expect((await store.professorDevelopment.list("development_work_item_claims"))).toHaveLength(1);
    const foreign = await call(store, `${prefix}/development/work-items/item/claim`, { role: "professor", professorId: "other", scoped: true, projects: new Set(["project"]) }, { method: "POST", body: JSON.stringify({ subscriptionId: "sub" }) });
    expect(foreign?.status).toBe(409);
  }
});

test("status transitions use revision fencing and reject cross-project access", async () => {
  const { store } = fixture();
  await store.professorDevelopment.saveWorkItem({ id: "item", status: "suspend", revision: 2, payload: { id: "item", projectId: "project", type: "task", title: "Ship", status: "suspend", labels: [], revision: 2 } });
  const principal = { role: "foreman", scoped: true, projects: new Set(["project"]) };
  const stale = await call(store, "/api/v1/development/work-items/item/manual-todo", principal, { method: "POST", body: JSON.stringify({ expectedRevision: 1, reason: "approved" }) });
  expect(stale?.status).toBe(409);
  expect(await json(stale!)).toMatchObject({ code: "DEVELOPMENT_WORK_ITEM_REVISION_CONFLICT" });
  const transitioned = await call(store, "/api/async/development/work-items/item/manual-todo", principal, { method: "POST", body: JSON.stringify({ expectedRevision: 2, reason: "approved" }) });
  expect(transitioned?.status).toBe(200);
  const denied = await call(store, "/api/v1/development/work-items/item/status", { role: "foreman", scoped: true, projects: new Set(["other"]) }, { method: "POST", body: JSON.stringify({ status: "in_progress", expectedRevision: 3 }) });
  expect(denied?.status).toBe(403);
});

test("Professor production environment and Action definition writes stay read-only", async () => {
  const { store } = fixture();
  await store.professorDevelopment.saveEnvironment({ id: "env", status: "ready", revision: 1, payload: { id: "env", projectId: "project", kind: "production", status: "ready", currentRevision: "sha256:prod" } });
  await store.professorDevelopment.saveActionDefinition({ id: "action", status: "active", revision: 1, payload: { id: "action", projectId: "project", name: "release", environment: "development", revision: "rev-1", enabled: true, steps: [{ id: "step", argv: ["bun", "--version"] }], inputSchema: {}, outputSchema: {} } });
  const principal = { role: "professor", professorId: "professor", scoped: true, projects: new Set(["project"]) };
  const environment = await call(store, "/api/v1/development/projects/project/environments/production", principal, { method: "PUT", body: JSON.stringify({ expectedRevision: 1, currentRevision: "sha256:next" }) });
  expect(environment?.status).toBe(403);
  const action = await call(store, "/api/async/development/actions/action", principal, { method: "PUT", body: JSON.stringify({ expectedRevision: 1, environment: "production" }) });
  expect(action?.status).toBe(403);
});

test("reconcile rejects non-terminal outcomes before touching an Action run", async () => {
  const { store } = fixture();
  await store.professorDevelopment.saveActionRun({ id: "run", status: "unknown", revision: 1, payload: { id: "run", projectId: "project", definitionId: "action", environment: "development", status: "unknown" } });
  const result = await call(store, "/api/v1/development/action-runs/run/reconcile", { role: "foreman", scoped: true, projects: new Set(["project"]) }, { method: "POST", body: JSON.stringify({ outcome: "running", receiptId: "receipt" }) });
  expect(result?.status).toBe(400);
  expect((await store.professorDevelopment.get("mao_action_runs", "run"))?.status).toBe("unknown");
});

test("Action run HTTP requires POST, fences cancellation, and requires a reconcile receipt", async () => {
  const { store } = fixture();
  await store.professorDevelopment.saveActionDefinition({ id: "action", status: "active", revision: 1, payload: {
    id: "action", projectId: "project", name: "build", environment: "development", revision: "rev-1", enabled: true,
    steps: [{ id: "step", argv: ["bun", "--version"] }], inputSchema: {}, outputSchema: {},
  } });
  const principal = { role: "foreman", scoped: true, projects: new Set(["project"]) };
  const get = await call(store, "/api/v1/development/actions/action/run", principal, { method: "GET" });
  expect(get?.status).toBe(405);
  const created = await call(store, "/api/v1/development/actions/action/run", principal, { method: "POST", body: JSON.stringify({ id: "run", expectedRevision: 1 }) });
  expect(created?.status).toBe(202);
  const stale = await call(store, "/api/v1/development/action-runs/run/cancel", principal, { method: "POST", body: JSON.stringify({ expectedRevision: 99 }) });
  expect(stale?.status).toBe(409);
  const cancelled = await call(store, "/api/v1/development/action-runs/run/cancel", principal, { method: "POST", body: JSON.stringify({ expectedRevision: 1 }) });
  expect(cancelled?.status).toBe(200);
  expect((await store.professorDevelopment.get("mao_action_runs", "run"))?.status).toBe("cancelled");
  await store.professorDevelopment.saveActionRun({ id: "unknown", status: "unknown", revision: 1, payload: { id: "unknown", projectId: "project", definitionId: "action", environment: "development", status: "unknown" } });
  const missingReceipt = await call(store, "/api/v1/development/action-runs/unknown/reconcile", principal, { method: "POST", body: JSON.stringify({ outcome: "failed" }) });
  expect(missingReceipt?.status).toBe(400);
});

test("Action run HTTP rejects malformed definitions before creating a queued run", async () => {
  const { store } = fixture();
  await store.professorDevelopment.saveActionDefinition({ id: "bad", status: "active", revision: 1, payload: {
    id: "bad", projectId: "project", name: "bad", environment: "development", revision: "rev-1", enabled: true,
    steps: [{ id: "step", command: "bun run build", argv: ["bun"] }], inputSchema: {}, outputSchema: {},
  } });
  const result = await call(store, "/api/v1/development/actions/bad/run", { role: "foreman", scoped: true, projects: new Set(["project"]) }, { method: "POST", body: JSON.stringify({ id: "bad-run" }) });
  expect(result?.status).toBe(400);
  expect(await store.professorDevelopment.get("mao_action_runs", "bad-run")).toBeUndefined();
});
