import type { ProfessorDevelopmentRepository as Repository, PersistedEntity } from "./professor-development-store";
import {
  activateSkillEvaluation,
  beginSkillEvaluation,
  compareSkillEvaluation,
  loadSkillEvaluation,
  recordSkillEvaluationRun,
  saveSkillEvaluation,
  submitSkillEvaluationReview,
  transitionSkillEvaluation,
  type SkillEvaluation,
} from "./skill-evaluation";
import { resolveStoredHumanLock } from "./human-lock-context";

type Principal = {
  role?: string;
  principalId?: string;
  principalKind?: string;
  professorId?: string;
  projects?: ReadonlySet<string>;
  scoped?: boolean;
};
type Respond = (body: unknown, status?: number) => Response;

const writableRoles = new Set(["admin", "foreman", "professor", "user", "human"]);
const isHuman = (principal: Principal) => ["user", "human", "admin"].includes(String(principal.role)) && principal.principalKind === "human";
const actor = (principal: Principal) => ({
  principalId: String(principal.role === "professor" ? principal.professorId ?? principal.principalId ?? "" : principal.principalId ?? ""),
  principalKind: isHuman(principal) ? "human" : String(principal.principalKind ?? principal.role ?? "unknown"),
});
const allowed = (principal: Principal, projectId: string) =>
  Boolean(projectId && (!principal.scoped || principal.role === "admin" || principal.projects?.has("*") || principal.projects?.has(projectId)));
const readBody = async (request: Request) => {
  const body = await request.json().catch(() => ({}));
  return body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : {};
};
const text = (value: unknown, code: string) => {
  if (typeof value !== "string" || !value.trim() || value.length > 4096) throw new Error(code);
  return value.trim();
};
const expectedRevision = (body: Record<string, unknown>, evaluation: SkillEvaluation) => {
  if (body.expectedRevision !== undefined && Number(body.expectedRevision) !== evaluation.revision) throw new Error("SKILL_EVALUATION_REVISION_CONFLICT");
};
const row = (evaluation: SkillEvaluation): PersistedEntity => ({
  id: evaluation.id,
  status: evaluation.status,
  revision: evaluation.revision,
  payload: evaluation,
  createdAt: evaluation.createdAt,
  updatedAt: evaluation.updatedAt,
});
const statusFor = (code: string) => code.includes("FORBIDDEN") || code.includes("PRINCIPAL") ? 403
  : code.includes("NOT_FOUND") ? 404
  : code.includes("CONFLICT") || code.includes("REQUIRED") || code.includes("MISMATCH") || code.includes("LOCK") ? 409 : 400;

/** HTTP adapter for the independent Skill Evaluation lifecycle. Sync and async
 * endpoints share this handler and therefore have identical semantics. */
