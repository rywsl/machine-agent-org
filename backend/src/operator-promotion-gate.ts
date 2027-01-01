import { canonicalBytes, canonicalJson, digestBytes } from "./legacy/foundation";
import { scriptExceptionCoverageProof, validateScriptExceptionCoverage } from "./operator-skills";
import { assertPromotionProofComplete, type PromotionProofArtifact } from "./operator-promotion-proof";

export type PerceptionStructureRevision = Readonly<{
  id: string;
  machineId: string;
  sourceGeneration: string;
  schemaVersion: string;
  structureDigest: string;
  labels: readonly string[];
  createdAt: string;
}>;

export type ScriptPerceptionBinding = Readonly<{
  scriptVersionId: string;
  entry: string;
  structureRevisionId: string;
  structureDigest: string;
  requiredLabels: readonly string[];
  compatibilityDigest: string;
  verifiedBy: string;
  verifiedAt: string;
}>;

export type AuthorContext = Readonly<{
  agentId: string;
  role: "operator" | "foreman";
  contextRef: string;
}>;

export type OutputPostcondition = Readonly<{
  id: string;
  kind: "status" | "field_present" | "field_equals" | "array_contains";
  path: string;
  expected?: unknown;
  description: string;
}>;

export type OutputPostconditionContract = Readonly<{
  revision: string;
  conditions: readonly OutputPostcondition[];
  digest: string;
}>;

export type ScriptOutput = Readonly<{
  status: string;
  value: Record<string, unknown>;
  evidenceDigest: string;
}>;

export type ScriptPromotionCandidate = Readonly<{
  boundaryRevision: string;
  scriptVersionId: string;
  entry: string;
  bundleFiles: readonly { path: string; digest: string }[];
  bundleDigest: string;
  authorContext: AuthorContext;
  exceptionCoverage: unknown;
  perceptionBinding: ScriptPerceptionBinding;
  currentStructure: PerceptionStructureRevision;
  outputContract: OutputPostconditionContract;
  output: ScriptOutput;
  trial: { passed: boolean; receiptDigest: string };
  /** Optional persisted artifact. When omitted the gate creates one from the
   * durable candidate fields and returns its digest in the decision. */
  proofArtifact?: PromotionProofArtifact;
}>;

export type ScriptPromotionDecision = Readonly<{
  promoted: boolean;
  reasons: readonly string[];
  digest: string;
  proofArtifact?: PromotionProofArtifact;
  checks: Readonly<{
    authorContext: boolean;
    exceptionCoverage: boolean;
    bundle: boolean;
    perception: boolean;
    output: boolean;
    trial: boolean;
    proof: boolean;
  }>;
}>;

const nonEmpty = (value: unknown, name: string, max = 512): string => {
  if (typeof value !== "string" || !value.trim() || value.length > max) throw new Error(`${name}_INVALID`);
  return value.trim();
};

const labels = (value: readonly string[]): string[] => {
  if (!Array.isArray(value) || value.length > 256) throw new Error("PERCEPTION_LABELS_INVALID");
  const result = value.map((item) => nonEmpty(item, "PERCEPTION_LABEL", 128));
  if (new Set(result).size !== result.length) throw new Error("PERCEPTION_LABELS_DUPLICATE");
  return result.sort();
};

export function perceptionStructureRevision(input: Omit<PerceptionStructureRevision, "id" | "structureDigest"> & { id?: string; structureDigest?: string }): PerceptionStructureRevision {
  const machineId = nonEmpty(input.machineId, "PERCEPTION_MACHINE");
  const sourceGeneration = nonEmpty(input.sourceGeneration, "PERCEPTION_SOURCE_GENERATION");
  const schemaVersion = nonEmpty(input.schemaVersion, "PERCEPTION_SCHEMA");
  const createdAt = nonEmpty(input.createdAt, "PERCEPTION_CREATED_AT", 64);
  const normalizedLabels = labels(input.labels);
  const structureDigest = digestBytes(canonicalBytes({ machineId, sourceGeneration, schemaVersion, labels: normalizedLabels }));
  if (input.structureDigest !== undefined && input.structureDigest !== structureDigest) throw new Error("PERCEPTION_STRUCTURE_DIGEST_MISMATCH");
  return { id: input.id ? nonEmpty(input.id, "PERCEPTION_REVISION_ID") : structureDigest, machineId, sourceGeneration, schemaVersion,
    structureDigest, labels: normalizedLabels, createdAt };
}

