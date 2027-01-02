import { resolveStoredHumanLock, withReviewTransaction } from "./human-lock-context";
import { cancelDelegation, recordActionResult } from "./delegation-service";
import { canonicalBytes, digestBytes, randomUuid, SystemClock, type Clock } from "./legacy/foundation";
import { professorCan, type ProfessorGrant } from "./professor-domain";
import type { ProfessorDevelopmentRepository as Repository } from "./professor-development-store";
import type { ReviewCycle } from "./unified-review";

type Payload = Record<string, unknown>;
type Principal = {
  role?: string; professorId?: string; principalId?: string; principalKind?: string;
  projects?: ReadonlySet<string>; scoped?: boolean;
};
type Subject = { projectId: string; subjectType?: string; subjectId: string; subjectRevision: number; reviewCycleId?: string };
type HumanAction = Payload & Required<Subject> & {
  actionRequestId: string; lockId: string; action: string; targetKind: string; targetId: string;
  requestedByPrincipalId: string; receiptId: string; snapshotDigest: string; status: string;
  generation: number; revision: number; createdAt: string; reworkTaskId?: string;
  leaseUntil?: string; leaseToken?: string; claimedByPrincipalId?: string;
};
const leasePrefix = "human-action-lease:";
const liveLease = (action: HumanAction, at: string) => typeof action.leaseToken === "string" &&
  action.leaseToken.startsWith(leasePrefix) && Date.parse(String(action.leaseUntil)) > Date.parse(at);
const digest = (data: unknown) => digestBytes(canonicalBytes(data));
const scoped = (p: Principal, project: string) => !p.scoped || p.role === "admin" || p.projects?.has("*") || p.projects?.has(project);
export const projectHumanAction = ({ leaseToken, ...visible }: Payload) => visible;
const matches = (row: Payload, action: HumanAction) => row.projectId === action.projectId &&
  row.subjectId === action.subjectId && row.subjectType === action.subjectType;
const subjectRows = (repo: Repository, table: string, a: HumanAction) =>
  repo.list(table, "project_id=? AND subject_type=? AND subject_id=?", [a.projectId, a.subjectType, a.subjectId]);

export async function cancelHumanAction(repo: Repository, payload: Payload, receiptId: string, reason: string, at: string) {
  const action = payload as HumanAction;
  if (action.status !== "pending" && action.status !== "claimed") return;
  const { digest: oldDigest, leaseToken, ...prior } = action;
  const next = { ...prior, status: "cancelled", cancellationReceiptId: receiptId,
    revision: Number(action.revision ?? 1) + 1, updatedAt: at };
  if (typeof action.delegationId === "string") await cancelDelegation(repo, action.delegationId, action.projectId, at, reason);
  if (action.reworkTaskId) {
    const task = await repo.get("review_rework_tasks", action.reworkTaskId);
    if (task && task.payload.actionRequestId === action.actionRequestId && ["assigned", "blocked", "in_progress"].includes(String(task.status))) {
      const updated = { ...task.payload, status: "cancelled", cancellationReceiptId: receiptId,
        revision: Number(task.revision ?? 1) + 1, updatedAt: at };
      await repo.saveReviewReworkTask({ ...task, status: updated.status, updatedAt: at, revision: updated.revision, payload: updated });
    }
  }
  await repo.saveHumanLockActionRequest({ id: action.actionRequestId, payload: { ...next, digest: digest(next) },
    status: next.status, createdAt: action.createdAt, updatedAt: at });
}

// Recheck the live agent, group membership and grant on every write, including
// review/meeting commands which use an existing claim.
async function eligible(repo: Repository, action: HumanAction, professorId: string, at: string) {
  const { targetId, targetKind, projectId } = action;
  if (targetKind === "expert_group") {
    const group = await repo.get("professor_groups", targetId);
    if (group?.status !== "active" || group.payload.status !== "active" || group.payload.enabled === false ||
        (group.payload.scope === "project" && group.payload.projectId !== projectId) ||
        !Array.isArray(group.payload.professorIds) || !group.payload.professorIds.includes(professorId)) return false;
  } else if (!["professor", "publisher"].includes(targetKind) || targetId !== professorId) return false;
  const agent = await repo.get("professor_agents", professorId);
  if (agent?.status !== "active" || agent.payload.status !== "active" ||
      (agent.payload.scope === "project" && agent.payload.projectId !== projectId)) return false;
  const grants = await repo.list("professor_grants", "professor_id=?", [professorId]);
  const grant = grants.sort((a, b) => Number(b.revision) - Number(a.revision))[0]?.payload;
  if (!grant || grant.professorId !== professorId || grant.enabled === false || grant.revokedAt ||
      (grant.expiresAt !== undefined && !(Date.parse(String(grant.expiresAt)) > Date.parse(at)))) return false;
  const capability = targetKind === "expert_group" ? "professor.meeting" :
    targetKind === "publisher" ? "development.execute" : "test.execute";
  return professorCan(grant as ProfessorGrant, capability, { projectId });
}

