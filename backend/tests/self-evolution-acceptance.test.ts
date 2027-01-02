import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { SqliteStore } from "../src/db";
import { professorDevelopmentRepository } from "../src/professor-development-store";
import { handleLearningHttp } from "../src/learning-http";
import {
  beginSkillEvaluation, compareSkillEvaluation, createSkillEvaluation, recordSkillEvaluationRun,
  submitSkillEvaluationReview, transitionSkillEvaluation, activateSkillEvaluation, saveSkillEvaluation,
} from "../src/skill-evaluation";
import { createProfessorSkill } from "../src/professor-skills";
import { handleHumanLockHttp } from "../src/human-lock-http";
import { normalizeSkillSchedulingMetadata, skillSchedulingMetadataDigest, compareSkillSchedulingMetadata } from "../src/skill-scheduling-metadata";
import { operatorExecution } from "../src/operator-program";
import type { FrozenProduction } from "../src/production-delivery";

const at = "2027-01-03T00:00:00.000Z";
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const human = { role: "user", principalId: "human:1", principalKind: "human" };
const professor = { role: "professor", principalId: "professor.perf", professorId: "professor.perf", principalKind: "professor" };

function response(body: unknown, status = 200) { return Response.json(body, { status }); }
function request(method: string, path: string, body: unknown = undefined) {
  return new Request("http://localhost/api/v1" + path, {
    method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
  });
}
async function learning(repo: ReturnType<typeof professorDevelopmentRepository>, principal: typeof human, body: Record<string, unknown>) {
  const path = "/api/v1/learning/records";
  const result = await handleLearningHttp(request("POST", path, body), path, principal, repo, response, "/api/v1", { clock: { now: () => new Date(at) } as never });
  expect(result).toBeDefined();
  return result!.json() as Promise<Record<string, any>>;
}
function run(evaluation: ReturnType<typeof createSkillEvaluation>, variantId: string, latency: number, correctness = "same") {
  return {
    runId: evaluation.id + ":" + variantId, variantId, inputDigest: evaluation.inputDigest, workloadDigest: evaluation.workloadDigest,
    environmentDigest: evaluation.environmentDigest, metrics: [{ name: "latency", baseline: latency, candidate: latency, unit: "ms", direction: "lower" as const, tolerance: 0.1 }],
    outputDigest: "output:" + variantId, correctnessDigest: correctness, sideEffectState: "none" as const,
    receiptId: "receipt:" + variantId, generation: 1, createdAt: at,
  };
}

