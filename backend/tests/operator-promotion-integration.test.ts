import { expect, test } from "bun:test";
import { SqliteStore } from "../src/db";
import { LocalBlobProvider } from "../src/providers";
import { OperatorSkills, operatorSkillTrialReceiptDigest, scriptExceptionCoverageProof } from "../src/operator-skills";
import { scriptBoundary } from "../src/script-boundary";
import { canonicalBytes, digestBytes } from "../src/legacy/foundation";
import { bindRegisteredScript, capturePerceptionStructure } from "../src/operator-perception-registry";
import { bindScriptPerception, outputPostconditionContract, perceptionStructureRevision, type ScriptPromotionCandidate } from "../src/operator-promotion-gate";

const coverage = (agent = "author") => {
  const cases = { transient: "repair", timeout: "repair", unknown_effect: "reconcile", delivery_incomplete: "repair", machine_failure: "repair", application_failure: "repair", schema_drift: "repair", resource_required: "foreman" };
  const value = { revision: scriptBoundary.revision, agent, cases };
  return { ...value, proof: scriptExceptionCoverageProof(value) };
};

async function fixture(databasePath = ":memory:") {
  const store = new SqliteStore(databasePath, databasePath);
  const root = databasePath === ":memory:" ? `tmp/operator-promotion-${Date.now()}-${Math.random()}` : `${databasePath}.blobs`;
  const skills = new OperatorSkills(store.db, new LocalBlobProvider(root), () => store.timestamp());
  const scope = { businessSystemId: "business", unitId: "operator", runId: "author-run", unitRunId: "author-unit", attempt: 1 };
  const now = store.timestamp();
  store.db.query("INSERT INTO unit_runs(id,run_id,unit_id,status,attempt,created_at,updated_at) VALUES(?,?,?,'running',1,?,?)").run(scope.unitRunId, scope.runId, scope.unitId, now, now);
  await skills.select(scope, false);
  const saved = await skills.mailbox(scope, "operator.skill.save", { key: "managed", summary: "managed", applicability: "fixture", files: [{ path: "main.ts", content: "console.log('ok')" }], exceptionCoverage: coverage() }, async () => {}, value => value) as { versionId: string };
  const trial = { ...scope, runId: "trial-run", unitRunId: "trial-unit" };
  store.db.query("INSERT INTO unit_runs(id,run_id,unit_id,status,attempt,created_at,updated_at) VALUES(?,?,?,'running',1,?,?)").run(trial.unitRunId, trial.runId, trial.unitId, now, now);
  await skills.select(trial, false);
  await skills.recordScriptUse(trial, saved.versionId, "main.ts", true);
  store.db.query("INSERT INTO operator_programs(unit_run_id,attempt,revision,status,updated_at,snapshot) VALUES(?,1,1,'completed',?,?)").run(trial.unitRunId, now, "fixture");
  store.db.query("UPDATE unit_runs SET status='completed',outputs=?,accepted_output_contract=? WHERE id=?").run('["artifact://accepted"]', "accepted", trial.unitRunId);
  await skills.finish(trial);
  const selected = (await skills.list(scope)).versions.find(row => row.id === saved.versionId)!;
  const structure = perceptionStructureRevision({ machineId: scope.unitId, sourceGeneration: "generation-1", schemaVersion: "schema-1", labels: ["status"], createdAt: now });
  const binding = bindScriptPerception({ scriptVersionId: saved.versionId, entry: "main.ts", structure, requiredLabels: ["status"], verifiedBy: "test", verifiedAt: now });
  const contextRef = digestBytes(canonicalBytes(["mao.operator-context/1", selected.businessSystemId, selected.unitId, selected.runId, selected.unitRunId, selected.attempt]));
  const trialRow = store.db.query<{ unit_run_id: string; attempt: number; evidence: string | null; outcome: string }>("SELECT unit_run_id,attempt,evidence,outcome FROM operator_skill_attempts WHERE trial_version_id=? AND outcome='promoted' LIMIT 1").get(saved.versionId)!;
  const promotion: ScriptPromotionCandidate = {
    boundaryRevision: scriptBoundary.revision, scriptVersionId: saved.versionId, entry: "main.ts",
    bundleFiles: selected.document.files.map(file => ({ path: file.path, digest: file.digest })),
    bundleDigest: digestBytes(canonicalBytes({ versionId: saved.versionId, entry: "main.ts", files: selected.document.files.map(file => ({ path: file.path, digest: file.digest })) })),
    authorContext: { agentId: "author", role: "operator", contextRef }, exceptionCoverage: selected.document.exceptionCoverage,
    perceptionBinding: binding, currentStructure: structure, outputContract: outputPostconditionContract({ revision: "fixture", conditions: [{ id: "status", kind: "status", path: "status", expected: "completed", description: "completed" }] }),
    output: { status: "completed", value: {}, evidenceDigest: digestBytes(new TextEncoder().encode(trialRow.evidence ?? "")) },
    trial: { passed: true, receiptDigest: operatorSkillTrialReceiptDigest({ versionId: saved.versionId, unitRunId: trialRow.unit_run_id, attempt: trialRow.attempt, outcome: trialRow.outcome, evidence: trialRow.evidence }) },
  };
  return { store, skills, scope, promotion, structure, binding, versionId: saved.versionId };
}