export function bindScriptPerception(input: {
  scriptVersionId: string;
  entry: string;
  structure: PerceptionStructureRevision;
  requiredLabels: readonly string[];
  verifiedBy: string;
  verifiedAt: string;
}): ScriptPerceptionBinding {
  const scriptVersionId = nonEmpty(input.scriptVersionId, "SCRIPT_VERSION");
  const entry = nonEmpty(input.entry, "SCRIPT_ENTRY", 330);
  const requiredLabels = labels(input.requiredLabels);
  const available = new Set(input.structure.labels);
  if (requiredLabels.some((label) => !available.has(label))) throw new Error("PERCEPTION_REQUIRED_LABEL_UNAVAILABLE");
  const compatibilityDigest = digestBytes(canonicalBytes({ scriptVersionId, entry, structureRevisionId: input.structure.id,
    structureDigest: input.structure.structureDigest, requiredLabels }));
  return { scriptVersionId, entry, structureRevisionId: input.structure.id, structureDigest: input.structure.structureDigest,
    requiredLabels, compatibilityDigest, verifiedBy: nonEmpty(input.verifiedBy, "PERCEPTION_VERIFIED_BY"),
    verifiedAt: nonEmpty(input.verifiedAt, "PERCEPTION_VERIFIED_AT", 64) };
}

export function assertPerceptionCompatible(binding: ScriptPerceptionBinding, structure: PerceptionStructureRevision): void {
  const verified = perceptionStructureRevision(structure);
  if (verified.structureDigest !== structure.structureDigest || verified.id !== structure.id) throw new Error("PERCEPTION_STRUCTURE_DIGEST_MISMATCH");
  if (binding.structureRevisionId !== structure.id || binding.structureDigest !== structure.structureDigest) throw new Error("PERCEPTION_STRUCTURE_DRIFT");
  const available = new Set(structure.labels);
  if (binding.requiredLabels.some((label) => !available.has(label))) throw new Error("PERCEPTION_REQUIRED_LABEL_UNAVAILABLE");
  const expected = digestBytes(canonicalBytes({ scriptVersionId: binding.scriptVersionId, entry: binding.entry,
    structureRevisionId: binding.structureRevisionId, structureDigest: binding.structureDigest, requiredLabels: [...binding.requiredLabels].sort() }));
  if (binding.compatibilityDigest !== expected) throw new Error("PERCEPTION_BINDING_DIGEST_MISMATCH");
}

function pathParts(path: string): string[] {
  const value = nonEmpty(path, "POSTCONDITION_PATH", 256);
  if (!/^[A-Za-z_][A-Za-z0-9_.]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/.test(value)) throw new Error("POSTCONDITION_PATH_INVALID");
  return value.split(".");
}

function atPath(value: unknown, path: string): unknown {
  return pathParts(path).reduce<unknown>((current, part) => current && typeof current === "object" && !Array.isArray(current)
    ? (current as Record<string, unknown>)[part] : undefined, value);
}

export function outputPostconditionContract(input: { revision: string; conditions: readonly OutputPostcondition[] }): OutputPostconditionContract {
  const revision = nonEmpty(input.revision, "POSTCONDITION_REVISION");
  if (!Array.isArray(input.conditions) || input.conditions.length === 0 || input.conditions.length > 128) throw new Error("POSTCONDITION_CONDITIONS_INVALID");
  const conditions = input.conditions.map((condition) => {
    const id = nonEmpty(condition.id, "POSTCONDITION_ID", 128);
    const description = nonEmpty(condition.description, "POSTCONDITION_DESCRIPTION", 500);
    const kind = condition.kind;
    if (!["status", "field_present", "field_equals", "array_contains"].includes(kind)) throw new Error("POSTCONDITION_KIND_INVALID");
    const path = kind === "status" ? "status" : nonEmpty(condition.path, "POSTCONDITION_PATH");
    pathParts(path);
    if ((kind === "status" || kind === "field_equals" || kind === "array_contains") && condition.expected === undefined) throw new Error("POSTCONDITION_EXPECTED_REQUIRED");
    return { id, kind, path, description, ...(condition.expected === undefined ? {} : { expected: condition.expected }) } as OutputPostcondition;
  }).sort((a, b) => a.id.localeCompare(b.id));
  if (new Set(conditions.map((condition) => condition.id)).size !== conditions.length) throw new Error("POSTCONDITION_ID_DUPLICATE");
  return { revision, conditions, digest: digestBytes(canonicalBytes({ revision, conditions })) };
}

