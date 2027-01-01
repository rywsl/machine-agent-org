import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { managementCapabilityDocument } from "../src/management-capabilities";
import { writePlatformContract } from "../src/platform-contract";
import { professorCapabilities } from "../src/professor-domain";
import { builtinProfessorSkills, builtinSkillIdsForProfessorKind, defaultProfessorToolBindings } from "../src/professor-catalog";
import {
  approveFactoryProductionCandidate,
  assertFactoryProductionReadOnly,
  createFactoryProductionCandidate,
  createFactoryProductionLine,
  createFactoryProductionUnit,
  createFactorySandbox,
  emergencyStopFactoryTarget,
  publishFactoryProductionCandidate,
  rollbackFactoryTarget,
  transitionFactoryExperiment,
  transitionFactorySandbox,
  type FactoryExperiment,
} from "../src/factory-systems-professor";
import {
  assertResearchSourcesConsistent,
  completeResearchDelegation,
  createResearchDelegation,
  createResearchEvidence,
  createResearchReceipt,
  createResearchReport,
  createResearchSource,
  createResearchTask,
} from "../src/research-professor";

test("Foreman CLI catalogue stays compact while exposing research and factory operations", () => {
  const document = managementCapabilityDocument({});
  expect(document.reads.cli).toContain("factory management");
  const byOperation = new Map(document.items.map(item => [item.op, item]));
  for (const operation of ["research.search", "research.fetch", "factory.resources", "business.unit.declare", "business.graph.release.publish"]) {
    const entry = byOperation.get(operation);
    expect(entry).toBeDefined();
    expect(entry!.parameters).toBeDefined();
    expect(entry!.authorization.length).toBeGreaterThan(0);
    expect(entry!.readBack).toContain("result");
    expect(entry!.execution.channel).toBeDefined();
  }
  // The directory carries contracts only. It must not inline full role skill bodies.
  const serialized = JSON.stringify(document);
  expect(serialized).not.toContain("This is a platform builtin skill");
  expect(serialized).not.toContain("# Research Professor");
});

