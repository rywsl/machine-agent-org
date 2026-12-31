import { expect, test } from "bun:test";
import { canonicalBytes, digestBytes } from "../src/legacy/foundation";
import { scriptBoundary } from "../src/script-boundary";
import {
  assertPerceptionCompatible,
  authorBoundCoverageProof,
  bindScriptPerception,
  evaluateOutputPostconditions,
  evaluateScriptPromotion,
  outputPostconditionContract,
  perceptionStructureRevision,
} from "../src/operator-promotion-gate";
import { scriptExceptionCoverageProof } from "../src/operator-skills";

const coverage = (author = "operator-1") => {
  const cases = { transient: "repair", timeout: "repair", unknown_effect: "reconcile", delivery_incomplete: "repair",
    machine_failure: "repair", application_failure: "repair", schema_drift: "repair", resource_required: "foreman" };
  const base = { revision: scriptBoundary.revision, agent: author, cases, proof: scriptExceptionCoverageProof({ revision: scriptBoundary.revision, agent: author, cases }) };
  const context = { agentId: author, role: "operator" as const, contextRef: "ctx-1" };
  return { ...base, authorProof: authorBoundCoverageProof(base, context), context };
};

const structure = () => perceptionStructureRevision({ machineId: "desktop-1", sourceGeneration: "g-1", schemaVersion: "mcu/1",
  labels: ["submit", "status"], createdAt: "2026-12-31T00:00:00.000Z" });

test("perception revisions and script bindings reject structure drift", () => {
  const current = structure();
  const binding = bindScriptPerception({ scriptVersionId: "version-1", entry: "main.ts", structure: current,
    requiredLabels: ["submit"], verifiedBy: "verification-1", verifiedAt: current.createdAt });
  expect(() => assertPerceptionCompatible(binding, current)).not.toThrow();
  const changed = perceptionStructureRevision({ machineId: "desktop-1", sourceGeneration: "g-2", schemaVersion: "mcu/1",
    labels: ["submit", "status"], createdAt: current.createdAt });
  expect(() => assertPerceptionCompatible(binding, changed)).toThrow("PERCEPTION_STRUCTURE_DRIFT");
  expect(() => assertPerceptionCompatible(binding, { ...current, structureDigest: "sha256:" + "0".repeat(64) })).toThrow("PERCEPTION_STRUCTURE_DIGEST_MISMATCH");
  expect(() => bindScriptPerception({ scriptVersionId: "version-1", entry: "main.ts", structure: current,
    requiredLabels: ["missing"], verifiedBy: "verification-1", verifiedAt: current.createdAt })).toThrow("PERCEPTION_REQUIRED_LABEL_UNAVAILABLE");
});

test("output postconditions are deterministic and report failed condition ids", () => {
  const contract = outputPostconditionContract({ revision: "contract-1", conditions: [
    { id: "status", kind: "status", path: "status", expected: "completed", description: "terminal status" },
    { id: "receipt", kind: "field_present", path: "receiptId", description: "receipt exists" },
    { id: "count", kind: "field_equals", path: "count", expected: 2, description: "two outputs" },
  ] });
  expect(evaluateOutputPostconditions(contract, { status: "completed", value: { receiptId: "r-1", count: 2 }, evidenceDigest: "sha256:" + "a".repeat(64) })).toEqual({ passed: true, failures: [] });
  expect(evaluateOutputPostconditions(contract, { status: "completed", value: { count: 1 }, evidenceDigest: "sha256:" + "a".repeat(64) })).toEqual({ passed: false, failures: ["count", "receipt"] });
});

test("script promotion requires author-bound coverage, immutable bundle, MCU binding, output proof and trial receipt", () => {
  const current = structure();
  const perception = bindScriptPerception({ scriptVersionId: "version-1", entry: "main.ts", structure: current,
    requiredLabels: ["submit"], verifiedBy: "verification-1", verifiedAt: current.createdAt });
  const outputContract = outputPostconditionContract({ revision: "contract-1", conditions: [
    { id: "status", kind: "status", path: "status", expected: "completed", description: "completed" },
    { id: "receipt", kind: "field_present", path: "receiptId", description: "receipt exists" },
  ] });
  const files = [{ path: "main.ts", digest: "sha256:" + "b".repeat(64) }];
  const author = coverage();
  const candidate = {
    boundaryRevision: scriptBoundary.revision, scriptVersionId: "version-1", entry: "main.ts", bundleFiles: files,
    bundleDigest: digestBytes(canonicalBytes({ versionId: "version-1", entry: "main.ts", files })), authorContext: author.context,
    exceptionCoverage: author, perceptionBinding: perception, currentStructure: current, outputContract,
    output: { status: "completed", value: { receiptId: "r-1" }, evidenceDigest: "sha256:" + "c".repeat(64) },
    trial: { passed: true, receiptDigest: "sha256:" + "d".repeat(64) },
  };
  expect(evaluateScriptPromotion(candidate).promoted).toBe(true);
  expect(evaluateScriptPromotion({ ...candidate, authorContext: { ...author.context, agentId: "other" }, exceptionCoverage: author }).promoted).toBe(false);
  expect(evaluateScriptPromotion({ ...candidate, currentStructure: perceptionStructureRevision({ machineId: "desktop-1", sourceGeneration: "g-2", schemaVersion: "mcu/1", labels: ["submit", "status"], createdAt: current.createdAt }) }).promoted).toBe(false);
  expect(evaluateScriptPromotion({ ...candidate, output: { ...candidate.output, status: "completed", value: { wrong: true } } }).promoted).toBe(false);
});
