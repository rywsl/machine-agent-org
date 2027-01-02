import { expect, test } from "bun:test";
import { SqliteStore } from "../src/db";
import { beginSkillEvaluation, compareSkillEvaluation, createSkillEvaluation, loadSkillEvaluation, recordSkillEvaluationRun, saveSkillEvaluation, submitSkillEvaluationReview, activateSkillEvaluation, transitionSkillEvaluation, type SkillEvaluation } from "../src/skill-evaluation";
import { createProfessorSkill } from "../src/professor-skills";
import { handleHumanLockHttp } from "../src/human-lock-http";
import { professorDevelopmentRepository } from "../src/professor-development-store";

const at = "2027-01-02T00:00:00.000Z";
const base = () => createSkillEvaluation({ projectId:"project-1", skillId:"skill-1", oldVersionId:"version-old", newVersionId:"version-new",
  requestId:"request-1", workloadDigest:"workload", inputDigest:"input", environmentDigest:"env", isolationDigest:"isolated",
  variants:[
    { variantId:"old", kind:"old", skillId:"skill-1", versionId:"version-old", contentDigest:"digest-old" },
    { variantId:"new", kind:"new", skillId:"skill-1", versionId:"version-new", contentDigest:"digest-new" },
    { variantId:"no-skill", kind:"no_skill" },
  ], createdAt:at });
const run = (evaluation: SkillEvaluation, variantId: string, value: number, correctness = "same") => ({
  runId: evaluation.id + ":" + variantId, variantId, inputDigest:evaluation.inputDigest, workloadDigest:evaluation.workloadDigest,
  environmentDigest:evaluation.environmentDigest, metrics:[{name:"latency", baseline:value, candidate:value, unit:"ms", direction:"lower" as const, tolerance:0.1}],
  outputDigest:"output:"+variantId, correctnessDigest:correctness, sideEffectState:"none" as const, receiptId:"receipt:"+variantId, generation:1, createdAt:at,
});

test("Skill evaluation creates blind no-skill/old/new variants with stable digest and idempotent begin", async () => {
  const evaluation = base();
  expect(evaluation.variants.map(v => v.kind)).toEqual(["old","new","no_skill"]);
  expect(new Set(evaluation.variants.map(v => v.blindLabel)).size).toBe(3);
  expect(evaluation.blindEvaluatorDigest).toMatch(/^sha256:/);
  const store = new SqliteStore(":memory:",":memory:");
  const repo = professorDevelopmentRepository(store.db);
  const first = await beginSkillEvaluation(repo, { ...evaluation, id:evaluation.id });
  const second = await beginSkillEvaluation(repo, { ...evaluation, id:evaluation.id });
  expect(second.id).toBe(first.id);
  expect(await loadSkillEvaluation(repo, first.id)).toMatchObject({ id:first.id, revision:1, status:"draft" });
});

test("Skill evaluation enforces isolated runs, comparison and lifecycle stages", () => {
  let evaluation = transitionSkillEvaluation(base(), "trial");
  expect(() => recordSkillEvaluationRun(evaluation, { ...run(evaluation,"old",12), sideEffectState:"unknown" })).toThrow("SKILL_EVALUATION_UNKNOWN_EFFECT");
  evaluation = recordSkillEvaluationRun(evaluation, run(evaluation,"old",12));
  evaluation = recordSkillEvaluationRun(evaluation, run(evaluation,"new",8));
  evaluation = recordSkillEvaluationRun(evaluation, run(evaluation,"no-skill",14));
  const comparison = compareSkillEvaluation(evaluation, { correctnessEqual:true });
  expect(comparison.status).toBe("confirmed_improvement");
  evaluation = transitionSkillEvaluation(evaluation, "benchmark", { comparison });
  expect(() => transitionSkillEvaluation(evaluation, "review")).not.toThrow();
  expect(() => transitionSkillEvaluation(evaluation, "active", { reviewApproved:true, humanApproved:true })).toThrow("SKILL_EVALUATION_TRANSITION_INVALID");
});

test("Skill evaluation rejects input/environment drift and run conflicts", () => {
  let evaluation = transitionSkillEvaluation(base(), "trial");
  expect(() => recordSkillEvaluationRun(evaluation, { ...run(evaluation,"old",1), inputDigest:"other" })).toThrow("SKILL_EVALUATION_CONTEXT_MISMATCH");
  evaluation = recordSkillEvaluationRun(evaluation, run(evaluation,"old",1));
  expect(() => recordSkillEvaluationRun(evaluation, { ...run(evaluation,"old",1), outputDigest:"changed" })).toThrow("SKILL_EVALUATION_RUN_CONFLICT");
  expect(() => recordSkillEvaluationRun(evaluation, { ...run(evaluation,"old",1), outputDigest:"conflict" })).toThrow("SKILL_EVALUATION_RUN_CONFLICT");
});

