import { describe, expect, test } from "bun:test";
import { SqliteStore } from "../src/db";
import { professorDevelopmentRepository } from "../src/professor-development-store";
import { assertHumanLockAllowsDecision, createHumanLock, createHumanLockDecisionReceipt, resolveHumanLock, updateHumanLock } from "../src/human-lock";

const human = { principalId: "user:alice", principalKind: "human" } as const;
const professor = { principalId: "professor.qa", principalKind: "agent" } as const;
const at = "2027-01-01T00:00:00.000Z";

describe("Human Lock domain", () => {
  test("subject lock has priority over project item type and blocks automatic approval", () => {
    const projectRule = createHumanLock({ lockId: "lock:stories", projectId: "p1", selectorType: "project_item_type", selector: { projectId: "p1", itemType: "user_story" }, reason: "all stories require a person", createdBy: human, createdAt: at });
    const subjectRule = createHumanLock({ lockId: "lock:subject", projectId: "p1", selectorType: "subject", selector: { projectId: "p1", subjectType: "user_story", subjectId: "story-1" }, subjectType: "user_story", subjectId: "story-1", reason: "sensitive story", createdBy: human, createdAt: at });
    const result = resolveHumanLock([projectRule, subjectRule], { projectId: "p1", subjectType: "user_story", subjectId: "story-1", itemType: "user_story" }, at);
    expect(result.locked).toBe(true);
    expect(result.lock?.lockId).toBe("lock:subject");
    expect(() => assertHumanLockAllowsDecision(result, "accepted", professor)).toThrow("HUMAN_LOCK_FINAL_DECISION_REQUIRED");
    expect(() => assertHumanLockAllowsDecision(result, "accepted", human)).toThrow("HUMAN_LOCK_FINAL_DECISION_REQUIRED");
  });

  test("parent lock is inherited by child task and platform rule matches all stories", () => {
    const parent = createHumanLock({ lockId: "lock:epic", selectorType: "subject", selector: { subjectType: "epic", subjectId: "epic-1" }, subjectType: "epic", subjectId: "epic-1", reason: "epic gate", createdBy: human, createdAt: at });
    const inherited = resolveHumanLock([parent], { projectId: "p1", subjectType: "task", subjectId: "task-1", parentId: "story-1", ancestorIds: ["epic-1"], ancestorContexts: [{ projectId: "p1", subjectType: "epic", subjectId: "epic-1" }] }, at);
    expect(inherited.locked).toBe(true);
    expect(inherited.inherited).toBe(true);
    const platform = createHumanLock({ lockId: "lock:platform-story", selectorType: "platform", selector: { platform: "mao", subjectType: "user_story" }, reason: "stories need human approval", createdBy: human, createdAt: at });
    expect(resolveHumanLock([platform], { projectId: "p2", subjectType: "user_story", subjectId: "s2", platform: "mao" }, at).locked).toBe(true);
  });

  test("only human Principal can create final decision receipts", () => {
    expect(() => createHumanLockDecisionReceipt({ lockId: "lock:1", subjectId: "task-1", subjectRevision: 2, decision: "human_approved", reason: "checked", recommendationCommentIds: [], principal: professor })).toThrow("HUMAN_LOCK_HUMAN_PRINCIPAL_REQUIRED");
    const receipt = createHumanLockDecisionReceipt({ lockId: "lock:1", subjectId: "task-1", subjectRevision: 2, decision: "human_approved", reason: "checked", recommendationCommentIds: ["comment:1"], principal: human, createdAt: at });
    expect(receipt.principalKind).toBe("human");
    expect(receipt.digest).toMatch(/^sha256:/);
  });

  test("lock update uses revision fencing and digest changes", () => {
    const lock = createHumanLock({ lockId: "lock:1", projectId: "p1", selectorType: "project", selector: { projectId: "p1" }, reason: "approval", createdBy: human, createdAt: at });
    const next = updateHumanLock(lock, { enabled: false, actor: human, expectedRevision: 1, updatedAt: at });
    expect(next.enabled).toBe(false);
    expect(next.revision).toBe(2);
    expect(next.digest).not.toBe(lock.digest);
    expect(() => updateHumanLock(lock, { enabled: false, actor: human, expectedRevision: 4 })).toThrow("HUMAN_LOCK_REVISION_CONFLICT");
    expect(() => updateHumanLock(lock, { enabled: false, actor: professor })).toThrow("HUMAN_LOCK_HUMAN_PRINCIPAL_REQUIRED");
  });

  test("human lock and receipt persist with stable IDs", async () => {
    const db = new SqliteStore(":memory:", ":memory:");
    const repository = professorDevelopmentRepository(db.db);
    const lock = createHumanLock({ lockId: "lock:persisted", projectId: "p1", selectorType: "item_type", selector: { itemType: "task" }, reason: "manual gate", createdBy: human, createdAt: at });
    await repository.saveHumanLock({ id: lock.lockId, payload: lock, status: "enabled", revision: lock.revision, createdAt: at, updatedAt: at });
    const receipt = createHumanLockDecisionReceipt({ lockId: lock.lockId, subjectId: "task-1", subjectRevision: 1, decision: "human_rejected", reason: "needs changes", recommendationCommentIds: [], principal: human, createdAt: at });
    await repository.saveHumanLockReceipt({ id: receipt.receiptId, payload: receipt, status: "completed", revision: 1, createdAt: at, updatedAt: at });
    expect((await repository.get("human_locks", lock.lockId))?.payload.lockId).toBe(lock.lockId);
    expect((await repository.get("human_lock_receipts", receipt.receiptId))?.payload.decision).toBe("human_rejected");
  });
});