async function seedRegistry(f: Awaited<ReturnType<typeof fixture>>, structure = f.structure) {
  const registered = capturePerceptionStructure({ projectId: f.scope.businessSystemId, machineId: structure.machineId, sourceGeneration: structure.sourceGeneration, schemaVersion: structure.schemaVersion, labels: structure.labels, createdAt: structure.createdAt });
  const binding = bindRegisteredScript({ projectId: f.scope.businessSystemId, scriptVersionId: f.versionId, entry: "main.ts", structure: registered, requiredLabels: ["status"], verifiedBy: "test", verifiedAt: structure.createdAt, receiptId: `perception-binding:${f.versionId}:${registered.id}` });
  const structurePayload = { projectId: f.scope.businessSystemId, machineId: registered.machineId, sourceGeneration: registered.sourceGeneration, schemaVersion: registered.schemaVersion, structureRevisionId: registered.id, structureDigest: registered.structureDigest, labels: [...registered.labels], captureReceipt: `perception-capture:${registered.id}` };
  await f.store.db.query("INSERT INTO operator_perception_structures(id,project_id,machine_id,source_generation,schema_version,structure_revision_id,structure_digest,labels,capture_receipt,payload,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)").run(registered.id, f.scope.businessSystemId, registered.machineId, registered.sourceGeneration, registered.schemaVersion, registered.id, registered.structureDigest, JSON.stringify(registered.labels), structurePayload.captureReceipt, JSON.stringify(structurePayload), registered.createdAt, registered.createdAt);
  const payload = { projectId: f.scope.businessSystemId, scriptVersionId: binding.scriptVersionId, entry: binding.entry, structureRevisionId: binding.structureRevisionId, structureDigest: binding.structureDigest, machineId: registered.machineId, sourceGeneration: registered.sourceGeneration, schemaVersion: registered.schemaVersion, labels: [...registered.labels], requiredLabels: [...binding.requiredLabels], compatibilityDigest: binding.compatibilityDigest, verifiedBy: binding.verifiedBy, verifiedAt: binding.verifiedAt, receiptId: binding.receiptId };
  await f.store.db.query("INSERT INTO operator_script_bindings(id,project_id,script_version_id,entry,structure_revision_id,compatibility_digest,verified_by,verified_at,payload,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)").run(binding.id, f.scope.businessSystemId, binding.scriptVersionId, binding.entry, binding.structureRevisionId, binding.compatibilityDigest, binding.verifiedBy, binding.verifiedAt, JSON.stringify(payload), binding.verifiedAt, binding.verifiedAt);
}

test("publish requires a durable perception binding and structure", async () => {
  const f = await fixture();
  try { await expect(f.skills.publish(f.scope, f.versionId, "target", f.promotion)).rejects.toThrow("OPERATOR_SKILL_PERCEPTION_BINDING_UNAVAILABLE"); }
  finally { f.store.close(); }
});

