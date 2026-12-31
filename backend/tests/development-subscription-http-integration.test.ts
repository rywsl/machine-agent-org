import { expect, test } from "bun:test";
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
  const principal = { role: "professor", professorId: "prof-http", scoped: true, projects: new Set(["project-http"]) };
  const create = () => handleProfessorDevelopmentHttp(
    new Request("http://localhost/api/v1/projects/project-http/work-items", {
      method: "POST", body: JSON.stringify({ id: "item-http", type: "task", status: "todo", title: "Ship" }),
    }),
    "/api/v1/projects/project-http/work-items", principal, store.professorDevelopment, respond, "/api/v1",
  );
  expect((await create()).status).toBe(201);
  const update = await handleProfessorDevelopmentHttp(
    new Request("http://localhost/api/v1/projects/project-http/work-items/item-http", { method: "PUT", body: JSON.stringify({ status: "todo" }) }),
    "/api/v1/projects/project-http/work-items/item-http", principal, store.professorDevelopment, respond, "/api/v1",
  );
  expect(update?.status).toBe(200);
  const claims = await store.professorDevelopment.list("development_work_item_claims");
  expect(claims).toHaveLength(1);
  expect(claims[0]?.payload).toMatchObject({ workItemId: "item-http", subscriptionId: "sub-http", eventType: "work_item.todo" });
});
