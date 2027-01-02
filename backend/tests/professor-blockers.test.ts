import { describe, expect, test } from "bun:test";
import {
  applyProfessorHumanAction,
  beginProfessorBlockerReconcile,
  claimProfessorResourceBlocker,
  createProfessorResourceBlocker,
  isProfessorResourceBlocker,
  professorBlockerToHumanActionCard,
  requestProfessorHumanAction,
  resolveProfessorResourceBlocker,
} from "../src/professor-blockers";
import { validateHumanActionAnswer } from "../src/human-action-cards";

test("Professor resource blocker preserves scope, generation and receipt chain", () => {
  let blocker = createProfessorResourceBlocker({
    businessId: "business-1", projectId: "project-1", machineId: "machine-1", runId: "run-1",
    attempt: 2, generation: 3, resourceKind: "payment", reason: "Video provider quota is exhausted",
    messageDigest: "sha256:" + "a".repeat(64), createdAt: "2026-01-01T00:00:00.000Z",
  });
  expect(blocker.id).toMatch(/^blocker:/);
  expect(isProfessorResourceBlocker(blocker)).toBe(true);
  blocker = claimProfessorResourceBlocker(blocker, "foreman-receipt-1", "2026-01-01T00:01:00.000Z");
  blocker = requestProfessorHumanAction(blocker, "2026-01-01T00:02:00.000Z");
  blocker = applyProfessorHumanAction(blocker, "user-receipt-1", "2026-01-01T00:03:00.000Z");
  blocker = beginProfessorBlockerReconcile(blocker, "2026-01-01T00:04:00.000Z");
  blocker = resolveProfessorResourceBlocker(blocker, "reconcile-receipt-1", "2026-01-01T00:05:00.000Z", 3);
  expect(blocker).toMatchObject({ state: "resolved", foremanReceiptId: "foreman-receipt-1", userReceiptId: "user-receipt-1", reconcileReceiptId: "reconcile-receipt-1", generation: 3 });
});

test("Professor blocker projects to a deduplicated resource_required human card", () => {
  const blocker = createProfessorResourceBlocker({ projectId: "project-1", runId: "run-1", attempt: 1, generation: 1, resourceKind: "login", reason: "Provider login is required", messageDigest: "sha256:" + "b".repeat(64), createdAt: "2026-01-01T00:00:00.000Z" });
  const card = professorBlockerToHumanActionCard(blocker);
  expect(card).toMatchObject({ kind: "resource_required", sourceRef: blocker.id, idempotencyKey: `professor-blocker:${blocker.id}` });
  expect(card.payload).toMatchObject({ blockerId: blocker.id, resourceKind: "login", generation: 1 });
  expect(card.answerSchema).toHaveProperty("properties.action.enum", ["provide_resource", "defer", "cancel"]);
  expect(validateHumanActionAnswer({ kind: card.kind, payload: card.payload }, { action: "provide_resource" })).toEqual({ action: "provide_resource" });
  expect(() => validateHumanActionAnswer({ kind: card.kind, payload: card.payload }, { action: "unexpected" })).toThrow("HUMAN_ACTION_OPTION_INVALID");
});

test("generation mismatch and terminal replay are rejected", () => {
  const blocker = createProfessorResourceBlocker({ machineId: "machine-1", attempt: 1, generation: 2, resourceKind: "captcha", reason: "Captcha required", messageDigest: "sha256:" + "c".repeat(64), createdAt: "2026-01-01T00:00:00.000Z" });
  let current = requestProfessorHumanAction(blocker, "2026-01-01T00:01:00.000Z");
  current = applyProfessorHumanAction(current, "user-receipt", "2026-01-01T00:02:00.000Z");
  current = beginProfessorBlockerReconcile(current, "2026-01-01T00:03:00.000Z");
  expect(() => resolveProfessorResourceBlocker(current, "reconcile", "2026-01-01T00:04:00.000Z", 1)).toThrow("PROFESSOR_BLOCKER_GENERATION_MISMATCH");
  current = resolveProfessorResourceBlocker(current, "reconcile", "2026-01-01T00:04:00.000Z", 2);
  expect(() => requestProfessorHumanAction(current, "2026-01-01T00:05:00.000Z")).toThrow("PROFESSOR_BLOCKER_TERMINAL");
});
