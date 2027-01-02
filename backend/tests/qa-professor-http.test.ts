import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/server";
import { createAsyncApp } from "../src/async-server";
import { SqliteStore } from "../src/db";
import { AsyncBusinessStore } from "../src/async-db";
import { AsyncProviderStateDatabase } from "../src/state-database";
import { BunSqliteStateProvider } from "../src/storage-bun-sql";
import { handleProfessorDevelopmentHttp } from "../src/professor-development-http";
import { handleHumanLockHttp } from "../src/human-lock-http";
import { assertQaAcceptanceCurrent, qaDigest } from "../src/qa-professor-evidence";
import { ProfessorRuntime } from "../src/professor-runtime";
import { MaoActionRuntime } from "../src/mao-action-runtime";
import { validateActionDefinition } from "../src/mao-actions";
import { createDelegation, finishDelegation } from "../src/delegation-service";
import { withReviewTransaction } from "../src/human-lock-context";

const projectId = "project-1", taskId = "task-1", repositoryId = "repo-1", headCommit = "a".repeat(40);
const publisher = "professor.backend_developer", reviewer = "professor.chief_architect", qa = "professor.qa_verification";
const agent = (professorId: string) => ({ role: "professor", professorId, principalId: professorId, principalKind: "agent" });
const human = { role: "user", principalKind: "human", principalId: "user-1" };
const respond = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const subject = { projectId, taskId, workItemRevision: "7" };
const task = { id: taskId, status: "review", revision: 7, payload: { id: taskId, projectId, type: "task", revision: 7,
  repositoryIds: [repositoryId], labels: [], title: "Verify compatibility", description: "Support the documented compatibility mode.",
  createdBy: publisher, assigneeProfessorId: publisher } };
const repository = { id: repositoryId, status: "verified", revision: 1, payload: { projectId, provider: "github", currentRevision: headCommit } };
const pr = { ...subject, repositoryId, prId: "pr-1", branch: "main", headCommit, diffDigest: qaDigest("diff") };