export async function handleSkillEvaluationHttp(
  request: Request,
  pathname: string,
  principal: Principal,
  repository: Repository,
  respond: Respond,
  prefix: "/api/v1" | "/api/async",
): Promise<Response | undefined> {
  if (pathname !== `${prefix}/skill-evaluations` && !pathname.startsWith(`${prefix}/skill-evaluations/`)) return undefined;
  const relative = pathname.slice(`${prefix}/skill-evaluations`.length).replace(/^\/+/, "");
  const [rawId, action, extra] = relative ? relative.split("/") : [];
  if (extra) return undefined;
  const id = rawId ? decodeURIComponent(rawId) : undefined;
  const method = request.method.toUpperCase();
  const fail = (error: unknown) => {
    const code = error instanceof Error ? error.message : "SKILL_EVALUATION_REQUEST_INVALID";
    return respond({ code }, statusFor(code));
  };
  try {
    if (method === "GET") {
      if (!id) {
        const rows = (await repository.list("performance_records", "kind=?", ["skill_evaluation"]))
          .filter(item => allowed(principal, String(item.payload.projectId ?? item.payload.project_id ?? "")));
        return respond(rows);
      }
      const evaluation = await loadSkillEvaluation(repository, id);
      if (!evaluation) return respond({ code: "SKILL_EVALUATION_NOT_FOUND" }, 404);
      if (!allowed(principal, evaluation.projectId)) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
      return respond(row(evaluation));
    }
    if (!writableRoles.has(String(principal.role))) return respond({ code: "FORBIDDEN_ROLE" }, 403);
    const body = await readBody(request);
    if (!id) {
      if (method !== "POST") return respond({ code: "METHOD_NOT_ALLOWED" }, 405);
      const projectId = text(body.projectId, "SKILL_EVALUATION_PROJECT_REQUIRED");
      if (!allowed(principal, projectId)) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
      const requestId = text(body.requestId, "SKILL_EVALUATION_REQUEST_REQUIRED");
      const prior = (await repository.list("performance_records", "project_id=? AND kind=?", [projectId, "skill_evaluation"]))
        .find(item => String(item.payload.requestId ?? "") === requestId);
      if (prior) {
        const priorEvaluation = prior.payload.payload as SkillEvaluation;
        if (priorEvaluation.skillId !== String(body.skillId ?? "")) return respond({ code: "SKILL_EVALUATION_REQUEST_CONFLICT" }, 409);
        if (!allowed(principal, priorEvaluation.projectId)) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
        return respond(prior, 200);
      }
      const evaluation = await beginSkillEvaluation(repository, {
        id: typeof body.id === "string" ? body.id : undefined,
        projectId,
        skillId: text(body.skillId, "SKILL_EVALUATION_SKILL_REQUIRED"),
        oldVersionId: typeof body.oldVersionId === "string" ? body.oldVersionId : undefined,
        newVersionId: typeof body.newVersionId === "string" ? body.newVersionId : undefined,
        requestId,
        subjectRevision: Number(body.subjectRevision ?? 1),
        workloadDigest: text(body.workloadDigest, "SKILL_EVALUATION_WORKLOAD_DIGEST_REQUIRED"),
        inputDigest: text(body.inputDigest, "SKILL_EVALUATION_INPUT_DIGEST_REQUIRED"),
        environmentDigest: text(body.environmentDigest, "SKILL_EVALUATION_ENVIRONMENT_DIGEST_REQUIRED"),
        isolationDigest: text(body.isolationDigest, "SKILL_EVALUATION_ISOLATION_DIGEST_REQUIRED"),
        variants: Array.isArray(body.variants) ? body.variants as never : undefined,
      });
      return respond(row(evaluation), 201);
    }
    const evaluation = await loadSkillEvaluation(repository, id);
    if (!evaluation) return respond({ code: "SKILL_EVALUATION_NOT_FOUND" }, 404);
    if (!allowed(principal, evaluation.projectId)) return respond({ code: "FORBIDDEN_SCOPE" }, 403);
    expectedRevision(body, evaluation);
    if (method !== "POST") return respond({ code: "METHOD_NOT_ALLOWED" }, 405);

    if (action === "trial") {
      const next = transitionSkillEvaluation(evaluation, "trial");
      await saveSkillEvaluation(repository, next);
      return respond(row(next), 201);
    }

    if (action === "runs") {
      const runInput = {
        runId: text(body.runId, "SKILL_EVALUATION_RUN_ID_REQUIRED"),
        variantId: text(body.variantId, "SKILL_EVALUATION_VARIANT_ID_REQUIRED"),
        inputDigest: text(body.inputDigest, "SKILL_EVALUATION_INPUT_DIGEST_REQUIRED"),
        workloadDigest: text(body.workloadDigest, "SKILL_EVALUATION_WORKLOAD_DIGEST_REQUIRED"),
        environmentDigest: text(body.environmentDigest, "SKILL_EVALUATION_ENVIRONMENT_DIGEST_REQUIRED"),
        metrics: Array.isArray(body.metrics) ? body.metrics as never : [],
        outputDigest: text(body.outputDigest, "SKILL_EVALUATION_OUTPUT_DIGEST_REQUIRED"),
        correctnessDigest: text(body.correctnessDigest, "SKILL_EVALUATION_CORRECTNESS_DIGEST_REQUIRED"),
        sideEffectState: body.sideEffectState === "unknown" ? "unknown" : body.sideEffectState === "blocked" ? "blocked" : "none",
        receiptId: text(body.receiptId, "SKILL_EVALUATION_RECEIPT_REQUIRED"),
        generation: Number(body.generation ?? evaluation.generation),
        createdAt: typeof body.createdAt === "string" ? body.createdAt : repository.now().toISOString(),
        ...(typeof body.sourceRevision === "string" ? { sourceRevision: body.sourceRevision } : {}),
        ...(typeof body.artifactDigest === "string" ? { artifactDigest: body.artifactDigest } : {}),
      } as Parameters<typeof recordSkillEvaluationRun>[1];
      const next = recordSkillEvaluationRun(evaluation, runInput);
      const saved = await saveSkillEvaluation(repository, next);
      return respond(row(saved), evaluation.revision === next.revision ? 200 : 201);
    }
    if (action === "compare") {
      const comparison = compareSkillEvaluation(evaluation, {
        baselineVariantId: typeof body.baselineVariantId === "string" ? body.baselineVariantId : undefined,
        candidateVariantId: typeof body.candidateVariantId === "string" ? body.candidateVariantId : undefined,
        requiredVariantIds: Array.isArray(body.requiredVariantIds) ? body.requiredVariantIds.map(String) : undefined,
        correctnessEqual: typeof body.correctnessEqual === "boolean" ? body.correctnessEqual : undefined,
      });
      const next = transitionSkillEvaluation(evaluation, "benchmark", { comparison });
      await saveSkillEvaluation(repository, next);
      return respond({ evaluation: row(next), comparison }, 201);
    }
    if (action === "review") {
      const reviewPrincipal = actor(principal);
      if (!reviewPrincipal.principalId || reviewPrincipal.principalKind === "unknown") return respond({ code: "PRINCIPAL_REQUIRED" }, 403);
      if (evaluation.reviewReceiptId) {
        const prior = await repository.get("review_receipts", evaluation.reviewReceiptId);
        if (prior) return respond({ evaluation: row(evaluation), receipt: prior });
      }
      const reviewed = await submitSkillEvaluationReview(repository, evaluation, reviewPrincipal, {
        requestId: text(body.requestId, "SKILL_EVALUATION_REQUEST_REQUIRED"),
        criteria: body.criteria,
        decision: body.decision as "accepted" | "changes_requested" | "rejected" | undefined,
        reason: typeof body.reason === "string" ? body.reason : undefined,
        advisory: body.advisory === true,
      });
      await saveSkillEvaluation(repository, reviewed.evaluation);
      const receipt = await repository.get("review_receipts", reviewed.review.reviewReceiptId);
      return respond({ evaluation: row(reviewed.evaluation), cycle: reviewed.cycle, review: reviewed.review, comment: reviewed.comment, receipt }, 201);
    }
    if (action === "activate") {
      const reviewId = text(body.reviewId ?? evaluation.reviewId, "SKILL_EVALUATION_REVIEW_REQUIRED");
      const reviewRow = await repository.get("review_records", reviewId);
      if (!reviewRow) return respond({ code: "SKILL_EVALUATION_REVIEW_NOT_FOUND" }, 404);
      const review = reviewRow.payload as Parameters<typeof activateSkillEvaluation>[2]["review"];
      const lock = await resolveStoredHumanLock(repository, { projectId: evaluation.projectId, subjectType: "skill", subjectId: evaluation.skillId, subjectRevision: evaluation.subjectRevision });
      if (lock.locked && !lock.approved && !isHuman(principal)) return respond({ code: "SKILL_EVALUATION_HUMAN_APPROVAL_REQUIRED" }, 403);
      const activated = await activateSkillEvaluation(repository, evaluation, {
        review,
        humanApproved: lock.locked ? isHuman(principal) : body.humanApproved === true,
        requestId: text(body.requestId, "SKILL_EVALUATION_REQUEST_REQUIRED"),
      });
      return respond(row(activated), 201);
    }
    return respond({ code: "SKILL_EVALUATION_ROUTE_NOT_FOUND" }, 404);
  } catch (error) {
    return fail(error);
  }
}