async function currentCycle(repo: Repository, action: HumanAction, at: string, id = action.reviewCycleId, revision = action.subjectRevision) {
  const cycle = (await repo.get("review_cycles", id))?.payload as ReviewCycle | undefined;
  if (!cycle || !matches(cycle, action) || cycle.subjectRevision !== revision ||
      ["accepted", "human_approved", "revised"].includes(cycle.status) ||
      (cycle.status === "human_rejected" && action.action !== "rework_requested") ||
      (await subjectRows(repo, "review_cycles", action)).some(row => row.id !== id && Number(row.payload.subjectRevision) >= revision))
    throw new Error("HUMAN_LOCK_ACTION_STALE");
  const item = await repo.get("development_work_items", action.subjectId);
  if (item && (item.payload.projectId !== action.projectId || item.payload.type !== action.subjectType || item.revision !== revision))
    throw new Error("HUMAN_LOCK_ACTION_STALE");
  const lock = await resolveStoredHumanLock(repo, cycle, at);
  if (!lock.locked || lock.approved || lock.snapshotDigest !== action.snapshotDigest ||
      (cycle.humanLockSnapshotDigest && cycle.humanLockSnapshotDigest !== lock.snapshotDigest))
    throw new Error("HUMAN_LOCK_SNAPSHOT_STALE");
  const request = (await repo.get("human_lock_receipts", action.receiptId))?.payload;
  if (!request || !matches(request, action) || request.snapshotDigest !== action.snapshotDigest || request.lockId !== action.lockId ||
      request.subjectRevision !== action.subjectRevision || request.reviewCycleId !== action.reviewCycleId ||
      request.principalKind !== "human" || request.principalId !== action.requestedByPrincipalId ||
      !(request.decision === action.action || request.decision === "human_rejected" && action.action === "rework_requested"))
    throw new Error("HUMAN_LOCK_ACTION_RECEIPT_INVALID");
  return cycle;
}

function verifyLease(action: HumanAction, input: Payload, professorId: string, at: string) {
  if (action.status !== "claimed" || action.claimedByPrincipalId !== professorId || !liveLease(action, at) ||
      action.leaseToken !== input.leaseToken || action.generation !== input.generation)
    throw new Error("HUMAN_LOCK_ACTION_LEASE_INVALID");
}

export async function assertClaimedHumanAction(repo: Repository, input: Payload, professorId: string,
  subject: Subject, allowedActions: readonly string[], at: string): Promise<HumanAction> {
  const action = (await repo.get("human_lock_action_requests", String(input.actionRequestId ?? "")))?.payload as HumanAction | undefined;
  if (!action || !allowedActions.includes(action.action) || action.projectId !== subject.projectId ||
      action.subjectId !== subject.subjectId || action.subjectRevision !== subject.subjectRevision ||
      (subject.subjectType && subject.subjectType !== action.subjectType) ||
      (subject.reviewCycleId && subject.reviewCycleId !== action.reviewCycleId) ||
      !await eligible(repo, action, professorId, at)) throw new Error("HUMAN_LOCK_ACTION_FORBIDDEN");
  verifyLease(action, input, professorId, at);
  if (action.recoveredReceiptId) throw new Error("HUMAN_LOCK_ACTION_ALREADY_REVIEWED");
  await currentCycle(repo, action, at);
  return action;
}

