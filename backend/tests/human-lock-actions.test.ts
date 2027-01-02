import { describe, expect, test } from "bun:test";
import { AsyncBusinessStore } from "../src/async-db";
import { SqliteStore } from "../src/db";
import { createDevelopmentWorkItem } from "../src/development-work-items";
import { handleDelegationHttp } from "../src/delegation-http";
import { resolveStoredHumanLock } from "../src/human-lock-context";
import { handleHumanLockHttp } from "../src/human-lock-http";
import { FakeClock } from "../src/legacy/foundation";
import { captureProfessorDevelopmentArchive, captureProfessorDevelopmentArchiveSync, restoreProfessorDevelopmentArchive,
  restoreProfessorDevelopmentArchiveSync } from "../src/professor-development-archive";
import { handleProfessorDevelopmentHttp } from "../src/professor-development-http";
import { AsyncProviderStateDatabase, type StateDatabase, type AsyncStateDatabase } from "../src/state-database";
import { BunSqliteStateProvider } from "../src/storage-bun-sql";
import { handleUnifiedReviewHttp } from "../src/unified-review-http";

const projectId = "video";
const subject = { projectId, subjectId: "encoder", subjectRevision: 1, subjectType: "task" };
const scope = { scoped: true, projects: new Set([projectId]) };
const human = { ...scope, role: "user", principalKind: "human", principalId: "user:alice" };
const professor = (professorId: string) => ({ ...scope, role: "professor", principalId: "session:" + professorId, principalKind: "agent", professorId });
const qa = professor("professor.qa_verification");
const developer = professor("professor.backend_developer");
const architect = professor("professor.chief_architect");
const respond = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
type Principal = Parameters<typeof handleHumanLockHttp>[2];