test("Reflect → Ruminate → Meditate → knowledge produces a durable improvement candidate and an auditable skill evaluation", async () => {
  const store = new SqliteStore(":memory:", ":memory:");
  const repo = professorDevelopmentRepository(store.db);
  try {
    const subjectId = "operator-loop-1";
    const reflect = await learning(repo, human, {
      id: "learning:reflect:1", projectId: "project-self", kind: "reflect", subjectType: "operator", subjectId,
      requestId: "reflect-1", status: "completed", content: { failures: ["latency"], evidence: ["receipt:1"] }, sourceRefs: ["receipt:1"],
    });
    const ruminate = await learning(repo, professor, {
      id: "learning:ruminate:1", projectId: "project-self", kind: "ruminate", subjectType: "operator", subjectId,
      requestId: "ruminate-1", status: "completed", parentId: reflect.record.id,
      content: { hypothesis: "batch work", sourceDigest: reflect.record.digest }, sourceRefs: [reflect.record.id],
    });
    const meditate = await learning(repo, professor, {
      id: "learning:meditate:1", projectId: "project-self", kind: "meditate", subjectType: "operator", subjectId,
      requestId: "meditate-1", status: "completed", parentId: ruminate.record.id,
      content: { experiment: "old versus new skill", expected: "lower latency" }, sourceRefs: [ruminate.record.id],
    });
    const knowledge = await learning(repo, professor, {
      id: "learning:knowledge:1", projectId: "project-self", kind: "knowledge", subjectType: "operator", subjectId,
      requestId: "knowledge-1", status: "candidate", parentId: meditate.record.id,
      content: { candidate: "skill:batch:v2", sourceDigest: meditate.record.digest }, sourceRefs: [meditate.record.id],
    });
    expect([reflect.record.kind, ruminate.record.kind, meditate.record.kind, knowledge.record.kind]).toEqual(["reflect", "ruminate", "meditate", "knowledge"]);
    expect(knowledge.record.parentId).toBe(meditate.record.id);
    expect(knowledge.record.digest).toMatch(/^sha256:/);

    const skill = createProfessorSkill({
      id: "skill:batch", name: "Batch execution", scope: "personal", ownerProfessorId: "professor.perf",
      sourceKind: "professor", status: "trial", createdBy: "professor.perf", createdAt: at, version: "new", content: "batch execution v2",
    });
    await repo.saveProfessorSkill({ id: skill.id, status: skill.status, revision: 1, payload: skill, createdAt: at, updatedAt: at });
    let evaluation = createSkillEvaluation({
      id: "skill-evaluation:batch", projectId: "project-self", skillId: skill.id, oldVersionId: "1.0.0", newVersionId: skill.versions[0]!.id,
      requestId: "skill-eval-1", workloadDigest: digest("workload"), inputDigest: digest("input"),
      environmentDigest: digest("environment"), isolationDigest: digest("isolated"), createdAt: at,
    });
    evaluation = transitionSkillEvaluation(evaluation, "trial");
    evaluation = recordSkillEvaluationRun(evaluation, run(evaluation, "old", 12));
    evaluation = recordSkillEvaluationRun(evaluation, run(evaluation, "new", 7));
    evaluation = recordSkillEvaluationRun(evaluation, run(evaluation, "no-skill", 15));
    const comparison = compareSkillEvaluation(evaluation, { correctnessEqual: true });
    expect(comparison.status).toBe("confirmed_improvement");
    evaluation = transitionSkillEvaluation(evaluation, "benchmark", { comparison });
    expect(evaluation.comparison?.comparisonDigest).toMatch(/^sha256:/);
    evaluation = transitionSkillEvaluation(evaluation, "review");
    await saveSkillEvaluation(repo, evaluation);
    const reviewed = await submitSkillEvaluationReview(repo, evaluation, human, {
      requestId: "skill-review-1", decision: "accepted", reason: "Measured improvement with equal correctness",
    });
    expect(reviewed.evaluation.status).toBe("accepted");
    const active = await activateSkillEvaluation(repo, reviewed.evaluation, {
      review: reviewed.review, humanApproved: true, requestId: "skill-activate-1",
    });
    expect(active.status).toBe("active");
    expect((await repo.get("professor_skills", skill.id))?.payload.status).toBe("active");
  } finally {
    store.close();
  }
});

