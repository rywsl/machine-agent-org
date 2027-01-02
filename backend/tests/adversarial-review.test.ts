import { expect, test } from "bun:test";
import { SqliteStore } from "../src/db";
import { AsyncBusinessStore } from "../src/async-db";
import { AsyncProviderStateDatabase } from "../src/state-database";
import { BunSqliteStateProvider } from "../src/storage-bun-sql";
import { createDevelopmentWorkItem } from "../src/development-work-items";
import { createHumanLock } from "../src/human-lock";
import { handleAdversarialReviewHttp } from "../src/adversarial-review-http";
import { reviewAdversarial } from "../src/adversarial-review";
import type { ProfessorDevelopmentRepository } from "../src/professor-development-store";
import { captureProfessorDevelopmentArchiveSync, restoreProfessorDevelopmentArchiveSync } from "../src/professor-development-archive";

const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const professor = { role: "professor", principalId: "session:perf", professorId: "professor.perf", principalKind: "agent" };
const at = "2027-01-02T00:00:00.000Z";
async function setup(asyncMode: boolean) {
  const store = asyncMode
    ? await AsyncBusinessStore.open(AsyncProviderStateDatabase.from(new BunSqliteStateProvider({ dsn: "sqlite://:memory:" })))
    : new SqliteStore(":memory:", ":memory:");
  const repo = store.professorDevelopment as ProfessorDevelopmentRepository;
  const item = createDevelopmentWorkItem({ id: "task-1", projectId: "p", type: "task", title: "Task", description: "Do it", createdBy: "professor.backend_developer", at });
  await repo.saveWorkItem({ ...item, payload: item });
  return { store, repo };
}
for (const asyncMode of [false, true]) test((asyncMode ? "async" : "sync") + " adversarial review records independent forks, disagreement, Human Lock advisory and rework", async () => {
  const { store, repo } = await setup(asyncMode);
  try {
    const result = await reviewAdversarial(repo, {
      projectId: "p", subjectType: "task", subjectId: "task-1", subjectRevision: 1,
      principalId: professor.professorId, principalKind: "professor", requestId: "adv-1",
      findings: [
        { perspective: "skeptic", verdict: "PASS", summary: "Evidence supports the change", evidence: ["test:1"] },
        { perspective: "architect", verdict: "REJECT", summary: "Coupling is too high", concerns: ["boundary violation"], recommendation: "Split the adapter" },
        { perspective: "minimalist", verdict: "CONTESTED", summary: "The change may be unnecessary" },
      ],
    }, at);
    expect(result.status).toBe("REJECT");
    expect(result.decision).toBe("changes_requested");
    expect(result.disagreement).toBe(true);
    expect(new Set(result.forks.map(fork => fork.forkDigest)).size).toBe(3);
    expect(result.reviewIds).toHaveLength(3);
    expect(result.commentIds).toHaveLength(3);
    expect(result.reworkTaskId).toBeTruthy();
    expect((await repo.list("review_records", "subject_id=?", ["task-1"]))).toHaveLength(3);
    expect((await repo.list("review_rework_tasks", "subject_id=?", ["task-1"]))).toHaveLength(1);
    const replay = await reviewAdversarial(repo, {
      projectId: "p", subjectType: "task", subjectId: "task-1", subjectRevision: 1,
      principalId: professor.professorId, principalKind: "professor", requestId: "adv-1", findings: [],
    }, at);
    expect(replay.reviewReceiptId).toBe(result.reviewReceiptId);
  } finally { await store.close(); }
});

