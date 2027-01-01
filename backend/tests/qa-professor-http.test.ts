import { describe, expect, test } from "bun:test";
import { handleQaProfessorHttp } from "../src/qa-professor-http";
import { createQaForkSnapshot } from "../src/qa-professor";

type Row = any;
function repository() {
  const rows = new Map<string, Row>();
  const save = async (table: string, row: Row) => { rows.set(`${table}:${row.id}`, { ...row, table }); return row; };
  const list = async (table: string, where?: string, params: unknown[] = []) => [...rows.values()].filter(row => row.table === table && (!where || (where === "task_id=?" && String(row.payload.taskId) === String(params[0]))));
  return {
    async get(table: string, id: string) { return rows.get(`${table}:${id}`); },
    async list(table: string, where?: string, params?: unknown[]) { return list(table, where, params); },
    async saveQaTaskPublication(row: Row) { return save("qa_task_publications", row); },
    async saveQaReviewerSnapshot(row: Row) { return save("qa_reviewer_snapshots", row); },
    async saveQaQuestion(row: Row) { return save("qa_questions", row); },
    async saveQaAcceptance(row: Row) { return save("qa_acceptances", row); },
    async saveQaVerificationReceipt(row: Row) { return save("qa_verification_receipts", row); },
  } as any;
}
const respond = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const json = async (response: Response) => JSON.parse(await response.text());
const fork = (id: string) => createQaForkSnapshot({ forkId: `${id}:fork`, actorId: id, actorKind: "professor", promptDigest: `prompt:${id}`, skillsDigest: `skills:${id}`, permissionDigest: `perm:${id}`, effort: "high", subagentsEnabled: true, createdAt: "2027-01-01T00:00:00.000Z" });

for (const prefix of ["/api/v1", "/api/async"] as const) describe(`QA Professor HTTP ${prefix}`, () => {
  test("persists publisher/reviewer forks, blocks wrong answers, and returns an acceptance receipt", async () => {
    const store = repository();
    const publisherFork = fork("professor.backend-developer");
    const reviewerFork = fork("professor.chief-architect");
    const call = (path: string, init: RequestInit, actor = "professor.qa_verification") => handleQaProfessorHttp(new Request(`http://localhost${path}`, init), path, { role: "professor", professorId: actor, principalId: actor }, store, respond, prefix, { allowCallerFork: true });
    const publicationResponse = await call(`${prefix}/qa/publications`, { method: "POST", body: JSON.stringify({ projectId: "project-1", taskId: "task-1", publisherId: "professor.backend-developer", publisherFork, workItemRevision: "work:7", descriptionDigest: "description:1", acceptanceCriteriaDigest: "criteria:1" }) });
    expect(publicationResponse?.status).toBe(201);
    const publication = await json(publicationResponse!);
    const reviewerResponse = await call(`${prefix}/qa/reviewers`, { method: "POST", body: JSON.stringify({ projectId: "project-1", taskId: "task-1", reviewerId: "professor.chief-architect", reviewerFork, repositoryId: "repo-1", prId: "pr-1", branch: "main", headCommit: "commit:1", diffDigest: "diff:1", workItemRevision: "work:7", testResultsDigest: "tests:1" }) });
    expect(reviewerResponse?.status).toBe(201);
    const reviewer = await json(reviewerResponse!);
    const questionResponse = await call(`${prefix}/qa/questions`, { method: "POST", body: JSON.stringify({ projectId: "project-1", taskId: "task-1", prId: "pr-1", targetKind: "code_author", targetId: "professor.backend-developer", targetForkId: publisherFork.forkId, targetForkDigest: publisherFork.forkDigest, question: "Clarify compatibility", contextDigest: "context:1", blocking: true }) });
    expect(questionResponse?.status).toBe(201);
    const question = await json(questionResponse!);
    const wrongAnswer = await call(`${prefix}/qa/questions/${encodeURIComponent(question.id)}/answer`, { method: "POST", body: JSON.stringify({ answer: "wrong", targetForkDigest: "sha256:wrong" }) }, "professor.backend-developer");
    expect(wrongAnswer?.status).toBe(400);
    const answer = await call(`${prefix}/qa/questions/${encodeURIComponent(question.id)}/answer`, { method: "POST", body: JSON.stringify({ answer: "confirmed", targetForkDigest: publisherFork.forkDigest, answerReceiptId: "answer:1" }) }, "professor.backend-developer");
    expect(answer?.status).toBe(200);
    const acceptanceResponse = await call(`${prefix}/qa/acceptances`, { method: "POST", body: JSON.stringify({ projectId: "project-1", taskId: "task-1", qaProfessorId: "professor.qa_verification", publicationId: publication.id, reviewerId: reviewer.id, qaRunSnapshotDigest: "snapshot:qa:1", currentWorkItemRevision: "work:7", currentHeadCommit: "commit:1", currentDiffDigest: "diff:1", currentAcceptanceCriteriaDigest: "criteria:1", testRunReceiptId: "test:1", reviewReceiptId: "review:1", verificationReceiptId: "verify:1" }) });
    expect(acceptanceResponse?.status).toBe(201);
    const acceptance = await json(acceptanceResponse!);
    expect(acceptance.acceptance.payload.status).toBe("accepted");
    expect(acceptance.receipt).toMatchObject({ kind: "qa.verification", status: "accepted", testRunReceiptId: "test:1", reviewReceiptId: "review:1", verificationReceiptId: "verify:1" });
  });
});