test("Foreman contract mounts a total skill index and separate lazy fragments", () => {
  const root = mkdtempSync(join(tmpdir(), "mao-foreman-injection-"));
  try {
    const directory = writePlatformContract(join(root, "foreman"), "foreman", "en-US");
    const index = readFileSync(join(directory, "contract", "foreman", "index.md"), "utf8");
    const research = readFileSync(join(directory, "contract", "foreman", "research.md"), "utf8");
    expect(index).toContain("research");
    expect(index).toContain("skill");
    expect(research.length).toBeGreaterThan(index.length / 2);
    expect(index).not.toContain("Search primary sources");
    expect(existsSync(join(directory, "contract", "foreman", "research.md"))).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("default Professor grants cover the complete capability set and tools remain production-read-only", () => {
  expect(professorCapabilities).toContain("development.execute");
  expect(professorCapabilities).toContain("production.propose");
  expect(professorCapabilities).toContain("subagent.spawn");
  const tools = defaultProfessorToolBindings("professor.factory_systems", "specialist", "2027-01-01T00:00:00.000Z");
  expect(tools.some(tool => tool.toolId === "board.read")).toBe(true);
  expect(tools.find(tool => tool.toolId === "production.read")?.permission).toBe("read");
  expect(() => defaultProfessorToolBindings("professor.qa_verification", "qa", "2027-01-01T00:00:00.000Z")).not.toThrow();
  expect(builtinSkillIdsForProfessorKind("researcher")).toContain("mao.skill.research.sources");
  expect(builtinProfessorSkills("2027-01-01T00:00:00.000Z").length).toBeGreaterThan(20);
});

test("Research Professor produces source-backed report and delegation receipt", () => {
  const task = createResearchTask({ id: "research-task-1", question: "Compare video frameworks", searchScope: ["official docs", "repositories"], requestedBy: "foreman-1", researchProfessorId: "professor.research" });
  const source = createResearchSource({ sourceId: "source-1", taskId: task.id, url: "https://example.test/video#section", sourceKind: "framework", fetchedAt: "2027-01-01T00:00:00.000Z", responseStatus: 200 });
  const evidence = createResearchEvidence({ evidenceId: "evidence-1", sourceId: source.sourceId, summary: "Framework supports required pipeline", claims: ["supports pipeline"], confidence: "high", createdAt: "2027-01-01T00:00:00.000Z" });
  const report = createResearchReport({ id: "report-1", taskId: task.id, question: task.question, searchScope: task.searchScope, sourceIds: [source.sourceId], evidence: [evidence], feasibility: "feasible", dependencies: [], risks: [], internalExperimentProposals: ["run a sandbox benchmark"], limitations: [], createdAt: "2027-01-01T00:00:00.000Z" }, [source], "receipt-research-1");
  const receipt = createResearchReceipt({ id: "receipt-research-1", taskId: task.id, researchProfessorId: task.researchProfessorId, requestedBy: task.requestedBy, status: "completed", runSnapshotDigest: "run-digest", promptDigest: "prompt-digest", skillsDigest: "skills-digest", permissionDigest: "permission-digest", sourceDigest: report.sourceDigest, evidenceDigest: report.evidenceDigest, reportDigest: report.reportDigest, createdAt: "2027-01-01T00:00:00.000Z" });
  const delegation = createResearchDelegation({ delegationId: "delegation-1", taskId: task.id, foremanId: "foreman-1", professorId: task.researchProfessorId, status: "researching", createdAt: "2027-01-01T00:00:00.000Z" });
  const completed = completeResearchDelegation(delegation, { status: "completed", resultDigest: report.reportDigest, researchReceiptId: receipt.id }, "2027-01-01T00:01:00.000Z");
  expect(report.sourceDigest).toBeTruthy();
  expect(receipt.receiptDigest).toBeTruthy();
  expect(completed.researchReceiptId).toBe(receipt.id);
  expect(() => assertResearchSourcesConsistent([source, { ...source, sourceId: "source-2", sourceDigest: "different" }])).toThrow("RESEARCH_SOURCE_CONFLICT");
});

test("Factory Systems Professor isolates development, records experiments, and gates publication", () => {
  const sandbox = createFactorySandbox({ id: "sandbox-1", projectId: "project-1", repositoryRevisions: { app: "sha-1" }, configDigest: "config-1", createdBy: "professor.factory_systems", createdAt: "2027-01-01T00:00:00.000Z", updatedAt: "2027-01-01T00:00:00.000Z" });
  const running = transitionFactorySandbox(sandbox, { type: "start", at: "2027-01-01T00:01:00.000Z" });
  const ready = transitionFactorySandbox(running, { type: "ready", at: "2027-01-01T00:02:00.000Z" });
  const unit = createFactoryProductionUnit({ id: "unit-1", sandboxId: ready.id, projectId: ready.projectId, name: "decode", purpose: "decode video", machineIds: ["machine-1"], operatorIds: ["operator-1"], actionIds: ["action-1"], inputPorts: ["input"], outputPorts: ["output"] });
  const line = createFactoryProductionLine({ id: "line-1", sandboxId: ready.id, projectId: ready.projectId, unitIds: [unit.id], edges: [] }, [unit]);
  const experiment: FactoryExperiment = { id: "experiment-1", sandboxId: ready.id, projectId: ready.projectId, lineId: line.id, kind: "experiment", status: "queued", inputDigest: "input-1", revision: 1, createdAt: "2027-01-01T00:03:00.000Z", updatedAt: "2027-01-01T00:03:00.000Z" };
  const started = transitionFactoryExperiment(experiment, { type: "start", at: "2027-01-01T00:04:00.000Z" });
  const succeeded = transitionFactoryExperiment(started, { type: "succeed", outputDigest: "output-1", receiptId: "experiment-receipt-1", at: "2027-01-01T00:05:00.000Z" });
  const candidate = createFactoryProductionCandidate({ id: "candidate-1", projectId: ready.projectId, sandboxId: ready.id, sourceEnvironmentRevision: "dev-rev-1", repositoryRevisions: ready.repositoryRevisions, line, units: [unit], capabilityProfile: { video: true }, configurationDigest: ready.configDigest, permissionScope: { projectId: ready.projectId }, evidence: [{ id: "experiment-evidence", kind: "experiment", digest: succeeded.outputDigest!, status: "passed", summary: "experiment passed" }], risks: [], rollbackPlan: { reason: "rollback to previous approved candidate" }, createdBy: "professor.factory_systems", createdAt: "2027-01-01T00:06:00.000Z" });
  const approved = approveFactoryProductionCandidate(candidate, { foremanId: "foreman-1", candidateDigest: candidate.candidateDigest, at: "2027-01-01T00:07:00.000Z" });
  const published = publishFactoryProductionCandidate(approved, { sourceEnvironmentRevision: "dev-rev-1", candidateDigest: candidate.candidateDigest, at: "2027-01-01T00:08:00.000Z" });
  expect(published.status).toBe("published");
  expect(() => assertFactoryProductionReadOnly("production", "config.write")).toThrow("FACTORY_PRODUCTION_WRITE_FORBIDDEN");
  expect(() => assertFactoryProductionReadOnly("production", "emergency_stop")).not.toThrow();
  const stopped = emergencyStopFactoryTarget({ targetKind: "line", targetId: line.id, generation: 1, status: "running", activeCandidateId: published.id, updatedAt: "2027-01-01T00:08:00.000Z" }, { actorId: "professor.factory_systems", generation: 1, leaseToken: "lease-1", at: "2027-01-01T00:09:00.000Z" });
  const rolledBack = rollbackFactoryTarget(stopped.state, { actorId: "foreman-1", generation: stopped.state.generation, leaseToken: "lease-2", approvedCandidateId: "candidate-previous", at: "2027-01-01T00:10:00.000Z" });
  expect(rolledBack.state.status).toBe("rolled_back");
  expect(stopped.receipt.action).toBe("factory.emergency_stop");
  expect(rolledBack.receipt.action).toBe("factory.rollback");
});