test("publish ignores forged perception payload and records registry links", async () => {
  const f = await fixture();
  try {
    await seedRegistry(f);
    const result = await f.skills.publish(f.scope, f.versionId, "target", { ...f.promotion, currentStructure: { ...f.structure, labels: ["forged"] }, perceptionBinding: { ...f.binding, structureDigest: "sha256:" + "0".repeat(64) } });
    expect(result).toMatchObject({ published: true });
    const proof = f.store.db.query<{ decision: string }>("SELECT decision FROM operator_skill_promotion_proofs WHERE version_id=?").get(f.versionId)!;
    expect(JSON.parse(proof.decision).perception.structureRevisionId).toBe(f.structure.id);
  } finally { f.store.close(); }
});

test("publish rejects a binding after the machine moves to a newer structure revision", async () => {
  const f = await fixture();
  try {
    await seedRegistry(f);
    const next = perceptionStructureRevision({ machineId: f.structure.machineId, sourceGeneration: "generation-2", schemaVersion: "schema-1", labels: ["status", "submit"], createdAt: new Date(Date.parse(f.structure.createdAt) + 1000).toISOString() });
    const payload = { machineId: next.machineId, sourceGeneration: next.sourceGeneration, schemaVersion: next.schemaVersion, structureRevisionId: next.id, structureDigest: next.structureDigest, labels: [...next.labels], captureReceipt: `perception-capture:${next.id}` };
    await f.store.db.query("INSERT INTO operator_perception_structures(id,project_id,machine_id,source_generation,schema_version,structure_revision_id,structure_digest,labels,capture_receipt,payload,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)").run(next.id, f.scope.businessSystemId, next.machineId, next.sourceGeneration, next.schemaVersion, next.id, next.structureDigest, JSON.stringify(next.labels), payload.captureReceipt, JSON.stringify(payload), next.createdAt, next.createdAt);
    await expect(f.skills.publish(f.scope, f.versionId, "target", f.promotion)).rejects.toThrow("OPERATOR_SKILL_PERCEPTION_STRUCTURE_DRIFT");
  } finally { f.store.close(); }
});

test("production trial replay survives a control-plane restart and publication is idempotent", async () => {
  const root = `tmp/operator-production-trial-${Date.now()}-${Math.random()}`;
  const databasePath = `${root}.db`;
  const first = await fixture(databasePath);
  const versionId = first.versionId;
  const scope = first.scope;
  const promotion = first.promotion;
  try {
    await seedRegistry(first);
    const published = await first.skills.publish(scope, versionId, "target", promotion);
    expect(published).toMatchObject({ published: true, duplicate: false, versionId, targetSystemId: "target" });
    const proofBefore = first.store.db.query<{ decision_digest: string; decision: string }>(
      "SELECT decision_digest,decision FROM operator_skill_promotion_proofs WHERE version_id=? AND business_system_id=? AND target_system_id=?",
    ).get(versionId, scope.businessSystemId, "target");
    expect(proofBefore?.decision_digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(JSON.parse(proofBefore!.decision).trialReceiptDigest).toBeTruthy();
  } finally {
    first.store.close();
  }

  const reopened = new SqliteStore(databasePath, databasePath);
  try {
    const replaySkills = new OperatorSkills(reopened.db, new LocalBlobProvider(`${databasePath}.blobs`), () => reopened.timestamp());
    const replay = await replaySkills.publish(scope, versionId, "target", promotion);
    expect(replay).toMatchObject({ published: true, duplicate: true, versionId, targetSystemId: "target" });
    const publications = reopened.db.query<{ count: number }>(
      "SELECT COUNT(*) AS count FROM operator_skill_publications WHERE version_id=? AND business_system_id=?",
    ).get(versionId, "target");
    expect(Number(publications?.count)).toBe(1);
    const proofs = reopened.db.query<{ count: number }>(
      "SELECT COUNT(*) AS count FROM operator_skill_promotion_proofs WHERE version_id=? AND business_system_id=? AND target_system_id=?",
    ).get(versionId, scope.businessSystemId, "target");
    expect(Number(proofs?.count)).toBe(1);
  } finally {
    reopened.close();
    try {
      const fs = await import("node:fs/promises");
      await Promise.all([
        fs.rm(databasePath, { recursive: true, force: true }),
        fs.rm(`${databasePath}.blobs`, { recursive: true, force: true }),
      ]);
    } catch { /* fixture cleanup is best effort */ }
  }
});
