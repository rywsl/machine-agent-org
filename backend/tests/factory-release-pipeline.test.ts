import { expect, test } from "bun:test";
import { approveProductionCandidate, assertCandidateEvidence, assertEmergencyAction, createProductionCandidate, transitionPublication, verifyProductionCandidate, type PublicationAttempt } from "../src/factory-release-pipeline";

const digest = (char: string) => `sha256:${char.repeat(64)}`;
const candidateInput = () => ({ id: "candidate-1", projectId: "project-1", sourceEnvironment: "test" as const, sourceEnvironmentRevision: "test-rev", repositoryRevision: { app: "commit-1" }, configurationDigest: digest("a"), permissionScopeDigest: digest("b"), productionUnitDigest: digest("c"), productionLineDigest: digest("d"), acceptanceCriteriaDigest: digest("e"), experimentReceiptIds: ["experiment-1"], testReceiptIds: ["test-1"], qaVerificationReceiptId: "qa-1", qaVerificationDigest: digest("f"), createdBy: "factory", createdAt: "2027-01-01T00:00:00.000Z" });
const evidence = () => ({ qaReceiptId: "qa-1", qaReceiptDigest: digest("f"), qaStatus: "accepted" as const, acceptanceCriteriaDigest: digest("e"), sourceEnvironmentRevision: "test-rev", repositoryRevision: { app: "commit-1" }, configurationDigest: digest("a"), permissionScopeDigest: digest("b") });

test("candidate requires QA evidence and Foreman approval before publication", () => {
  const draft = createProductionCandidate(candidateInput());
  expect(() => assertCandidateEvidence(draft, { ...evidence(), qaStatus: "accepted", sourceEnvironmentRevision: "stale" })).toThrow();
  const verified = verifyProductionCandidate(draft, evidence());
  expect(verified.status).toBe("verified");
  expect(() => approveProductionCandidate(verified, { approverId: "professor.factory_systems", approverRole: "factory_systems", at: "2027-01-01T00:01:00.000Z" }, evidence())).toThrow();
  const approved = approveProductionCandidate(verified, { approverId: "foreman", approverRole: "foreman", at: "2027-01-01T00:01:00.000Z" }, evidence());
  expect(approved.candidate.status).toBe("approved");
  expect(approved.approval.candidateDigest).toBe(verified.candidateDigest);
});

test("publication unknown requires reconciliation and cannot be retried blindly", () => {
  const base: PublicationAttempt = { id: "publication:req-1", candidateId: "candidate-1", projectId: "project-1", requestId: "req-1", status: "queued", candidateDigest: digest("a"), expectedGeneration: 1, leaseToken: "lease", createdAt: "2027-01-01T00:00:00.000Z", updatedAt: "2027-01-01T00:00:00.000Z" };
  const running = transitionPublication(base, { type: "start" });
  const unknown = transitionPublication(running, { type: "unknown", error: "lost host" });
  expect(unknown.status).toBe("unknown");
  expect(() => transitionPublication(unknown, { type: "start" })).toThrow();
  const reconciled = transitionPublication(unknown, { type: "reconcile", receiptId: "reconcile-1" });
  expect(reconciled.status).toBe("reconciled");
});

test("emergency actions are fenced and limited to predefined operations", () => {
  expect(() => assertEmergencyAction({ action: "stop_line", actorRole: "factory_systems", reason: "safety", targetGeneration: 2, leaseToken: "lease" })).not.toThrow();
  expect(() => assertEmergencyAction({ action: "stop_line", actorRole: "professor" as never, reason: "safety", targetGeneration: 2, leaseToken: "lease" })).toThrow();
  expect(() => assertEmergencyAction({ action: "arbitrary" as never, actorRole: "foreman", reason: "safety", targetGeneration: 2, leaseToken: "lease" })).toThrow();
});