test("Skill evaluation review uses unified review and Human Lock, then activates the skill", async () => {
  const store = new SqliteStore(":memory:",":memory:");
  const repo = professorDevelopmentRepository(store.db);
  const skill = createProfessorSkill({ id:"skill-1", name:"Skill", scope:"personal", ownerProfessorId:"prof-1", sourceKind:"professor",
    status:"trial", createdBy:"prof-1", createdAt:at, version:"new", content:"new skill" });
  await repo.saveProfessorSkill({ id:skill.id, status:skill.status, revision:1, payload:skill, createdAt:at, updatedAt:at });
  let evaluation = base();
  evaluation = { ...evaluation, newVersionId: skill.versions[0].id, variants: evaluation.variants.map(variant => variant.kind === "new" ? { ...variant, versionId: skill.versions[0].id } : variant) };
  evaluation = transitionSkillEvaluation(evaluation, "trial");
  evaluation = recordSkillEvaluationRun(evaluation, run(evaluation,"old",10));
  evaluation = recordSkillEvaluationRun(evaluation, run(evaluation,"new",5));
  evaluation = recordSkillEvaluationRun(evaluation, run(evaluation,"no-skill",11));
  evaluation = transitionSkillEvaluation(evaluation, "benchmark", { comparison:compareSkillEvaluation(evaluation, { correctnessEqual:true }) });
  evaluation = transitionSkillEvaluation(evaluation, "review");
  const reviewed = await submitSkillEvaluationReview(repo, evaluation, { principalId:"reviewer-1", principalKind:"human" }, { requestId:"review-1", decision:"accepted" });
  expect(reviewed.review.decision).toBe("accepted");
  expect(reviewed.evaluation.status).toBe("accepted");
  const active = await activateSkillEvaluation(repo, reviewed.evaluation, { review:reviewed.review, requestId:"activate-1", humanApproved:true });
  expect(active.status).toBe("active");
  expect((await repo.get("professor_skills","skill-1"))?.payload.status).toBe("active");
  expect(await repo.list("review_records")).toHaveLength(1);
  expect(await repo.list("review_receipts")).toHaveLength(1);
});

test("Skill evaluation cannot activate an advisory review while Human Lock is pending", async () => {
  const store = new SqliteStore(":memory:",":memory:");
  const repo = professorDevelopmentRepository(store.db);
  const lockRequest = new Request("http://localhost/api/v1/human-locks", { method:"POST", headers:{"content-type":"application/json"},
    body:JSON.stringify({ projectId:"project-1", selectorType:"subject", subjectType:"skill", subjectId:"skill-1", selector:{subjectType:"skill",subjectId:"skill-1"}, reason:"Review required" }) });
  const human = { role:"user", principalId:"user-1", principalKind:"human" };
  const created = await handleHumanLockHttp(lockRequest, "/api/v1/human-locks", human, repo, (body,status=200)=>Response.json(body,{status}), "/api/v1");
  expect(created?.status).toBe(201);
  let evaluation = transitionSkillEvaluation(base(), "trial");
  evaluation = recordSkillEvaluationRun(evaluation, run(evaluation,"old",10));
  evaluation = recordSkillEvaluationRun(evaluation, run(evaluation,"new",5));
  evaluation = recordSkillEvaluationRun(evaluation, run(evaluation,"no-skill",11));
  evaluation = transitionSkillEvaluation(evaluation, "benchmark", { comparison:compareSkillEvaluation(evaluation, { correctnessEqual:true }) });
  evaluation = transitionSkillEvaluation(evaluation, "review");
  const reviewed = await submitSkillEvaluationReview(repo, evaluation, { principalId:"reviewer-1", principalKind:"professor" }, { requestId:"review-lock", decision:"accepted" });
  expect(reviewed.review.decision).toBe("human_approval_pending");
  await expect(activateSkillEvaluation(repo, reviewed.evaluation, { review:reviewed.review, requestId:"activate-lock" })).rejects.toThrow("SKILL_EVALUATION_REVIEW_REQUIRED");
});