for (const asyncMode of [false, true]) test((asyncMode ? "async" : "sync") + " Human Lock maps PASS to human approval pending and blocks forged HTTP identity", async () => {
  const { store, repo } = await setup(asyncMode);
  try {
    const lock = createHumanLock({ projectId: "p", lockId: "lock-task", selectorType: "subject",
      selector: { subjectType: "task", subjectId: "task-1" }, reason: "Principal approval", createdBy: { principalId: "user:1", principalKind: "human" } });
    await repo.saveHumanLock({ id: lock.lockId, payload: lock, status: "active", revision: 1, createdAt: at, updatedAt: at });
    const path = "/review/adversarial";
    const forged = await handleAdversarialReviewHttp(new Request("http://localhost" + path, { method: "POST",
      body: JSON.stringify({ projectId: "p", subjectType: "task", subjectId: "task-1", subjectRevision: 1, requestId: "forged",
        principalId: "user:1", principalKind: "human", findings: [{ perspective: "operator", verdict: "PASS", summary: "ok" }] }) }),
      path, professor, repo, response, asyncMode ? "/api/async" : "/api/v1");
    expect(forged?.status).toBe(403);
    const accepted = await handleAdversarialReviewHttp(new Request("http://localhost" + path, { method: "POST",
      body: JSON.stringify({ projectId: "p", subjectType: "task", subjectId: "task-1", subjectRevision: 1, requestId: "locked",
        findings: [{ perspective: "operator", verdict: "PASS", summary: "ok" }] }) }),
      path, professor, repo, response, asyncMode ? "/api/async" : "/api/v1");
    expect(accepted?.status).toBe(201);
    expect((await accepted!.json()).review).toMatchObject({ status: "PASS", decision: "human_approval_pending", advisory: true });
    expect(await repo.list("human_lock_receipts")).toHaveLength(0);
  } finally { await store.close(); }
});

test("adversarial verdict mapping preserves the strongest disagreement state", async () => {
  const { store, repo } = await setup(false);
  try {
    const cases = [
      ["CONTESTED", "needs_clarification"],
      ["NEEDS_CLARIFICATION", "needs_clarification"],
      ["BLOCKED", "blocked"],
    ] as const;
    for (const [index, [verdict, decision]] of cases.entries()) {
      const result = await reviewAdversarial(repo, {
        projectId: "p", subjectType: "task", subjectId: "task-1", subjectRevision: 1,
        principalId: professor.professorId, principalKind: "professor", requestId: "mapping-" + verdict,
        findings: [{ perspective: (["operator", "architect", "skeptic"] as const)[index], verdict, summary: verdict }],
      }, at);
      expect(result.status).toBe(verdict);
      expect(result.decision).toBe(decision);
    }
  } finally { await store.close(); }
});

test("adversarial review archive preserves forks, disagreements and receipts under project remap", async () => {
  const source = new SqliteStore(":memory:", ":memory:");
  const target = new SqliteStore(":memory:", ":memory:");
  try {
    const sourceRepo = source.professorDevelopment;
    const item = createDevelopmentWorkItem({ id: "archive-task", projectId: "source", type: "task", title: "Archive", createdBy: professor.professorId, at });
    await sourceRepo.saveWorkItem({ ...item, payload: item });
    const result = await reviewAdversarial(sourceRepo, {
      projectId: "source", subjectType: "task", subjectId: item.id, subjectRevision: 1,
      principalId: professor.professorId, principalKind: "professor", requestId: "archive-review",
      findings: [{ perspective: "architect", verdict: "PASS", summary: "portable" }],
    }, at);
    const archive = captureProfessorDevelopmentArchiveSync(source.db, ["source"], at);
    if (!archive) throw new Error("archive capture returned no archive");
    expect(archive.rows.some(row => row.table === "adversarial_reviews")).toBe(true);
    const restored = restoreProfessorDevelopmentArchiveSync(target.db, archive, new Map([["source", "destination"]]));
    expect(restored.restored).toBeGreaterThan(0);
    const row = target.professorDevelopment ? await target.professorDevelopment.get("adversarial_reviews", result.adversarialReviewId) : undefined;
    expect(row?.payload.projectId).toBe("destination");
  } finally { source.close(); target.close(); }
});