export function evaluateOutputPostconditions(contract: OutputPostconditionContract, output: ScriptOutput): { passed: boolean; failures: string[] } {
  const failures: string[] = [];
  const equal = (left: unknown, right: unknown) => {
    try { return canonicalJson(left) === canonicalJson(right); } catch { return false; }
  };
  for (const condition of contract.conditions) {
    const actual = condition.kind === "status" ? output.status : atPath(output.value, condition.path);
    const ok = condition.kind === "status" ? actual === condition.expected
      : condition.kind === "field_present" ? actual !== undefined
      : condition.kind === "field_equals" ? equal(actual, condition.expected)
      : Array.isArray(actual) && actual.some((item) => equal(item, condition.expected));
    if (!ok) failures.push(condition.id);
  }
  return { passed: failures.length === 0, failures };
}

export function authorBoundCoverageProof(coverage: { revision: string; agent: string; cases: Record<string, string>; proof: string }, author: AuthorContext): string {
  return digestBytes(canonicalBytes(["mao.script-author-bound-coverage/1", coverage.proof, author.agentId, author.role, author.contextRef]));
}

export function evaluateScriptPromotion(candidate: ScriptPromotionCandidate): ScriptPromotionDecision {
  const reasons: string[] = [];
  let exceptionCoverage = false;
  try {
    const coverage = validateScriptExceptionCoverage(candidate.exceptionCoverage, candidate.boundaryRevision);
    exceptionCoverage = coverage.agent === candidate.authorContext.agentId
      && authorBoundCoverageProof(coverage, candidate.authorContext) === (candidate.exceptionCoverage as Record<string, unknown>).authorProof;
  } catch { exceptionCoverage = false; }
  if (!exceptionCoverage) reasons.push("author-bound exception coverage is invalid");
  const authorContext = Boolean(candidate.authorContext.agentId && candidate.authorContext.contextRef
    && (candidate.authorContext.role === "operator" || candidate.authorContext.role === "foreman"));
  if (!authorContext) reasons.push("managed script must be authored by a recognized Agent context");
  let bundle = false;
  try {
    const files = [...candidate.bundleFiles].sort((a, b) => a.path.localeCompare(b.path));
    bundle = candidate.bundleDigest === digestBytes(canonicalBytes({ versionId: candidate.scriptVersionId, entry: candidate.entry, files }));
  } catch { bundle = false; }
  if (!bundle) reasons.push("immutable script bundle digest is invalid");
  let perception = false;
  try { assertPerceptionCompatible(candidate.perceptionBinding, candidate.currentStructure); perception = true; } catch { perception = false; }
  if (!perception) reasons.push("MCU perception structure is incompatible");
  const output = evaluateOutputPostconditions(candidate.outputContract, candidate.output);
  if (!output.passed) reasons.push(`script output postconditions failed: ${output.failures.join(",")}`);
  const trial = candidate.trial.passed && /^sha256:[0-9a-f]{64}$/.test(candidate.trial.receiptDigest);
  if (!trial) reasons.push("independent trial receipt is missing or failed");
  let proof = false;
  let proofArtifact: PromotionProofArtifact | undefined;
  try {
    proofArtifact = assertPromotionProofComplete(candidate, candidate.proofArtifact);
    proof = Object.values(proofArtifact.checks).every(Boolean);
    if (!proof) reasons.push("formal promotion proof is incomplete");
  } catch (error) {
    proof = false;
    reasons.push(error instanceof Error ? error.message : "formal promotion proof is invalid");
  }
  const checks = { authorContext, exceptionCoverage, bundle, perception, output: output.passed, trial, proof };
  const proofDigest = proofArtifact?.digest;
  return { promoted: Object.values(checks).every(Boolean), reasons, checks, proofArtifact,
    digest: digestBytes(canonicalBytes({ boundaryRevision: candidate.boundaryRevision, scriptVersionId: candidate.scriptVersionId,
      authorContext: candidate.authorContext, perception: candidate.perceptionBinding.compatibilityDigest, output: candidate.outputContract.digest,
      trial: candidate.trial.receiptDigest, ...(proofDigest ? { proofArtifact: proofDigest } : {}), checks })) };
}