for (const prefix of ["/api/v1", "/api/async"] as const) describe("Human Lock actions " + prefix, () => {
  async function setup(restored?: unknown) {
    const store = prefix === "/api/v1" ? new SqliteStore(":memory:", ":memory:") :
      await AsyncBusinessStore.open(AsyncProviderStateDatabase.from(new BunSqliteStateProvider({ dsn: "sqlite://:memory:" })));
    const repository = store.professorDevelopment;
    const clock = new FakeClock();
    const db = repository.stateDatabase();
    if (restored) {
      if (prefix === "/api/v1") restoreProfessorDevelopmentArchiveSync(db as StateDatabase, restored, new Map());
      else await restoreProfessorDevelopmentArchive(db as AsyncStateDatabase, restored, new Map(), clock.now().toISOString());
    }
    const item = createDevelopmentWorkItem({ id: subject.subjectId, type: "task", title: "Encode", projectId,
      createdBy: human.principalId, at: clock.now().toISOString() });
    if (!restored) await repository.saveWorkItem({ id: item.id, payload: { ...item, assigneeProfessorId: developer.professorId },
      revision: item.revision, status: item.status, createdAt: item.createdAt, updatedAt: item.updatedAt });
    const call = async (path: string, principal: Principal, body?: unknown, expected = 200, method = body ? "POST" : "GET") => {
      const request = new Request("http://localhost" + prefix + path, { method, body: body ? JSON.stringify(body) : undefined });
      const args = [request, new URL(request.url).pathname, principal, repository, respond, prefix] as const;
      const response = path.startsWith("/human-lock") ? await handleHumanLockHttp(...args, { clock }) :
        path.startsWith("/delegations/") ? await handleDelegationHttp(request, args[1].slice(prefix.length), principal, repository, respond) :
        path.startsWith("/review/") ? await handleUnifiedReviewHttp(...args, { clock }) :
        await handleProfessorDevelopmentHttp(...args, undefined, { clock });
      const data = await response!.json() as any;
      expect({ path, status: response!.status, ...(response!.status === expected ? {} : { data }) }).toEqual({ path, status: expected });
      return data;
    };
    const rule = { projectId, selectorType: "project_item_type", selector: { projectId, itemType: "task" }, reason: "Manual release", requestId: "rule" };
    const { lock } = await call("/human-locks", human, rule, restored ? 200 : 201);
    const path = "/human-locks/" + lock.lockId;
    const decision = (decision: string, requestId: string, extra = {}) => call(path + "/decide", human, {
      ...subject, decision, requestId, expectedRevision: 1, reason: "Review GPU compatibility", ...extra,
    }, 201);
    return { repository, call, clock, lock, rule, path, decision, close: () => store.close() };
  }

  test("only a current scoped QA lease can attach an advisory receipt and only the person can approve", async () => {
    const { repository, call, clock, path, decision, close } = await setup();
    try {
      const { actionRequest, cycle, receipt } = await decision("qa_review_requested", "qa");
      const { actionRequestId } = actionRequest;
      const base = "/human-lock-actions/" + actionRequestId;
      const claim = { requestId: "claim", expectedRevision: 1 };
      await call(base + "/claim", developer, { ...claim, professorId: qa.professorId }, 403);
      await call(base + "/claim", { ...qa, projects: new Set(["another"]) }, claim, 403);
      await call(base + "/claim", qa, { ...claim, projectId: "another" }, 403);
      await call(base + "/claim", qa, { ...claim, expectedRevision: 9 }, 409);
      const first = await call(base + "/claim", qa, claim);
      const retry = await call(base + "/claim", qa, claim);
      expect(retry).toMatchObject({ leaseToken: first.leaseToken, receiptId: first.receiptId, generation: 1, idempotent: true });
      expect(first.history.cycles[0].reviewCycleId).toBe(cycle.reviewCycleId);
      const list = await call("/human-lock-actions?projectId=video", qa);
      expect(list.actions).toHaveLength(1);
      expect(JSON.stringify([list, first.actionRequest, first.receipt])).not.toContain(first.leaseToken);
      expect((await call("/human-lock-actions?projectId=video", developer)).actions).toHaveLength(0);
      await call(base + "/claim", qa, { requestId: "again", expectedRevision: 2 }, 409);
      clock.advance(3600);
      await call(base + "/claim", qa, claim, 409);
      const second = await call(base + "/claim", qa, { requestId: "again", expectedRevision: 2 });
      expect(second.generation).toBe(2);
      expect(second.leaseToken).not.toBe(first.leaseToken);
      const fence = { actionRequestId, generation: 2, leaseToken: second.leaseToken };
      const note = await call("/review/comments", qa, { ...subject, reviewCycleId: cycle.reviewCycleId, body: "Works on 8 GB" }, 201);
      const submit = { ...fence, requestId: "opinion", decision: "accepted", recommendationCommentIds: [note.comment.commentId] };
      const reviewed = await call("/review/cycles/" + cycle.reviewCycleId + "/submit", qa, submit, 201);
      expect(reviewed.review.advisory).toBe(true);
      const proof = { ...fence, requestId: "complete", reviewReceiptId: reviewed.receiptId };
      await call(base + "/complete", qa, { ...proof, generation: 1 }, 409);
      await call(base + "/complete", qa, { ...proof, leaseToken: first.leaseToken }, 409);
      await call(base + "/complete", qa, { ...proof, reviewReceiptId: note.receiptId }, 409);
      const done = await call(base + "/complete", qa, proof);
      expect(done.actionRequest.status).toBe("completed");
      expect(done.receipt.humanDecisionReceiptId).toBe(receipt.receiptId);
      expect(done.receipt.evidenceRefs).toContain(note.comment.commentId);
      expect((await call(base + "/complete", qa, proof)).receiptId).toBe(done.receiptId);
      const delegationId = actionRequest.delegationId;
      const replyId = done.receipt.delegationReplyId;
      const replayed = await call("/delegations/reply?" + new URLSearchParams({ projectId, delegationId, replyId }), developer);
      expect(replayed).toMatchObject({ body: note.comment.body, delegation: { senderPrincipalId: human.principalId,
        recipientPrincipalId: qa.professorId, status: "completed" }, reply: { delegationId, replyId } });
      expect(await repository.list("delegation_replies", "delegation_id=?", [delegationId])).toHaveLength(1);
      await call(base + "/complete", qa, { ...proof, reviewReceiptId: "forged" }, 409);
      expect(JSON.stringify(await repository.list("review_receipts"))).not.toContain(fence.leaseToken);
      expect((await repository.get("review_cycles", cycle.reviewCycleId))?.payload.status).toBe("human_approval_pending");
      expect((await resolveStoredHumanLock(repository, subject)).approved).toBe(false);
      await call(path + "/decide", { ...qa, principalKind: "human" }, { ...subject, decision: "human_approved", reason: "forged" }, 403);
      const accepted = await decision("human_approved", "approve");
      expect((await resolveStoredHumanLock(repository, subject)).approvalReceiptId).toBe(accepted.receipt.receiptId);
      expect(await repository.get("professor_audit_events", "audit:" + done.receiptId)).toBeDefined();
    } finally { await close(); }
  });

  test("human rejection returns a structured recommendation to the original publisher and advances one revision", async () => {
    const { repository, call, clock, decision, path, close } = await setup();
    try {
      const { actionRequest: action, cycle, receipt } = await decision("human_rejected", "reject");
      expect(action.targetId).toBe(developer.professorId);
      const base = "/human-lock-actions/" + action.actionRequestId;
      const claim = await call(base + "/claim", developer, { expectedRevision: 1, requestId: "publisher" });
      expect(claim.history.comments[0]).toMatchObject({ authorPrincipalId: human.principalId, commentId: receipt.recommendationCommentIds[0] });
      const fence = { actionRequestId: action.actionRequestId, generation: claim.generation, leaseToken: claim.leaseToken };
      const revised = await call("/review/rework/" + action.reworkTaskId + "/resubmit", developer, {
        ...fence, requestId: "revision", subjectRevision: 2, patch: { description: "Peak GPU usage capped" },
      }, 201);
      expect(revised.cycle).toMatchObject({ previousCycleId: cycle.reviewCycleId, subjectRevision: 2, status: "submitted" });
      clock.advance(3600);
      await call(base + "/complete", developer, { ...fence, requestId: "complete", reviewReceiptId: revised.receiptId }, 409);
      const recovery = { requestId: "recover", expectedRevision: 2, reviewReceiptId: revised.receiptId };
      const renewed = await call(base + "/claim", developer, recovery);
      expect((await call(base + "/claim", developer, recovery)).leaseToken).toBe(renewed.leaseToken);
      const done = await call(base + "/complete", developer, { ...fence, generation: renewed.generation, leaseToken: renewed.leaseToken,
        requestId: "complete", reviewReceiptId: revised.receiptId });
      expect(done.receipt.targetCycleId).toBe(revised.cycle.reviewCycleId);
      expect((await repository.get("review_cycles", cycle.reviewCycleId))?.payload.status).toBe("revised");
      await call(path + "/decide", human, { ...subject, decision: "human_approved", reason: "stale" }, 409);
      const latest = { ...subject, subjectRevision: 2 };
      expect(await resolveStoredHumanLock(repository, latest)).toMatchObject({ locked: true, approved: false });
      await decision("human_approved", "approve", latest);
      expect((await resolveStoredHumanLock(repository, latest)).approved).toBe(true);
    } finally { await close(); }
  });

  for (const modify of [false, true]) test("group membership and meeting proof are required for " + (modify ? "expert revision" : "expert advice"), async () => {
    const { repository, call, decision, close } = await setup();
    try {
      const { actionRequest: action, cycle } = await decision(modify ? "expert_modify_requested" : "expert_review_requested", "expert");
      const base = "/human-lock-actions/" + action.actionRequestId;
      const claim = { requestId: "claim", expectedRevision: 1 };
      await call(base + "/claim", professor("professor.research"), claim, 403);
      const owner = await call(base + "/claim", architect, claim);
      const fence = { actionRequestId: action.actionRequestId, generation: owner.generation, leaseToken: owner.leaseToken };
      const meeting = "/expert-meetings/gpu";
      await call("/expert-meetings", architect, { id: "gpu", projectId, workItemId: subject.subjectId, topic: "GPU limits" }, 201);
      await call(meeting + "/forks", developer, {}, 201);
      for (const step of ["start", "deliberate", "request-decision"]) await call(meeting + "/" + step, architect, step === "request-decision" ? fence : {});
      const vote = await call(meeting + "/approve", architect, { ...fence, rationale: "Choose 8 GB", expectedWorkItemRevision: 1 });
      expect(vote.advisory).toBe(true);
      const meetingDelegation = (await repository.get("delegations", vote.receipt.payload.delegationId))?.payload;
      expect(meetingDelegation).toMatchObject({ parentDelegationId: action.delegationId, status: "completed" });
      const meetingDecisionReceiptId = vote.receipt.id;
      let reviewReceiptId = vote.review.reviewReceiptId;
      if (modify) {
        const revised = await call("/review/expert-meetings/gpu/revise", architect, {
          ...fence, previousCycleId: cycle.reviewCycleId, requestId: "patch", targetRevision: 2,
          patch: { description: "8 GB GPU" }, commentBody: "Document memory ceiling",
        }, 201);
        expect(revised.cycle.previousCycleId).toBe(cycle.reviewCycleId);
        reviewReceiptId = revised.receiptId;
      }
      const result = { ...fence, requestId: "complete", reviewReceiptId, meetingDecisionReceiptId };
      await call(base + "/complete", architect, { ...result, meetingDecisionReceiptId: "forged" }, 409);
      const done = await call(base + "/complete", architect, result);
      expect(done.receipt.evidenceRefs).toContain(meetingDecisionReceiptId);
      const current = await repository.get("development_work_items", subject.subjectId);
      expect(current).toMatchObject({ status: "suspend", revision: modify ? 2 : 1 });
      expect((await resolveStoredHumanLock(repository, { ...subject, subjectRevision: current!.revision! })).approved).toBe(false);
    } finally { await close(); }
  });

  test("rule mutation, lease revocation and scoped command replay cannot restore stale authority", async () => {
    const { repository, call, decision, path, rule, close } = await setup();
    try {
      await call("/human-locks", human, { ...rule, reason: "tampered" }, 409);
      await call("/human-locks", { ...human, projects: new Set() }, rule, 403);
      await call("/human-locks", human, { selectorType: "platform", selector: { platform: "mao" }, reason: "unscoped" }, 403);
      await call("/human-locks", { role: "user", principalId: human.principalId }, rule, 403);
      const locked = await decision("qa_review_requested", "qa");
      const base = "/human-lock-actions/" + locked.actionRequest.actionRequestId;
      const claim = { requestId: "claim", expectedRevision: 1 };
      const first = await call(base + "/claim", qa, claim);
      const agent = (await repository.get("professor_agents", qa.professorId))!;
      await repository.saveProfessorAgent({ ...agent, status: "paused", payload: { ...agent.payload, status: "paused" } });
      await call(base + "/claim", qa, claim, 403);
      await repository.saveProfessorAgent(agent);
      await call(path, human, { requestId: "update", reason: "Recheck", expectedRevision: 1 }, 200, "PATCH");
      expect((await repository.get("delegations", locked.actionRequest.delegationId))?.status).toBe("cancelled");
      await call(base + "/claim", qa, claim, 409);
      await call(base + "/complete", qa, { requestId: "complete", generation: 1, leaseToken: first.leaseToken }, 409);
      await call(path + "/unlock", human, { reason: "", expectedRevision: 2 }, 400);
      await call(path + "/unlock", human, { reason: "Removed", expectedRevision: 2 }, 200);
      expect((await resolveStoredHumanLock(repository, subject)).locked).toBe(false);
    } finally { await close(); }
  });

  test("an audit write failure rolls back the decision, request, delegation, comment and rework together", async () => {
    const { repository, call, path, decision, close } = await setup();
    try {
      const db = repository.stateDatabase();
      await db.exec("CREATE TRIGGER fail_human_decision BEFORE INSERT ON professor_audit_events WHEN NEW.action = 'human_lock.human_rejected' BEGIN SELECT RAISE(ABORT, 'decision unavailable'); END");
      await call(path + "/decide", human, { ...subject, decision: "human_rejected", reason: "Fix", requestId: "retry" }, 400);
      for (const table of ["human_lock_receipts", "human_lock_action_requests", "delegations", "delegation_bodies", "delegation_receipts",
        "review_rework_tasks", "review_comments", "review_comment_revisions", "review_cycles"]) expect(await repository.list(table)).toHaveLength(0);
      await db.exec("DROP TRIGGER fail_human_decision");
      const recovered = await decision("human_rejected", "retry");
      expect((await repository.get("delegations", recovered.actionRequest.delegationId))?.status).toBe("in_progress");
    } finally { await close(); }
  });

  test("a restored active lease rejects both the original token and its redacted archive marker before reclaim", async () => {
    const source = await setup();
    try {
      const { actionRequest } = await source.decision("qa_review_requested", "qa");
      const base = "/human-lock-actions/" + actionRequest.actionRequestId;
      const claim = { requestId: "claim", expectedRevision: 1 };
      const original = await source.call(base + "/claim", qa, claim);
      const db = source.repository.stateDatabase();
      const at = source.clock.now().toISOString();
      const archive = prefix === "/api/v1" ? captureProfessorDevelopmentArchiveSync(db as StateDatabase, [projectId], at)
        : await captureProfessorDevelopmentArchive(db as AsyncStateDatabase, [projectId], at);
      expect(JSON.stringify(archive)).not.toContain(original.leaseToken);
      const target = await setup(archive);
      try {
        await target.call(base + "/claim", qa, claim, 409);
        for (const leaseToken of [original.leaseToken, "[REDACTED_CREDENTIAL]"]) {
          const error = await target.call(base + "/complete", qa, { generation: 1, requestId: "test", leaseToken }, 409);
          expect(error.code).toBe("HUMAN_LOCK_ACTION_LEASE_INVALID");
        }
        const recovered = await target.call(base + "/claim", qa, { expectedRevision: 2, requestId: "reclaim" });
        expect(recovered.generation).toBe(2);
        expect(recovered.leaseToken).not.toBe(original.leaseToken);
        expect(await target.repository.list("delegation_replies")).toHaveLength(0);
      } finally { await target.close(); }
    } finally { await source.close(); }
  });

  test("three advisory failures require real human approval before accepting and closing the blocker", async () => {
    const { repository, call, decision, close } = await setup();
    try {
      const { cycle } = await decision("expert_review_requested", "panel");
      const reviewCycleId = cycle.reviewCycleId;
      for (const reviewer of [architect, qa, professor("professor.product_documentation")]) {
        const { comment } = await call("/review/comments", reviewer, { ...subject, reviewCycleId, body: "Missing constraints" }, 201);
        const result = await call("/review/cycles/" + reviewCycleId + "/submit", reviewer, {
          decision: "changes_requested", recommendationCommentIds: [comment.commentId], requestId: "rejected-" + reviewer.professorId,
        }, 201);
        expect(result.review.advisory).toBe(true);
      }
      const blockers = await repository.list("human_review_blockers");
      expect(blockers).toHaveLength(1);
      expect(blockers[0].payload.state).toBe("pending");
      await call("/review/cycles/" + reviewCycleId + "/submit", developer, { decision: "accepted" }, 409);
      const approved = await decision("human_approved", "human-final", { reviewCycleId });
      expect((await repository.get("human_review_blockers", blockers[0].id))?.payload).toMatchObject({
        userPrincipalId: human.principalId, humanDecisionReceiptId: approved.receipt.receiptId, state: "resolved",
      });
      const accepted = await call("/review/cycles/" + reviewCycleId + "/submit", qa, { decision: "accepted", requestId: "accepted" }, 201);
      expect(accepted.review.decision).toBe("accepted");
      expect(accepted.review.advisory).not.toBe(true);
      expect((await repository.list("review_records")).length).toBe(4);
    } finally { await close(); }
  });
});
