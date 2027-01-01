import { expect, test } from "bun:test";
import { canonicalBytes, digestBytes } from "../src/legacy/foundation";
import { bindScriptPerception, evaluateScriptPromotion, outputPostconditionContract, perceptionStructureRevision, type ScriptPromotionCandidate } from "../src/operator-promotion-gate";
import { authorBoundCoverageProof } from "../src/operator-promotion-gate";
import { buildPromotionProofArtifact, promotionExceptionUniverse, verifyPromotionProofArtifact } from "../src/operator-promotion-proof";
import { scriptExceptionCoverageProof } from "../src/operator-skills";
import { scriptBoundary } from "../src/script-boundary";

function candidate(): ScriptPromotionCandidate {
  const agent = "operator-proof-agent";
  const cases = { application_failure: "repair", delivery_incomplete: "repair", machine_failure: "repair", resource_required: "foreman",
    schema_drift: "repair", timeout: "repair", transient: "repair", unknown_effect: "reconcile" };
  const coverage = { revision: scriptBoundary.revision, agent, cases, proof: scriptExceptionCoverageProof({ revision: scriptBoundary.revision, agent, cases }) };
  const authorContext = { agentId: agent, role: "operator" as const, contextRef: "author-run-1" };
  const currentStructure = perceptionStructureRevision({ machineId: "machine-1", sourceGeneration: "generation-1", schemaVersion: "mcu/1",
    labels: ["status"], createdAt: "2027-01-01T00:00:00.000Z" });
  const perceptionBinding = bindScriptPerception({ scriptVersionId: "version-1", entry: "main.ts", structure: currentStructure,
    requiredLabels: ["status"], verifiedBy: agent, verifiedAt: currentStructure.createdAt });
  const files = [{ path: "main.ts", digest: "sha256:" + "a".repeat(64) }];
  const outputContract = outputPostconditionContract({ revision: "contract-1", conditions: [
    { id: "status", kind: "status", path: "status", expected: "completed", description: "completed" },
  ] });
  const base = { revision: scriptBoundary.revision, agent, cases, proof: coverage.proof };
  return {
    boundaryRevision: scriptBoundary.revision, scriptVersionId: "version-1", entry: "main.ts", bundleFiles: files,
    bundleDigest: digestBytes(canonicalBytes({ versionId: "version-1", entry: "main.ts", files })), authorContext,
    exceptionCoverage: { ...coverage, authorProof: authorBoundCoverageProof(base, authorContext) }, perceptionBinding, currentStructure,
    outputContract, output: { status: "completed", value: {}, evidenceDigest: "sha256:" + "b".repeat(64) },
    trial: { passed: true, receiptDigest: "sha256:" + "c".repeat(64) },
  };
}

test("formal promotion proof enumerates every exception exactly once and binds all fences", () => {
  const value = candidate();
  const artifact = buildPromotionProofArtifact(value);
  expect(artifact.format).toBe("mao.operator-promotion-proof/1");
  expect(artifact.exceptionUniverse.map(row => row.id)).toEqual(promotionExceptionUniverse.map(row => row.id));
  expect(Object.values(artifact.checks).every(Boolean)).toBe(true);
  expect(verifyPromotionProofArtifact(value, artifact).digest).toBe(artifact.digest);
  expect(evaluateScriptPromotion({ ...value, proofArtifact: artifact }).promoted).toBe(true);
});

test("formal proof rejects missing, misclassified, or unknown exception coverage", () => {
  const value = candidate();
  const missing = { ...(value.exceptionCoverage as Record<string, unknown>), cases: { ...(value.exceptionCoverage as { cases: Record<string, string> }).cases } };
  delete (missing.cases as Record<string, string>).schema_drift;
  expect(evaluateScriptPromotion({ ...value, exceptionCoverage: missing }).promoted).toBe(false);
  const wrong = { ...(value.exceptionCoverage as Record<string, unknown>), cases: { ...(value.exceptionCoverage as { cases: Record<string, string> }).cases, unknown_effect: "repair" } };
  expect(evaluateScriptPromotion({ ...value, exceptionCoverage: wrong }).promoted).toBe(false);
});

test("proof digest and generation fence reject post-check edits", () => {
  const value = candidate();
  const artifact = buildPromotionProofArtifact(value);
  expect(() => verifyPromotionProofArtifact(value, { ...artifact, trialReceiptDigest: "sha256:" + "d".repeat(64) })).toThrow("OPERATOR_PROMOTION_PROOF_DIGEST_MISMATCH");
  const changed = perceptionStructureRevision({ machineId: "machine-1", sourceGeneration: "generation-2", schemaVersion: "mcu/1", labels: ["status"], createdAt: value.currentStructure.createdAt });
  expect(evaluateScriptPromotion({ ...value, currentStructure: changed }).promoted).toBe(false);
});