for (const prefix of ["/api/v1", "/api/async"] as const) describe(`QA Professor HTTP ${prefix}`, () => {
  test("server authentication binds QA questions and human replies to the current scoped Principal", async () => {
    const root = mkdtempSync(join(tmpdir(), "mao-qa-principals-"));
    const sync = prefix === "/api/v1" ? createApp({ dbPath: ":memory:", legacyPath: ":memory:", dispatchWork: false }) : undefined;
    const asyncApp = !sync ? createAsyncApp({ root, env: { MAO_STORAGE_MODE: "local", FACTORY_ROOT: root, MAO_SQLITE_DSN: "sqlite://:memory:" } }) : undefined;
    const previous = { MAO_AUTH_SCOPES_JSON: process.env.MAO_AUTH_SCOPES_JSON, MAO_CSRF_TOKEN: process.env.MAO_CSRF_TOKEN };
    try {
      const app = sync ?? asyncApp!;
      const repo = (await app.store).professorDevelopment;
      await repo.saveWorkItem(task);
      process.env.MAO_AUTH_SCOPES_JSON = JSON.stringify({
        qa: { role: "professor", professor_id: qa, projects: [projectId] },
        other: { role: "professor", professor_id: qa, projects: ["other"] },
        author: { role: "professor", professor_id: publisher, projects: [projectId] },
        foreman: { role: "foreman", principal_id: human.principalId, projects: [projectId] },
        user: { role: "admin", principal_id: human.principalId, principal_kind: "human", projects: [projectId] },
      });
      process.env.MAO_CSRF_TOKEN = "qa-csrf";
      const call = (actor: string, route: string, body: unknown) => app.fetch(new Request("http://remote.example" + prefix + route, {
        method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json",
          authorization: "Bearer " + actor, "x-mao-csrf": "qa-csrf" },
      }));
      const ask = { ...subject, targetKind: "human_user", targetId: human.principalId, question: "Clarify compatibility?",
        contextDigest: "context", qaProfessorId: qa, askedBy: publisher };
      expect((await call("other", "/qa/questions", ask)).status).toBe(403);
      expect((await call("author", "/qa/questions", ask)).status).toBe(403);
      const asked = await call("qa", "/qa/questions", ask);
      expect(asked.status).toBe(201);
      const question = await asked.json() as any;
      expect(question.payload.askedBy).toBe(qa);
      const route = "/qa/questions/" + question.id + "/answer";
      expect((await call("foreman", route, { answer: "yes", principalKind: "human" })).status).toBe(403);
      expect((await call("user", route, { answer: "yes" })).status).toBe(200);
      expect((await repo.get("qa_questions", question.id))?.payload.answeredBy).toEqual({ principalId: human.principalId, principalKind: "human" });
    } finally {
      for (const [name,value] of Object.entries(previous)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
      sync?.stop();
      await asyncApp?.shutdown();
      rmSync(root, { recursive: true, force: true });
    }
  });

  async function setup() {
    const db = prefix === "/api/async" ? AsyncProviderStateDatabase.from(new BunSqliteStateProvider({ dsn: "sqlite://:memory:" })) : undefined;
    const store = db ? await AsyncBusinessStore.open(db) : new SqliteStore(":memory:", ":memory:");
    const repo = store.professorDevelopment;
    const runtime = new ProfessorRuntime(store.db);
    const action = new MaoActionRuntime(store.db, { runner: async step => ({ stepId: step.id, exitCode: 0, stdout: "ok", stderr: "", durationMs: 1 }) });
    await repo.saveWorkItem(task);
    await repo.saveRepository(repository);
    const call = async (path: string, input?: unknown, actor: Parameters<typeof handleProfessorDevelopmentHttp>[2] = agent(qa), status = 201) => {
      const route = prefix + path;
      const request = new Request("http://localhost" + route, input === undefined ? {} :
        { method: "POST", body: JSON.stringify(input), headers: { "content-type": "application/json" } });
      const response = path.startsWith("/human-lock")
        ? await handleHumanLockHttp(request, route, actor, repo, respond, prefix)
        : await handleProfessorDevelopmentHttp(request, route, actor, repo, respond, prefix, runtime, {}, action);
      const body = await response?.json() as any;
      expect({ status: response?.status, error: body?.code }).toEqual({ status, error: status >= 400 ? expect.stringMatching(/.+/) : undefined });
      return body;
    };
    const prepare = async () => {
      const definition = validateActionDefinition({ projectId, id: "test-suite", name: "Test", revision: "1", environment: "test", enabled: true,
        inputSchema: { type: "object" }, outputSchema: { type: "object" }, steps: [{ id: "test", argv: ["fixture", "test"] }] });
      await repo.saveActionDefinition({ id: definition.id, payload: definition, status: "active", revision: 1 });
      const publication = await call("/qa/publications", { ...subject, publisherFork: { forkDigest: "forged" } }, agent(publisher));
      expect(publication.payload.publisherFork.forkDigest).toMatch(/^sha256:/);
      expect(publication.revision).toBe(7);
      const actionRoute = `/development/actions/${definition.id}/run`;
      const qaBinding = { publicationId: publication.id, repositoryId, prId: pr.prId, branch: pr.branch, diffDigest: pr.diffDigest };
      await call(actionRoute, { qa: { ...qaBinding, headCommit: "forged" } }, agent(qa), 400);
      const queued = await call(actionRoute, { qa: qaBinding, repositoryRevisions: { [repositoryId]: "forged" } }, agent(qa), 202);
      await action.drain();
      const done = (await action.get(queued.id))!;
      expect(done.repositoryRevisions).toEqual({ [repositoryId]: headCommit });
      await call("/qa/reviewers", { ...pr, diffDigest: qaDigest("another-diff"), testResultsDigest: done.outputDigest,
        testRunReceiptId: done.receiptId }, agent(reviewer), 400);
      const snapshot = await call("/qa/reviewers", { ...pr, testResultsDigest: done.outputDigest, testRunReceiptId: done.receiptId }, agent(reviewer));
      expect(snapshot.payload.reviewerFork.actorId).toBe(reviewer);
      const run = await call(`/professors/${qa}/runs`, { projectId, taskId, repositoryId, task: "Verify the PR", input: snapshot.payload.qaRunInput });
      const finished = await runtime.execute(run.id, async ctx => ({ output: { ...ctx.input, decision: "accepted" } }));
      expect(finished).toMatchObject({ status: "completed" });
      const evidence = { ...subject, qaProfessorId: qa, publicationId: publication.id, reviewerId: snapshot.id,
        qaRunId: run.id, qaRunSnapshotDigest: finished.snapshot.snapshotDigest, testRunReceiptId: done.receiptId };
      return { evidence, publication, snapshot };
    };
    return { repo, call, prepare, runtime, close: () => store.db.close() };
  }

  test("persists publisher/reviewer forks, blocks wrong answers, and returns an acceptance receipt", async () => {
    const { repo, call, prepare, close } = await setup();
    try {
      await call("/qa/publications", { ...subject, publisherId: reviewer }, agent(publisher), 403);
      await call("/qa/publications", subject, { ...agent(publisher), scoped: true, projects: new Set(["other"]) }, 403);
      const { evidence, publication } = await prepare();
      const fork = publication.payload.publisherFork;
      const question = await call("/qa/questions", { ...subject, targetKind: "code_author", targetId: publisher,
        targetForkId: fork.forkId, targetForkDigest: fork.forkDigest, question: "Clarify compatibility", contextDigest: "context:1" });
      const pending = await call("/qa/acceptances", evidence);
      expect(pending.acceptance.payload.status).toBe("needs_clarification");
      await call("/qa/acceptances", { ...evidence, taskId: "unrelated" }, agent(qa), 403);
      await call("/qa/acceptances", { ...evidence, qaProfessorId: reviewer }, agent(reviewer), 403);
      await call("/qa/acceptances", { ...evidence, qaRunId: "forged" }, agent(qa), 400);
      await call("/qa/acceptances", { ...evidence, testRunReceiptId: "forged" }, agent(qa), 400);
      await call("/qa/acceptances", { ...evidence, verificationReceiptId: "forged" }, agent(qa), 400);
      const answerPath = `/qa/questions/${question.id}/answer`;
      await call(answerPath, { answer: "wrong", targetForkDigest: "sha256:wrong" }, agent(publisher), 400);
      await call(answerPath, { answer: "wrong", targetForkDigest: fork.forkDigest }, agent(reviewer), 403);
      const answer = await call(answerPath, { answer: "confirmed", targetForkDigest: fork.forkDigest }, agent(publisher), 200);
      expect(answer.payload.status).toBe("answered");
      expect(answer.payload.delegationId).toEqual(question.payload.delegationId);
      expect(answer.payload.replyId).toBeTruthy();
      const result = await call(`/qa/acceptances/${pending.acceptance.id}/reevaluate`, {});
      const acceptance = result.acceptance;
      expect(acceptance.payload.status).toBe("accepted");
      expect(result.receipt.delegationId).toBe((await repo.get("professor_runs", evidence.qaRunId))?.payload.delegationId);
      expect(result.receipt.replyId).toBeTruthy();
      expect(result.receipt).toMatchObject({ kind: "qa.verification", status: "accepted", testRunReceiptId: evidence.testRunReceiptId,
        reviewReceiptId: acceptance.payload.reviewReceiptId, verificationReceiptId: acceptance.payload.verificationReceiptId,
        id: acceptance.payload.verificationReceiptId, qaRunSnapshotDigest: evidence.qaRunSnapshotDigest });
      expect((await call("/qa/acceptances", evidence, agent(qa), 200)).receipt).toEqual(result.receipt);
      expect((await assertQaAcceptanceCurrent(repo, acceptance.id)).resultDigest).toBe(result.receipt.receiptDigest);
      expect(await repo.list("review_records")).toHaveLength(2);
      expect(await repo.list("review_comment_revisions")).toHaveLength(4);
      expect((await repo.get("review_comments", answer.payload.answerReceiptId))?.payload.parentCommentId).toBe(question.id);
      expect((await repo.get("review_receipts", result.receipt.reviewReceiptId))?.payload.status).toBe("accepted");
      expect((await repo.list("professor_audit_events")).some(row => row.payload.receiptId === result.receipt.id)).toBe(true);
      await repo.saveRepository({ ...repository, revision: 2, payload: { ...repository.payload, currentRevision: "other" } });
      await expect(assertQaAcceptanceCurrent(repo, acceptance.id)).rejects.toThrow("QA_STALE_PR");
      expect((await call(`/qa/acceptances/${acceptance.id}`, undefined, agent(qa), 200)).payload.status).toBe("stale");
      await call("/qa/acceptances", evidence, agent(qa), 409);
    } finally { await close(); }
  });

  test("Human Lock requires real human decisions, advisory QA cannot publish and old approvals cannot survive a new revision", async () => {
    const { repo, call, prepare, close } = await setup();
    try {
      const locked = await call("/human-locks", { projectId, selectorType: "subject", subjectType: "task", subjectId: taskId,
        selector: { subjectType: "task", subjectId: taskId }, reason: "Review compatibility", requestId: "lock:1" }, human);
      const { evidence } = await prepare();
      const pending = await call("/qa/acceptances", { ...evidence, humanApproved: true, humanLock: false });
      expect(pending.receipt.status).toBe("human_approval_pending");
      expect((await repo.get("review_records", pending.receipt.reviewId))?.payload.advisory).toBe(true);
      await expect(assertQaAcceptanceCurrent(repo, pending.acceptance.id)).rejects.toThrow("QA_ACCEPTANCE_REQUIRED");
      const decision = await call(`/human-locks/${locked.lock.lockId}/decide`, { projectId, decision: "human_approved", subjectType: "task",
        subjectId: taskId, subjectRevision: 7, reason: "Verified", requestId: "lock:2", reviewCycleId: pending.receipt.reviewCycleId,
        expectedRevision: locked.lock.revision }, human);
      const accepted = await call("/qa/acceptances", evidence);
      expect(accepted.receipt).toMatchObject({ status: "accepted", humanApprovalReceiptId: decision.receipt.receiptId });
      expect((await assertQaAcceptanceCurrent(repo, accepted.acceptance.id)).status).toBe("accepted");
      await repo.saveWorkItem({ ...task, revision: 8, payload: { ...task.payload, revision: 8 } });
      await expect(assertQaAcceptanceCurrent(repo, accepted.acceptance.id)).rejects.toThrow("QA_STALE_WORK_ITEM");
      await call("/qa/acceptances", evidence, agent(qa), 409);
    } finally { await close(); }
  });

  test("a leased QA opinion fulfills the human action through its own advisory review receipt", async () => {
    const { repo, call, prepare, close } = await setup();
    try {
      const locked = await call("/human-locks", { projectId, selectorType: "subject", subjectType: "task", subjectId: taskId,
        selector: { subjectType: "task", subjectId: taskId }, reason: "Require independent verification", requestId: "lock:1" }, human);
      const requested = await call(`/human-locks/${locked.lock.lockId}/decide`, { projectId, decision: "qa_review_requested", subjectType: "task",
        subjectId: taskId, subjectRevision: 7, reason: "Verify test results", requestId: "request:qa", expectedRevision: locked.lock.revision }, human);
      const { actionRequestId, revision } = requested.actionRequest;
      const path = `/human-lock-actions/${actionRequestId}`;
      const claimed = await call(path + "/claim", { projectId, requestId: "claim:qa", expectedRevision: revision }, agent(qa), 200);
      const { evidence } = await prepare();
      const lease = { actionRequestId, generation: claimed.generation, leaseToken: claimed.leaseToken };
      await call("/qa/acceptances", { ...evidence, ...lease, generation: 0 }, agent(qa), 400);
      const { receipt } = await call("/qa/acceptances", { ...evidence, ...lease });
      expect(receipt).toMatchObject({ status: "human_approval_pending", actionRequestId, actionGeneration: claimed.generation });
      const completed = await call(path + "/complete", { projectId, requestId: "complete:qa", ...lease,
        reviewReceiptId: receipt.reviewReceiptId }, agent(qa), 200);
      expect(completed.actionRequest.status).toBe("completed");
      expect((await repo.get("review_records", receipt.reviewId))?.payload.advisory).toBe(true);
      expect((await repo.list("human_lock_receipts")).some(row => row.payload.decision === "human_approved")).toBe(false);
    } finally { await close(); }
  });

  test("human question, blocker and answer stay atomic, Foreman cannot answer on behalf of a person", async () => {
    const { repo, call, close } = await setup();
    try {
      const ask = { ...subject, targetKind: "human_user", targetId: human.principalId, question: "Approve compatibility policy?", contextDigest: "policy" };
      const question = await call("/qa/questions", { ...ask, requestId: "ask-human" });
      expect((await call("/qa/questions", { ...ask, requestId: "ask-human" }, agent(qa), 200)).id).toBe(question.id);
      await call("/qa/questions", { ...ask, requestId: "ask-human", question: "Conflict" }, agent(qa), 409);
      const blockerId = `qa-question-blocker:${question.id}`;
      expect((await repo.get("human_action_blockers", blockerId))?.payload.state).toBe("pending");
      const answer = `/qa/questions/${question.id}/answer`;
      await call(answer, { answer: "yes" }, { ...human, role: "foreman" }, 403);
      await call(answer, { answer: "yes" }, { ...human, principalId: "another" }, 403);
      const response = await call(answer, { answer: "yes", requestId: "answer-human" }, human, 200);
      expect((await call(answer, { answer: "yes", requestId: "answer-human" }, human, 200)).payload.replyId).toBe(response.payload.replyId);
      expect((await repo.get("delegations", question.payload.delegationId))?.payload.latestReplyId).toBe(response.payload.replyId);
      expect((await repo.get("human_action_blockers", blockerId))?.payload.state).toBe("resolved");
      await repo.stateDatabase().exec("CREATE TRIGGER fail_qa_blocker BEFORE INSERT ON human_action_blockers BEGIN SELECT RAISE(ABORT, 'rollback'); END");
      await call("/qa/questions", ask, agent(qa), 400);
      expect(await repo.list("qa_questions")).toHaveLength(1);
      expect(await repo.list("review_comments")).toHaveLength(2);
      expect(await repo.list("delegations")).toHaveLength(1);
    } finally { await close(); }
  });

  test("a publisher fork change invalidates QA even when the previous digest is replayed", async () => {
    const { repo, call, prepare, close } = await setup();
    try {
      const { evidence } = await prepare();
      const accepted = await call("/qa/acceptances", evidence);
      const professor = (await repo.get("professor_agents", publisher))!;
      await repo.saveProfessorAgent({ ...professor, payload: { ...professor.payload, effort: "changed" } });
      await expect(assertQaAcceptanceCurrent(repo, accepted.acceptance.id)).rejects.toThrow("QA_STALE_PUBLISHER_FORK");
      await call("/qa/acceptances", evidence, agent(qa), 409);
    } finally { await close(); }
  });

  test("an explicit upstream reply supersession invalidates QA before publication without affecting an unrelated run", async () => {
    const { repo, call, prepare, runtime, close } = await setup();
    try {
      const { evidence, snapshot } = await prepare();
      const initial = (await runtime.get(evidence.qaRunId))!;
      const at = new Date().toISOString();
      const upstream = await withReviewTransaction(repo, tx => createDelegation(tx, { projectId, senderPrincipalId: qa,
        senderPrincipalKind: "professor", recipientPrincipalId: reviewer, recipientPrincipalKind: "professor",
        body: "Verify compatibility", requestId: "qa-upstream", workItemId: taskId, status: "in_progress" }, at));
      const first = await withReviewTransaction(repo, tx => finishDelegation(tx, upstream.delegationId, { originalBody: "Compatible" }, at));
      const dependent = await runtime.start({ ...initial.snapshot, task: initial.task, projectId, repositoryId, input: snapshot.payload.qaRunInput,
        dependencies: [{ delegationId: upstream.delegationId, replyId: first.replyId, relation: "verification_basis" }] });
      await runtime.execute(dependent.id!, async ctx => ({ output: { ...ctx.input, decision: "accepted" } }));
      const request = { ...evidence, qaRunId: dependent.id, qaRunSnapshotDigest: dependent.snapshot.snapshotDigest };
      const acceptance = await call("/qa/acceptances", request);
      expect((await assertQaAcceptanceCurrent(repo, acceptance.acceptance.id)).status).toBe("accepted");
      await withReviewTransaction(repo, tx => finishDelegation(tx, upstream.delegationId, {
        originalBody: "Breaking change", supersedesReplyId: first.replyId }, at));
      await expect(assertQaAcceptanceCurrent(repo, acceptance.acceptance.id)).rejects.toThrow("DELEGATION_DEPENDENCY_STALE");
      await call("/qa/acceptances", request, agent(qa), 409);
      expect((await call("/qa/acceptances", evidence)).receipt.status).toBe("accepted");
    } finally { await close(); }
  });
});



