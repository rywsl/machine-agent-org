import { canonicalBytes, digestBytes } from "./legacy/foundation";
import { validateScriptExceptionCoverage } from "./operator-skills";
import type { ScriptPromotionCandidate } from "./operator-promotion-gate";

/**
 * The promotion proof is deliberately data-only.  It can be persisted beside
 * the promotion decision and independently recomputed without invoking an
 * Agent, a model, or the original trial worker.
 */
export const promotionExceptionUniverse = [
  { id: "application_failure", actions: ["foreman", "repair"] as const, responsible: ["author", "foreman"] as const, retry: true, terminal: false, receipt: true },
  { id: "delivery_incomplete", actions: ["foreman", "reconcile", "repair"] as const, responsible: ["author", "foreman"] as const, retry: true, terminal: false, receipt: true },
  { id: "machine_failure", actions: ["foreman", "repair"] as const, responsible: ["author", "foreman"] as const, retry: true, terminal: false, receipt: true },
  { id: "resource_required", actions: ["foreman"] as const, responsible: ["foreman"] as const, retry: false, terminal: true, receipt: true },
  { id: "schema_drift", actions: ["foreman", "repair"] as const, responsible: ["author", "foreman"] as const, retry: true, terminal: false, receipt: true },
  { id: "timeout", actions: ["foreman", "reconcile", "repair"] as const, responsible: ["author", "foreman"] as const, retry: true, terminal: false, receipt: true },
  { id: "transient", actions: ["foreman", "reconcile", "repair"] as const, responsible: ["author", "foreman"] as const, retry: true, terminal: false, receipt: true },
  { id: "unknown_effect", actions: ["foreman", "reconcile"] as const, responsible: ["author", "foreman"] as const, retry: false, terminal: true, receipt: true },
] as const;

export type PromotionProofArtifact = Readonly<{
  format: "mao.operator-promotion-proof/1";
  scriptVersionId: string;
  boundaryRevision: string;
  author: { agentId: string; role: string; contextRef: string };
  trialReceiptDigest: string;
  bundleDigest: string;
  perception: { structureRevisionId: string; structureDigest: string; sourceGeneration: string; bindingDigest: string };
  output: { contractDigest: string; evidenceDigest: string };
  exceptionUniverse: readonly (typeof promotionExceptionUniverse[number] & { selectedAction: string; selectedResponsible: string })[];
  generationFence: { scriptVersionId: string; structureRevisionId: string; sourceGeneration: string };
  checks: { exhaustive: boolean; mutuallyExclusive: boolean; responsibilities: boolean; unknownSink: boolean; outputContract: boolean; structureBinding: boolean; generationFenced: boolean };
  digest: string;
}>;

type ProofWithoutDigest = Omit<PromotionProofArtifact, "digest">;

function digestArtifact(value: ProofWithoutDigest): string {
  return digestBytes(canonicalBytes(["mao.operator-promotion-proof/1", value]));
}