async function verifyResult(repo: Repository, action: HumanAction, input: Payload, professorId: string, at: string) {
  const invalid = () => new Error("HUMAN_LOCK_ACTION_EVIDENCE_INVALID");
  const reviewReceiptId = String(input.reviewReceiptId ?? "");
  const proof = (await repo.get("review_receipts", reviewReceiptId))?.payload;
  if (!proof || !matches(proof, action)) throw invalid();
  const refs = [reviewReceiptId];
  const proofGeneration = action.recoveredGeneration ?? action.generation;
  if (action.recoveredReceiptId && action.recoveredReceiptId !== reviewReceiptId) throw invalid();
  const expert = action.targetKind === "expert_group";
  const modified = action.action === "expert_modify_requested";
  const revised = modified || action.action === "rework_requested";
  const meetingId = String(input.meetingDecisionReceiptId ?? "");
  if (expert) {
    const meeting = (await repo.get("expert_meeting_decision_receipts", meetingId))?.payload;
    if (!meeting || !matches(meeting, action) || meeting.reviewCycleId !== action.reviewCycleId ||
        meeting.actionRequestId !== action.actionRequestId || meeting.subjectRevision !== action.subjectRevision ||
        meeting.advisory !== true || meeting.claimedByProfessorId !== professorId ||
        (!modified && meeting.actionGeneration !== proofGeneration) ||
        meeting.humanLockSnapshotDigest !== action.snapshotDigest || meeting.meetingId !== proof.meetingId ||
        proof.decisionReceiptId !== meetingId ||
        (modified ? meeting.outcome !== "approve" : meeting.reviewReceiptId !== reviewReceiptId)) throw invalid();
    refs.push(meetingId);
  }
  if (revised) {
    if (proof.actionRequestId !== action.actionRequestId || proof.principalId !== professorId || proof.actionGeneration !== proofGeneration ||
        proof.sourceCycleId !== action.reviewCycleId || proof.sourceRevision !== action.subjectRevision ||
        proof.targetRevision !== action.subjectRevision + 1 || proof.targetCycleId !== proof.reviewCycleId ||
        !proof.artifactDigest || typeof proof.targetCycleId !== "string") throw invalid();
    const cycle = await currentCycle(repo, action, at, proof.targetCycleId, action.subjectRevision + 1);
    if (cycle.previousCycleId !== action.reviewCycleId || cycle.artifactDigest !== proof.artifactDigest) throw invalid();
    refs.push(cycle.reviewCycleId, String(proof.artifactDigest));
    if (modified) {
      const note = (await repo.get("review_comments", String(proof.commentId)))?.payload;
      if (proof.operation !== "review.expert.revise" || proof.changedByProfessor !== professorId ||
          !note || !matches(note, action) || note.reviewCycleId !== cycle.reviewCycleId ||
          note.subjectRevision !== cycle.subjectRevision || note.authorPrincipalId !== professorId || !note.body) throw invalid();
      refs.push(String(note.commentId));
      return { cycle, refs, body: String(note.body) };
    }
    const task = (await repo.get("review_rework_tasks", String(action.reworkTaskId)))?.payload;
    if (proof.operation !== "review.rework.resubmit" || proof.reworkTaskId !== action.reworkTaskId ||
        !task || !matches(task, action) || task.assignedPrincipalId !== professorId || task.targetCycleId !== cycle.reviewCycleId ||
        task.status !== "revised" || task.actionRequestId !== action.actionRequestId) throw invalid();
    refs.push(String(action.reworkTaskId));
    return { cycle, refs, body: JSON.stringify(proof.result) };
  }
  const cycle = await currentCycle(repo, action, at);
  const review = (await repo.get("review_records", String(proof.reviewId ?? "")))?.payload;
  if (!review || !matches(review, action) || review.reviewCycleId !== action.reviewCycleId ||
      review.subjectRevision !== action.subjectRevision || review.advisory !== true ||
      review.humanLockSnapshotDigest !== action.snapshotDigest || review.reviewReceiptId !== reviewReceiptId ||
      review.operationalFailureKind || ["submitted", "in_review"].includes(String(review.decision)) ||
      (!expert && (review.reviewerPrincipalId !== professorId || review.actionRequestId !== action.actionRequestId ||
        review.actionGeneration !== proofGeneration ||
        proof.operation !== "review.submit" || proof.principalId !== professorId)) ||
      !Array.isArray(review.recommendationCommentIds) || !review.recommendationCommentIds.length) throw invalid();
  refs.push(String(review.reviewId));
  const bodies: string[] = [];
  for (const id of review.recommendationCommentIds) {
    const note = (await repo.get("review_comments", id))?.payload;
    if (!note || !matches(note, action) || note.subjectRevision !== action.subjectRevision ||
        note.reviewCycleId !== action.reviewCycleId || note.authorPrincipalId !== review.reviewerPrincipalId ||
        note.status !== "active" || !note.body) throw invalid();
    refs.push(id);
    bodies.push(String(note.body));
  }
  return { cycle, refs, body: bodies.join("\n\n") };
}