test("adversarial review and Human Lock stop automatic skill activation until a human Principal approves", async () => {
  const store = new SqliteStore(":memory:", ":memory:");
  const repo = professorDevelopmentRepository(store.db);
  try {
    const skill = createProfessorSkill({
      id: "skill:locked", name: "Locked skill", scope: "personal", ownerProfessorId: "professor.perf",
      sourceKind: "professor", status: "trial", createdBy: "professor.perf", createdAt: at, version: "new", content: "candidate",
    });
    await repo.saveProfessorSkill({ id: skill.id, status: skill.status, revision: 1, payload: skill, createdAt: at, updatedAt: at });
    const lockPath = "/api/v1/human-locks";
    const locked = await handleHumanLockHttp(request("POST", lockPath, {
      projectId: "project-lock", selectorType: "subject", subjectType: "skill", subjectId: skill.id,
      selector: { subjectType: "skill", subjectId: skill.id }, reason: "Require final human review", requestId: "lock-skill",
    }), lockPath, human, repo, response, "/api/v1");
    expect(locked?.status).toBe(201);

    let evaluation = createSkillEvaluation({
      id: "skill-evaluation:locked", projectId: "project-lock", skillId: skill.id, oldVersionId: "1.0.0", newVersionId: skill.versions[0]!.id,
      requestId: "locked-eval", workloadDigest: digest("work"), inputDigest: digest("in"),
      environmentDigest: digest("env"), isolationDigest: digest("iso"), createdAt: at,
    });
    evaluation = transitionSkillEvaluation(evaluation, "trial");
    for (const [variant, latency] of [["old", 12], ["new", 7], ["no-skill", 15]] as const)
      evaluation = recordSkillEvaluationRun(evaluation, run(evaluation, variant, latency));
    evaluation = transitionSkillEvaluation(evaluation, "benchmark", { comparison: compareSkillEvaluation(evaluation, { correctnessEqual: true }) });
    evaluation = transitionSkillEvaluation(evaluation, "review");
    const reviewed = await submitSkillEvaluationReview(repo, evaluation, professor, {
      requestId: "locked-review", decision: "accepted", advisory: true, reason: "Advisory only",
    });
    expect(reviewed.review.advisory).toBe(true);
    expect(reviewed.evaluation.status).toBe("review");
    await expect(activateSkillEvaluation(repo, reviewed.evaluation, { review: reviewed.review, requestId: "locked-activate" }))
      .rejects.toThrow("SKILL_EVALUATION_REVIEW_REQUIRED");

    const otherProject = await learning(repo, human, {
      projectId: "project-other", kind: "knowledge", subjectType: "skill", subjectId: skill.id,
      requestId: "other-knowledge", content: { secret: "isolated" },
    });
    expect(otherProject.record.projectId).toBe("project-other");
    const crossProjectReference = await learning(repo, human, {
      projectId: "project-lock", kind: "knowledge", subjectType: "skill", subjectId: skill.id,
      requestId: "cross-project-reference", content: { proposal: "must stay isolated" },
      sourceRefs: [otherProject.record.id], parentId: otherProject.record.id,
    });
    expect(crossProjectReference.code).toBe("LEARNING_SCOPE_CONFLICT");
    const scoped = { role: "user", principalId: "human:scoped", principalKind: "human", scoped: true, projects: new Set(["project-lock"]) };
    const deniedPath = "/api/v1/learning/records?projectId=project-other";
    const denied = await handleLearningHttp(request("GET", deniedPath), "/api/v1/learning/records", scoped, repo, response, "/api/v1");
    expect(denied?.status).toBe(403);
  } finally {
    store.close();
  }
});

test("skill scheduling metadata is deterministic and Operator normal work stays script-first without an LLM turn", () => {
  const metadata = normalizeSkillSchedulingMetadata({
    skillId: "skill:batch", skillVersion: "2.0.0", skillDigest: "sha256:skill",
    eventTypes: ["work_item.todo", "work_item.todo", "work_item.created"], priority: 10, cooldownSeconds: 60, maxConcurrent: 1,
  });
  expect(metadata.eventTypes).toEqual(["work_item.created", "work_item.todo"]);
  expect(skillSchedulingMetadataDigest(metadata)).toMatch(/^sha256:/);
  expect(compareSkillSchedulingMetadata(metadata, { ...metadata, priority: 9 })).toBeLessThan(0);

  const contract = {
    outputs: [{ required: true }],
    automation: { preferredMode: "hybrid", deterministicInput: true, replacementMode: "script", replaceable: true },
  } as FrozenProduction;
  expect(operatorExecution(contract)).toEqual({ nextAction: "prepare_script", deliveryBy: "script" });
  expect(operatorExecution(contract, { status: "needs_agent", reason: "rate_limit" }).nextAction).toBe("diagnose");
});
