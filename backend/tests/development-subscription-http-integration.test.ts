import { expect, test } from "bun:test";
import { AsyncBusinessStore } from "../src/async-db";
import { AsyncProviderStateDatabase } from "../src/state-database";
import { BunSqliteStateProvider } from "../src/storage-bun-sql";
import { handleHumanLockHttp } from "../src/human-lock-http";
import { dispatchApprovedTodo } from "../src/development-subscription-dispatcher";
import { SqliteStore } from "../src/db";
import { CounterIds, FakeClock } from "../src/legacy/foundation";
import { handleProfessorDevelopmentHttp } from "../src/professor-development-http";

const respond = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

test("HTTP todo writes create one durable subscription claim and replay idempotently", async () => {
  const clock = new FakeClock();
  const ids = new CounterIds();
  const store = new SqliteStore(":memory:", ":memory:", { clock, uuid: () => ids.new("id") });
  await store.professorDevelopment.saveSubscription({
    id: "sub-http",
    status: "active",
    payload: {
      id: "sub-http", professorId: "prof-http", projectId: "project-http", types: ["task"], statuses: ["todo"],
      eventTypes: ["work_item.todo"], enabled: true, priority: 1, revision: 1,
    },
  });
  const principal = { role: "foreman", scoped: true, projects: new Set(["project-http"]) };
  const create = () => handleProfessorDevelopmentHttp(
    new Request("http://localhost/api/v1/projects/project-http/work-items", {
      method: "POST", body: JSON.stringify({ id: "item-http", type: "task", status: "todo", title: "Ship" }),
    }),
    "/api/v1/projects/project-http/work-items", principal, store.professorDevelopment, respond, "/api/v1",
  );
  expect((await create())?.status).toBe(201);
  const update = await handleProfessorDevelopmentHttp(
    new Request("http://localhost/api/v1/projects/project-http/work-items/item-http", { method: "PUT", body: JSON.stringify({ status: "todo" }) }),
    "/api/v1/projects/project-http/work-items/item-http", principal, store.professorDevelopment, respond, "/api/v1",
  );
  expect(update?.status).toBe(200);
  const claims = await store.professorDevelopment.list("development_work_item_claims");
  expect(claims).toHaveLength(1);
  expect(claims[0]?.payload).toMatchObject({ workItemId: "item-http", subscriptionId: "sub-http", eventType: "work_item.todo" });
});