function baseArtifact(candidate: ScriptPromotionCandidate): ProofWithoutDigest {
  const coverage = validateScriptExceptionCoverage(candidate.exceptionCoverage, candidate.boundaryRevision);
  const byId = new Map(promotionExceptionUniverse.map(item => [item.id, item]));
  const exceptionUniverse = Object.entries(coverage.cases).sort(([a], [b]) => a.localeCompare(b)).map(([id, selectedAction]) => {
    const item = byId.get(id as (typeof promotionExceptionUniverse)[number]["id"]);
    if (!item) throw new Error("OPERATOR_PROMOTION_PROOF_UNKNOWN_EXCEPTION");
    const selectedResponsible = selectedAction === "foreman" ? "foreman" : "author";
    return { ...item, selectedAction, selectedResponsible };
  });
  const exhaustive = exceptionUniverse.length === promotionExceptionUniverse.length
    && exceptionUniverse.every((row, index) => row.id === promotionExceptionUniverse[index].id);
  const mutuallyExclusive = exceptionUniverse.every(row => row.actions.includes(row.selectedAction as never));
  const responsibilities = exceptionUniverse.every(row => row.responsible.includes(row.selectedResponsible as never));
  const unknownSink = exceptionUniverse.find(row => row.id === "unknown_effect")?.selectedAction === "reconcile"
    || exceptionUniverse.find(row => row.id === "unknown_effect")?.selectedAction === "foreman";
  let outputContract = false;
  try {
    const expectedContractDigest = digestBytes(canonicalBytes({ revision: candidate.outputContract.revision, conditions: candidate.outputContract.conditions }));
    outputContract = candidate.outputContract.digest === expectedContractDigest
      && /^sha256:[0-9a-f]{64}$/.test(candidate.output.evidenceDigest);
  } catch { outputContract = false; }
  const structureBinding = candidate.perceptionBinding.structureRevisionId === candidate.currentStructure.id
    && candidate.perceptionBinding.structureDigest === candidate.currentStructure.structureDigest;
  const generationFenced = Boolean(candidate.currentStructure.sourceGeneration)
    && candidate.perceptionBinding.scriptVersionId === candidate.scriptVersionId
    && candidate.perceptionBinding.structureRevisionId === candidate.currentStructure.id;
  return {
    format: "mao.operator-promotion-proof/1",
    scriptVersionId: candidate.scriptVersionId,
    boundaryRevision: candidate.boundaryRevision,
    author: { agentId: candidate.authorContext.agentId, role: candidate.authorContext.role, contextRef: candidate.authorContext.contextRef },
    trialReceiptDigest: candidate.trial.receiptDigest,
    bundleDigest: candidate.bundleDigest,
    perception: { structureRevisionId: candidate.currentStructure.id, structureDigest: candidate.currentStructure.structureDigest,
      sourceGeneration: candidate.currentStructure.sourceGeneration, bindingDigest: candidate.perceptionBinding.compatibilityDigest },
    output: { contractDigest: candidate.outputContract.digest, evidenceDigest: candidate.output.evidenceDigest },
    exceptionUniverse,
    generationFence: { scriptVersionId: candidate.scriptVersionId, structureRevisionId: candidate.currentStructure.id,
      sourceGeneration: candidate.currentStructure.sourceGeneration },
    checks: { exhaustive, mutuallyExclusive, responsibilities, unknownSink, outputContract, structureBinding, generationFenced },
  };
}

export function buildPromotionProofArtifact(candidate: ScriptPromotionCandidate): PromotionProofArtifact {
  const value = baseArtifact(candidate);
  return { ...value, digest: digestArtifact(value) };
}

/** Recompute the artifact and reject any persisted artifact that was edited. */
export function verifyPromotionProofArtifact(candidate: ScriptPromotionCandidate, artifact: PromotionProofArtifact): PromotionProofArtifact {
  const expected = buildPromotionProofArtifact(candidate);
  const { digest: suppliedDigest, ...withoutDigest } = artifact;
  if (suppliedDigest !== digestArtifact(withoutDigest)) throw new Error("OPERATOR_PROMOTION_PROOF_DIGEST_MISMATCH");
  if (JSON.stringify(artifact) !== JSON.stringify(expected)) throw new Error("OPERATOR_PROMOTION_PROOF_CONTEXT_MISMATCH");
  if (!Object.values(expected.checks).every(Boolean)) throw new Error("OPERATOR_PROMOTION_PROOF_INCOMPLETE");
  return expected;
}

export function assertPromotionProofComplete(candidate: ScriptPromotionCandidate, artifact?: PromotionProofArtifact): PromotionProofArtifact {
  const expected = buildPromotionProofArtifact(candidate);
  if (!Object.values(expected.checks).every(Boolean)) throw new Error("OPERATOR_PROMOTION_PROOF_INCOMPLETE");
  if (artifact) return verifyPromotionProofArtifact(candidate, artifact);
  return expected;
}
