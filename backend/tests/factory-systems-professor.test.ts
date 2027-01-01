import { describe, expect, test } from "bun:test";
import {
  approveFactoryProductionCandidate,
  createFactoryProductionCandidate,
  createFactoryProductionLine,
  createFactoryProductionUnit,
  createFactorySandbox,
  emergencyStopFactoryTarget,
  publishFactoryProductionCandidate,
  rollbackFactoryTarget,
  transitionFactoryExperiment,
  transitionFactorySandbox,
} from "../src/factory-systems-professor";

const at = "2027-01-01T00:00:00.000Z";
const unit = createFactoryProductionUnit({ id: "unit:encode", sandboxId: "sandbox:video", projectId: "project:video", name: "Encode", purpose: "Encode media", machineIds: ["machine:ffmpeg"], operatorIds: ["operator:encode"], actionIds: ["action:encode"], inputPorts: ["source"], outputPorts: ["video"] });
const line = createFactoryProductionLine({ id: "line:video", sandboxId: "sandbox:video", projectId: "project:video", unitIds: [unit.id], edges: [] }, [unit]);

describe("Factory Systems Professor", () => {
  test("creates an isolated development sandbox and fences production writes", () => {
    const sandbox = createFactorySandbox({ id: "sandbox:video", projectId: "project:video", repositoryRevisions: { "repo:video": "abc123" }, configDigest: "sha256:config", createdBy: "professor.factory_systems", createdAt: at, updatedAt: at });
    expect(sandbox.environment).toBe("development");
    expect(sandbox.status).toBe("created");
    expect(() => transitionFactorySandbox(sandbox, { type: "ready", at })).toThrow("FACTORY_SANDBOX_TRANSITION_INVALID");
    expect(transitionFactorySandbox(transitionFactorySandbox(sandbox, { type: "start", at }), { type: "ready", at }).status).toBe("ready");
  });

  test("builds a line and rejects units from a different sandbox", () => {
    expect(line.digest).toMatch(/^sha256:/);
    expect(() => createFactoryProductionLine({ id: "line:bad", sandboxId: "sandbox:other", projectId: "project:video", unitIds: [unit.id], edges: [] }, [unit])).toThrow("FACTORY_LINE_UNIT_INVALID");
  });

  test("keeps unknown experiment effects out of an immutable candidate", () => {
    const experiment = { id: "experiment:1", sandboxId: "sandbox:video", projectId: "project:video", lineId: line.id, kind: "experiment" as const, status: "queued" as const, inputDigest: "sha256:input", revision: 1, createdAt: at, updatedAt: at };
    const unknown = transitionFactoryExperiment(transitionFactoryExperiment(experiment, { type: "start", at }), { type: "unknown", error: "lost receipt", at });
    expect(unknown.status).toBe("unknown");
    expect(() => createFactoryProductionCandidate({ id: "candidate:bad", projectId: "project:video", sandboxId: "sandbox:video", sourceEnvironmentRevision: "dev:1", repositoryRevisions: { "repo:video": "abc123" }, line, units: [unit], capabilityProfile: {}, configurationDigest: "sha256:config", permissionScope: { environment: "development" }, evidence: [{ id: "experiment:1", kind: "experiment", digest: "sha256:output", status: "unknown", summary: "Unknown effect" }], risks: [], rollbackPlan: { reason: "previous" }, createdBy: "professor.factory_systems", createdAt: at })).toThrow("FACTORY_CANDIDATE_EVIDENCE_INCOMPLETE");
  });

  test("freezes candidate digest and requires Foreman approval before publication", () => {
    const candidate = createFactoryProductionCandidate({ id: "candidate:video", projectId: "project:video", sandboxId: "sandbox:video", sourceEnvironmentRevision: "dev:1", repositoryRevisions: { "repo:video": "abc123" }, line, units: [unit], capabilityProfile: { machine: "ready" }, configurationDigest: "sha256:config", permissionScope: { environment: "development" }, evidence: [{ id: "test:1", kind: "test", digest: "sha256:test", status: "passed", summary: "Unit and line checks passed" }], risks: ["provider availability"], rollbackPlan: { targetCandidateId: "candidate:previous", reason: "previous approved candidate" }, createdBy: "professor.factory_systems", createdAt: at });
    expect(candidate.status).toBe("immutable");
    expect(() => publishFactoryProductionCandidate(candidate, { sourceEnvironmentRevision: "dev:1", candidateDigest: candidate.candidateDigest, at })).toThrow("FACTORY_CANDIDATE_NOT_APPROVED");
    const approved = approveFactoryProductionCandidate(candidate, { foremanId: "foreman", candidateDigest: candidate.candidateDigest, at });
    expect(publishFactoryProductionCandidate(approved, { sourceEnvironmentRevision: "dev:1", candidateDigest: approved.candidateDigest, at }).status).toBe("published");
    expect(() => approveFactoryProductionCandidate(candidate, { foremanId: "foreman", candidateDigest: "sha256:stale", at })).toThrow("FACTORY_CANDIDATE_DIGEST_MISMATCH");
  });

  test("emergency stop and rollback use generation and lease fencing", () => {
    const state = { targetKind: "line" as const, targetId: "line:video", generation: 2, status: "running" as const, activeCandidateId: "candidate:current", updatedAt: at };
    const stopped = emergencyStopFactoryTarget(state, { actorId: "professor.factory_systems", generation: 2, leaseToken: "lease:1", at });
    expect(stopped.state.status).toBe("stopped");
    expect(stopped.receipt.outcome).toBe("succeeded");
    expect(() => emergencyStopFactoryTarget(state, { actorId: "professor.factory_systems", generation: 1, leaseToken: "lease:1", at })).toThrow("FACTORY_EMERGENCY_FENCE_MISMATCH");
    const rollback = rollbackFactoryTarget(stopped.state, { actorId: "foreman", generation: 3, leaseToken: "lease:2", approvedCandidateId: "candidate:previous", at });
    expect(rollback.state.status).toBe("rolled_back");
    expect(rollback.state.activeCandidateId).toBe("candidate:previous");
  });
});