for (const prefix of ["/api/v1", "/api/async"] as const) {
  test(`Human Lock guards both board routes, inherited locks, claims and approval revision fences on ${prefix}`, async () => {
    const clock = new FakeClock();
    const ids = new CounterIds();
    const options = { clock, uuid: () => ids.new("id") };
    const store = prefix === "/api/v1" ? new SqliteStore(":memory:", ":memory:", options) :
      await AsyncBusinessStore.open(AsyncProviderStateDatabase.from(new BunSqliteStateProvider({ dsn: "sqlite://:memory:" })), options);
    const repo = store.professorDevelopment;
    const human = { role: "user", principalKind: "human", principalId: "human-1" };
    const foreman = { role: "foreman", principalKind: "agent", principalId: "foreman-1", scoped: true, projects: new Set(["p"]) };
    const post = async (path: string, data: Record<string, unknown>, principal = foreman as typeof human) => {
      const url = prefix + path;
      const request = new Request("http://localhost" + url, { method: "POST", body: JSON.stringify(data) });
      const response = path.startsWith("/human-locks")
        ? await handleHumanLockHttp(request, url, principal, repo, respond, prefix, options)
        : await handleProfessorDevelopmentHttp(request, url, principal, repo, respond, prefix, undefined, options);
      return { status: response!.status, body: await response!.json() as any };
    };
    await repo.saveSubscription({ id: "sub", status: "active", payload: { projectId: "p", professorId: "prof", enabled: true, types: ["task"], statuses: ["todo"], eventTypes: ["work_item.todo"], priority: 1 } });
    const lock = await post("/human-locks", { selectorType: "subject", selector: { subjectId: "story", subjectType: "user_story" },
      projectId: "p", reason: "approval", requestId: "lock" }, human);
    expect(lock.status).toBe(201);
    const path = "/projects/p/work-items";
    const forged = { humanApproved: true, humanLock: false, approvalAuthority: "foreman", lockedBy: "foreman" };
    expect((await post(path, { id: "story", type: "user_story", title: "Parent" })).status).toBe(201);
    for (const route of [path, "/development" + path]) {
      for (const status of ["todo", "in_progress", "done"]) {
        const created = await post(route, { id: "task1", type: "task", parentId: "story", title: "Child", status, ...forged });
        expect(created).toMatchObject({ status: 409, body: { code: "HUMAN_LOCK_FINAL_DECISION_REQUIRED" } });
      }
    }
    expect(await repo.get("development_work_items", "task1")).toBeUndefined();
    const suspended = await post(path, { id: "task1", type: "task", parentId: "story", title: "Child", ...forged });
    expect(suspended.status).toBe(201);
    for (const key of Object.keys(forged)) expect(suspended.body.payload[key]).toBeUndefined();
    const transition = { status: "todo", expectedRevision: 1, reason: "manual", ...forged };
    const manual = "/development/work-items/task1/manual-todo";
    for (const route of [path, path + "/task1", "/development" + path + "/task1", "/development/work-items/task1/status", manual]) {
      expect(await post(route, { ...transition, id: "task1" })).toMatchObject({ status: 409, body: { code: "HUMAN_LOCK_FINAL_DECISION_REQUIRED" } });
    }
    expect((await post(path + "/task1", { expectedRevision: 1, parentId: null })).status).toBe(409);
    const approve = (subjectRevision: number) => post(`/human-locks/${lock.body.lock.lockId}/decide`, {
      decision: "human_approved", projectId: "p", subjectType: "task", subjectId: "task1", subjectRevision, reason: "verified",
      requestId: "approval-" + subjectRevision,
    }, human);
    expect((await approve(1)).status).toBe(201);
    expect(await post(manual, transition)).toMatchObject({ status: 200, body: { revision: 2, status: "todo" } });
    expect(await repo.list("development_work_item_claims")).toHaveLength(0);
    for (const route of ["/work-items/task1/claims", "/development/work-items/task1/claim"]) {
      expect(await post(route, { subscriptionId: "sub", ...forged })).toMatchObject({ status: 409, body: { code: "HUMAN_LOCK_FINAL_DECISION_REQUIRED" } });
    }
    expect((await approve(2)).status).toBe(201);
    const projection = async (principal: typeof human) => {
      const url = prefix + "/development/projects/p";
      const response = await handleProfessorDevelopmentHttp(new Request("http://localhost" + url), url, principal, repo, respond, prefix, undefined, options);
      return await response!.json() as any;
    };
    const board = await projection(human);
    const target = board.humanLockTargets.find((row: any) => row.subjectId === "task1");
    expect(target).toMatchObject({ approved: true, inherited: true, subjectRevision: 2, lockId: lock.body.lock.lockId, matchedLockIds: [lock.body.lock.lockId] });
    expect(board.humanLockReceipts.find((row: any) => row.receiptId === target.approvalReceiptId)).toMatchObject({ subjectRevision: 2, decision: "human_approved" });
    expect(board.principal.canManagePlatformLocks).toBe(true);
    expect((await projection({ ...foreman, principalKind: "human" })).principal).toMatchObject({ kind: "agent", canManagePlatformLocks: false });
    const [event] = await repo.list("professor_development_outbox", "event_type=?", ["work_item.human_approved"]);
    expect(event!.payload.receiptId).toBe(target.approvalReceiptId);
    await dispatchApprovedTodo(repo, event!.id, options);
    await dispatchApprovedTodo(repo, event!.id, options);
    const claims = await repo.list("development_work_item_claims");
    expect(claims).toHaveLength(1);
    expect(claims[0]?.payload).toMatchObject({ workItemRevision: 2, workItemId: "task1", subscriptionId: "sub" });
    expect(claims[0]?.payload.humanLockSnapshotDigest).toBeTruthy();
    expect(claims[0]?.payload.humanLockSnapshotDigest).toBe(target.snapshotDigest);
    await store.db.close();
  });
}
