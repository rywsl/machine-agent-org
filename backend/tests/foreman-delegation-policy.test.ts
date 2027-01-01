import { expect, test } from "bun:test";
import { professorCapabilities } from "../src/professor-domain";
import {
  classifyForemanTask,
  createForemanDelegationReceipt,
  decideForemanExecution,
  foremanCapabilitySuperset,
  listForemanDelegationReceipts,
  persistForemanDelegationReceipt,
} from "../src/foreman-delegation-policy";

test("Foreman capability superset includes every Professor capability", () => {
  for (const capability of professorCapabilities) expect(foremanCapabilitySuperset).toContain(capability);
  expect([...foremanCapabilitySuperset].sort()).toEqual([...professorCapabilities].sort());
});

test("heavy Foreman work defaults to ordered delegation while light and explicit direct work remain direct", () => {
  const heavy = {
    taskId: "task-heavy", requestId: "request-heavy", projectId: "project-1",
    requiresExternalResearch: true, requiresExperiments: true, estimatedCodeChanges: 12, requiresIndependentAcceptance: true,
  } as const;
  expect(classifyForemanTask(heavy)).toBe("heavy");
  expect(decideForemanExecution(heavy)).toMatchObject({ mode: "delegate", classification: "heavy", delegates: [
    "professor.research", "professor.factory_systems", "professor.developer", "professor.qa_verification",
  ] });
  expect(decideForemanExecution({ taskId: "task-light", requestId: "request-light" })).toMatchObject({ mode: "direct", classification: "light", reason: "light-task-direct-execution" });
  expect(decideForemanExecution({ ...heavy, taskId: "task-user-direct", requestId: "request-user-direct", userRequestedDirect: true })).toMatchObject({ mode: "direct", reason: "user-requested-direct-execution" });
  expect(decideForemanExecution({ taskId: "task-emergency", requestId: "request-emergency", emergencyAction: "rollback" })).toMatchObject({ mode: "direct", classification: "emergency", reason: "emergency:rollback" });
});

test("delegation receipts preserve decision reason, scope, revision and durable audit", async () => {
  const receipt = createForemanDelegationReceipt({ taskId: "task-research", requestId: "request-research", projectId: "project-1", actorId: "foreman-1", revision: "work-item:3", createdAt: "2027-01-01T00:00:00.000Z", requiresExternalResearch: true });
  expect(receipt.decision.mode).toBe("delegate");
  expect(receipt.scope).toEqual({ projectId: "project-1" });
  expect(receipt.digest).toMatch(/^sha256:/);
  let stored: any;
  const repository = {
    saveProfessorAuditEvent: async (entity: unknown) => { stored = entity; },
    list: async () => stored ? [stored] : [],
  } as any;
  await persistForemanDelegationReceipt(repository, receipt);
  expect(stored.payload.action).toBe("foreman.delegation");
  expect((await listForemanDelegationReceipts(repository, "project-1"))[0]).toMatchObject({ receiptId: receipt.receiptId, decision: { mode: "delegate" } });
});
