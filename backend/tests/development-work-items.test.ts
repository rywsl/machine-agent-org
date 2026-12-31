import { expect, test } from "bun:test";
import {
  assertDevelopmentWorkItemGraph,
  claimLeaseActive,
  createDevelopmentWorkItem,
  createDevelopmentWorkItemClaim,
  matchesProfessorSubscription,
  transitionDevelopmentWorkItem,
  validateDevelopmentWorkItemGraph,
  workItemSubscriptionIdempotencyKey,
  type DevelopmentWorkItem,
  type ProfessorSubscription,
} from "../src/development-work-items";

const item = (id: string, type: DevelopmentWorkItem["type"], parentId?: string, projectId = "p1"): DevelopmentWorkItem => ({
  ...createDevelopmentWorkItem({ id, type, parentId, projectId, title: id, createdBy: "user", at: "2026-01-01T00:00:00Z" }),
});

test("work item hierarchy accepts Epic to Sub-task and rejects wrong parents, missing parents, and cycles", () => {
  const graph = [item("e", "epic"), item("f", "feature", "e"), item("s", "user_story", "f"), item("t", "task", "s"), item("st", "sub_task", "t")];
  expect(validateDevelopmentWorkItemGraph(graph)).toEqual([]);
  assertDevelopmentWorkItemGraph(graph);
  expect(validateDevelopmentWorkItemGraph([item("f", "feature", "missing")])[0]?.code).toBe("missing_parent");
  expect(validateDevelopmentWorkItemGraph([item("e", "epic"), item("t", "task", "e")])[0]?.code).toBe("wrong_parent_type");
  const cycle = [item("a", "feature", "b"), item("b", "epic", "a")];
  expect(validateDevelopmentWorkItemGraph(cycle).some(error => error.code === "cycle")).toBe(true);
});

test("new Professor work is suspend and suspend to todo requires review or manual override", () => {
  const created = createDevelopmentWorkItem({ id: "e", projectId: "p", type: "epic", title: "Architecture", createdBy: "prof", at: "2026-01-01T00:00:00Z" });
  expect(created.status).toBe("suspend");
  expect(() => transitionDevelopmentWorkItem(created, "todo", { kind: "professor", id: "prof" }, 1, "2026-01-01T00:01:00Z"))
    .toThrow("DEVELOPMENT_WORK_ITEM_TODO_REQUIRES_REVIEW");
  const approved = transitionDevelopmentWorkItem(created, "todo", { kind: "expert_meeting", id: "meeting", meetingApproved: true }, 1, "2026-01-01T00:01:00Z");
  expect(approved.item.status).toBe("todo");
  expect(approved.event.manualOverride).toBe(false);
  const manual = transitionDevelopmentWorkItem(created, "todo", { kind: "user", id: "u", reason: "用户确认进入下一阶段" }, 1, "2026-01-01T00:02:00Z");
  expect(manual.event.manualOverride).toBe(true);
  expect(() => transitionDevelopmentWorkItem(created, "todo", { kind: "user", id: "u" }, 1, "2026-01-01T00:02:00Z"))
    .toThrow("DEVELOPMENT_WORK_ITEM_OVERRIDE_REASON_REQUIRED");
});

test("status transitions enforce revision and terminal behavior", () => {
  const base = item("t", "task");
  const todo = transitionDevelopmentWorkItem(base, "todo", { kind: "foreman", id: "f", reason: "ready" }, 1, "2026-01-01T00:01:00Z").item;
  const active = transitionDevelopmentWorkItem(todo, "in_progress", { kind: "professor", id: "p" }, 2, "2026-01-01T00:02:00Z").item;
  const review = transitionDevelopmentWorkItem(active, "review", { kind: "professor", id: "p" }, 3, "2026-01-01T00:03:00Z").item;
  expect(transitionDevelopmentWorkItem(review, "done", { kind: "professor", id: "verify" }, 4, "2026-01-01T00:04:00Z").item.status).toBe("done");
  expect(() => transitionDevelopmentWorkItem(review, "done", { kind: "professor", id: "verify" }, 3, "2026-01-01T00:04:00Z"))
    .toThrow("DEVELOPMENT_WORK_ITEM_REVISION_CONFLICT");
});

test("subscriptions match project, type, status, all labels, repositories, and event", () => {
  const work = { ...item("t", "task"), status: "todo" as const, labels: ["backend", "architecture"], repositoryIds: ["repo-1"] };
  const subscription: ProfessorSubscription = {
    id: "sub", professorId: "prof", projectId: "p1", types: ["task"], statuses: ["todo"], labels: ["backend", "architecture"],
    repositoryIds: ["repo-1"], eventTypes: ["work_item.todo"], enabled: true, priority: 1, revision: 1,
  };
  expect(matchesProfessorSubscription(work, subscription, "work_item.todo")).toBe(true);
  expect(matchesProfessorSubscription(work, { ...subscription, labels: ["backend", "frontend"] }, "work_item.todo")).toBe(false);
  expect(matchesProfessorSubscription(work, { ...subscription, eventTypes: ["work_item.review"] }, "work_item.todo")).toBe(false);
  expect(matchesProfessorSubscription(work, { ...subscription, enabled: false }, "work_item.todo")).toBe(false);
});

test("claims have stable idempotency and bounded leases", () => {
  const subscription: ProfessorSubscription = { id: "sub", groupId: "backend", enabled: true, priority: 1, revision: 2 };
  const first = createDevelopmentWorkItemClaim({ id: "claim-1", workItemId: "t", subscription, leaseToken: "lease", claimedAt: "2026-01-01T00:00:00Z", expiresAt: "2026-01-01T01:00:00Z" });
  const secondKey = workItemSubscriptionIdempotencyKey("sub", "t");
  expect(first.idempotencyKey).toBe(secondKey);
  expect(claimLeaseActive(first, "2026-01-01T00:59:59Z")).toBe(true);
  expect(claimLeaseActive(first, "2026-01-01T01:00:00Z")).toBe(false);
  expect(() => createDevelopmentWorkItemClaim({ id: "bad", workItemId: "t", subscription, leaseToken: "lease", claimedAt: "2026-01-01T01:00:00Z", expiresAt: "2026-01-01T00:00:00Z" })).toThrow("DEVELOPMENT_CLAIM_LEASE_INVALID");
  expect(() => createDevelopmentWorkItemClaim({ id: "bad", workItemId: "t", subscription: { ...subscription, groupId: undefined }, leaseToken: "lease", claimedAt: "2026-01-01T00:00:00Z", expiresAt: "2026-01-01T01:00:00Z" })).toThrow("DEVELOPMENT_CLAIM_OWNER_REQUIRED");
});