async function history(repo: Repository, action: HumanAction) {
  const records = async (table: string) => (await subjectRows(repo, table, action)).map(row => row.payload).reverse();
  return { cycles: await records("review_cycles"), reviews: await records("review_records"),
    comments: await records("review_comments"), revisions: await records("review_comment_revisions") };
}

export async function handleHumanLockActions(request: Request, relative: string, principal: Principal,
  repository: Repository, respond: (body: unknown, status?: number) => Response,
  options: { clock?: Clock; uuid?: () => string } = {}): Promise<Response | undefined> {
  const route = /^\/human-lock-actions(?:\/([^/]+)\/(claim|complete))?$/.exec(relative);
  if (!route) return;
  const fail = (code: string, status = 409) => respond({ code }, status);
  const clock = options.clock ?? new SystemClock();
  try {
    if (!route[1]) {
      if (request.method !== "GET") return fail("METHOD_NOT_ALLOWED", 405);
      const q = new URL(request.url).searchParams;
      const projectId = q.get("projectId");
      if (!projectId || !scoped(principal, projectId)) return fail("FORBIDDEN_SCOPE", 403);
      const entries = await repository.list("human_lock_action_requests", "project_id=?", [projectId]);
      const actions: Payload[] = [];
      for (const { payload } of entries) {
        if (q.has("status") && payload.status !== q.get("status")) continue;
        if (principal.role === "professor" && (!principal.professorId ||
            !await eligible(repository, payload as HumanAction, principal.professorId, clock.now().toISOString()))) continue;
        actions.push(projectHumanAction(payload));
      }
      return respond({ actions });
    }
    if (request.method !== "POST") return fail("METHOD_NOT_ALLOWED", 405);
    const professorId = principal.professorId;
    if (principal.role !== "professor" || !professorId) return fail("HUMAN_LOCK_ACTION_FORBIDDEN", 403);
    const id = decodeURIComponent(route[1]);
    const claim = route[2] === "claim";
    const input = await request.json().catch(() => null) as Payload | null;
    if (!input || typeof input.requestId !== "string" || !input.requestId.trim() || input.requestId.length > 512)
      return fail("REQUEST_ID_REQUIRED", 400);
    const operation = "human_lock.action." + route[2];
    const commandDigest = digest({ input, id, operation, professorId });
    return await withReviewTransaction(repository, async repo => {
      const at = clock.now().toISOString();
      const action = (await repo.get("human_lock_action_requests", id))?.payload as HumanAction | undefined;
      if (!action || !scoped(principal, action.projectId) ||
          (input.projectId !== undefined && action.projectId !== input.projectId) ||
          !await eligible(repo, action, professorId, at)) return fail("HUMAN_LOCK_ACTION_FORBIDDEN", 403);
      const { projectId, subjectType, subjectId, subjectRevision, reviewCycleId } = action;
      const receiptId = "human-lock-action-receipt:" + digest([projectId, professorId, input.requestId]);
      const previous = (await repo.get("review_receipts", receiptId))?.payload;
      if (previous) {
        if (previous.commandDigest !== commandDigest) return fail("HUMAN_LOCK_ACTION_REQUEST_CONFLICT");
        if (claim) {
          verifyLease(action, action, professorId, at);
          if (previous.generation !== action.generation) return fail("HUMAN_LOCK_ACTION_LEASE_INVALID");
          if (action.recoveredReceiptId) await verifyResult(repo, action, input, professorId, at);
          else await currentCycle(repo, action, at);
        }
        return respond({ actionRequest: projectHumanAction(action), receipt: previous, receiptId, idempotent: true,
          ...(claim ? { leaseToken: action.leaseToken, generation: action.generation, leaseUntil: action.leaseUntil, history: await history(repo, action) } : {}) });
      }
      const revision = Number(action.revision ?? 1);
      const generation = Number(action.generation ?? 0) + (claim ? 1 : 0);
      let changes: Payload;
      let result: Payload = {};
      let cycle: ReviewCycle;
      let evidenceRefs: string[] = [];
      if (claim) {
        if (input.expectedRevision !== revision) return fail("HUMAN_LOCK_ACTION_REVISION_CONFLICT");
        if (action.status !== "pending" && !(action.status === "claimed" && !liveLease(action, at)))
          return fail("HUMAN_LOCK_ACTION_NOT_AVAILABLE");
        // A completed review or patch can outlive the lease before its result
        // is linked. Only its author can recover it, with the exact evidence.
        const recovery = input.reviewReceiptId !== undefined;
        if (recovery) {
          if (action.status !== "claimed" || professorId !== action.claimedByPrincipalId) return fail("HUMAN_LOCK_ACTION_FORBIDDEN", 403);
          cycle = (await verifyResult(repo, action, input, professorId, at)).cycle;
        } else {
          if (action.recoveredReceiptId) return fail("HUMAN_LOCK_ACTION_EVIDENCE_REQUIRED");
          if (action.reworkTaskId && (await repo.get("review_rework_tasks", action.reworkTaskId))?.status === "blocked")
            return fail("HUMAN_LOCK_REWORK_REAUTHORIZE_REQUIRED");
          cycle = await currentCycle(repo, action, at);
        }
        const leaseToken = leasePrefix + randomUuid();
        const leaseUntil = new Date(Date.parse(at) + 15 * 60_000).toISOString();
        changes = { claimedByPrincipalId: professorId, leaseToken, leaseUntil, claimReceiptId: receiptId,
          ...(recovery ? { recoveredReceiptId: input.reviewReceiptId, recoveredGeneration: action.recoveredGeneration ?? action.generation } : {}) };
        result = { generation, leaseToken, leaseUntil, history: await history(repo, action) };
      } else {
        verifyLease(action, input, professorId, at);
        const proof = await verifyResult(repo, action, input, professorId, at);
        cycle = proof.cycle;
        evidenceRefs = proof.refs;
        changes = { completionReceiptId: receiptId, reviewReceiptId: input.reviewReceiptId, completedAt: at, evidenceRefs };
        if (action.delegationId) {
          const reply = await recordActionResult(repo, action, proof.body, [...evidenceRefs, receiptId], at);
          changes.delegationReplyId = reply.replyId;
        }
      }
      const { digest: oldDigest, leaseToken: oldToken, ...base } = action;
      const status = claim ? "claimed" : "completed";
      const next = { ...base, ...changes, status, revision: revision + 1, generation, updatedAt: at };
      const updated = { ...next, digest: digest(next) };
      const payload = { receiptId, operation, requestId: input.requestId, commandDigest, projectId, subjectType, subjectId, subjectRevision,
        ...(action.delegationId ? { delegationId: action.delegationId } : {}),
        ...(changes.delegationReplyId ? { delegationReplyId: changes.delegationReplyId } : {}),
        principalId: professorId, principalKind: "professor", actionRequestId: id, lockId: action.lockId,
        humanDecisionReceiptId: action.receiptId, snapshotDigest: action.snapshotDigest, reviewCycleId, targetCycleId: cycle.reviewCycleId,
        reviewerForkDigest: cycle.reviewerForkDigest, criteriaDigest: cycle.criteriaDigest, generation, evidenceRefs,
        previousRevision: revision, nextRevision: revision + 1, status, createdAt: at };
      const receipt = { ...payload, receiptDigest: digest(payload) };
      await repo.saveHumanLockActionRequest({ id, payload: updated, status, createdAt: action.createdAt, updatedAt: at });
      await repo.saveReviewReceipt({ id: receiptId, payload: receipt, status, createdAt: at, updatedAt: at });
      await repo.saveProfessorAuditEvent({ id: "audit:" + receiptId, status: "completed", createdAt: at, updatedAt: at,
        payload: { actorId: professorId, actorKind: "professor", projectId, action: operation, target: id,
          beforeRevision: revision, afterRevision: revision + 1, receiptId, digest: receipt.receiptDigest, createdAt: at } });
      return respond({ actionRequest: projectHumanAction(updated), receipt, receiptId, ...result });
    });
  } catch (e) {
    return fail(e instanceof Error && /^(HUMAN_LOCK_|COMMAND_|FORBIDDEN_)/.test(e.message) ? e.message : "HUMAN_LOCK_ACTION_FAILED");
  }
}
