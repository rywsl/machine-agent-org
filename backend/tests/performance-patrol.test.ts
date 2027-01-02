import { expect, test } from "bun:test";
import { AsyncBusinessStore } from "../src/async-db";
import { SqliteStore } from "../src/db";
import { dispatchDelegation } from "../src/delegation-service";
import { MaoActionRuntime } from "../src/mao-action-runtime";
import { validateActionDefinition } from "../src/mao-actions";
import { PerformancePatrol } from "../src/performance-patrol";
import { performanceCommand } from "../src/performance-service";
import { handleProfessorDevelopmentHttp } from "../src/professor-development-http";
import { ProfessorRuntime, ProfessorRuntimeWorker } from "../src/professor-runtime";
import { qaDigest } from "../src/qa-professor-evidence";
import { AsyncProviderStateDatabase } from "../src/state-database";
import { BunSqliteStateProvider } from "../src/storage-bun-sql";

const projectId = "patrol-project", capabilityId = "mao.histogram";
const actor = { role: "admin", principalKind: "human", principalId: "owner", projectId };
const start = Date.parse("2027-01-02T10:00:00Z");

async function setup(mode: "sync" | "async") {
  const store = mode === "sync" ? new SqliteStore(":memory:", ":memory:") :
    await AsyncBusinessStore.open(AsyncProviderStateDatabase.from(new BunSqliteStateProvider({ dsn: "sqlite://:memory:" })));
  const repo = store.professorDevelopment;
  const runtime = new ProfessorRuntime(store.db);
  const turns: string[] = [];
  const worker = new ProfessorRuntimeWorker(runtime, { executor: async context => {
    turns.push(context.professorId!);
    return { output: { reviewed: context.delegationId } };
  } });
  let enabled = true;
  const scheduler = () => new PerformancePatrol({ active: () => enabled,
    dispatch: id => dispatchDelegation(repo, id, runtime, worker) });
  const list = (kind: string) => repo.list("performance_records", "project_id=? AND kind=?", [projectId, kind]);
  const configure = (revision: number, options = {}) => performanceCommand(repo, actor, "perf.budget", {
    projectId, capabilityId, requestId: "budget-" + revision, enabled: true, autoClaim: true,
    mandatory: true, limits: { maxP95Ms: 0 }, patrolIntervalMs: 60_000, expectedRevision: revision, ...options,
  });
  const measure = async () => {
    await performanceCommand(repo, actor, "perf.benchmark", { projectId, requestId: "measure",
      implementationId: "mao.histogram.typed", samples: 7, warmup: 1, inputSize: 4096 });
    expect((await list("run"))[0]!.status).toBe("completed");
  };
  return { store, repo, runtime, scheduler, list, configure, measure, turns, worker, setActive(value: boolean) { enabled = value; } };
}

test("sync writer patrol coalesces sweeps and wakes Perf once across a restart", () => periodic("sync"));
test("async writer patrol coalesces sweeps and wakes Perf once across a restart", () => periodic("async"));

async function periodic(mode: "sync" | "async") {
  const f = await setup(mode);
  try {
    const patrol = f.scheduler();
    await f.configure(0);
    f.setActive(false);
    expect((await patrol.tick(f.repo, start)).checked).toBe(0);
    f.setActive(true);
    expect(await patrol.tick(f.repo, start)).toEqual({ checked: 1, failed: 0 });
    expect((await f.list("patrol"))[0]!.status).toBe("no_data");
    await f.measure();
    expect((await patrol.tick(f.repo, start + 59_999)).checked).toBe(0);
    const sweep = patrol.tick(f.repo, start + 60_000);
    expect(patrol.tick(f.repo, start + 60_000)).toBe(sweep);
    expect(await sweep).toEqual({ checked: 1, failed: 0 });
    await f.worker.drain();
    expect(f.turns).toEqual(["professor.perf"]);
    const restarted = f.scheduler();
    expect((await restarted.tick(f.repo, start + 60_001)).failed).toBe(0);
    expect(await f.list("patrol")).toHaveLength(2);
    expect((await restarted.tick(f.repo, start + 120_001)).checked).toBe(1);
    await f.worker.drain();
    expect(f.turns).toHaveLength(1);
    expect(await f.list("regression")).toHaveLength(1);
    expect((await f.list("patrol")).map(row => row.status)).toContain("unchanged");
    await f.configure(1, { autoClaim: false });
    expect((await restarted.tick(f.repo, start + 180_001)).checked).toBe(1);
    await f.worker.drain();
    expect(f.turns).toHaveLength(1);
    await f.configure(2, { enabled: false });
    expect((await restarted.tick(f.repo, start + 240_001)).checked).toBe(0);
  } finally { f.worker.stop(); await f.store.db.close(); }
}

test("QA reviewer snapshots trigger only opted-in repository risk checks and never approve a PR", async () => {
  const f = await setup("sync");
  const patrol = f.scheduler();
  const actions = new MaoActionRuntime(f.store.db, { runner: async step =>
    ({ stepId: step.id, exitCode: 0, stdout: "ok", stderr: "", durationMs: 1 }) });
  const publisher = "professor.backend_developer", reviewer = "professor.chief_architect", qa = "professor.qa_verification";
  const taskId = "render", repositoryId = "media", headCommit = "a".repeat(40);
  const task = { projectId, id: taskId, type: "task", revision: 1, repositoryIds: [repositoryId],
    title: "Render", description: "Verify frame throughput", createdBy: publisher, assigneeProfessorId: publisher };
  const subject = { projectId, taskId, workItemRevision: "1" };
  const pr = { repositoryId, prId: "pr1", branch: "main", diffDigest: qaDigest("patch") };
  const call = async (path: string, professorId: string, body: unknown) => {
    const route = "/api/v1" + path;
    const response = await handleProfessorDevelopmentHttp(
      new Request("http://localhost" + route, { method: "POST", body: JSON.stringify(body) }), route,
      { role: "professor", professorId, principalId: professorId, principalKind: "agent" }, f.repo,
      (payload, status) => Response.json(payload, { status }), "/api/v1", f.runtime,
      { qa: { onReviewerSnapshot: id => patrol.review(f.repo, id) } }, actions);
    if (!response?.ok) throw Error(await response?.text());
    return await response.json() as { id: string };
  };
  try {
    await f.configure(0);
    await f.measure();
    await f.repo.saveWorkItem({ id: taskId, revision: 1, status: "review", payload: { ...task, labels: ["perf:" + capabilityId] } });
    await f.repo.saveRepository({ id: repositoryId, revision: 1, status: "verified",
      payload: { projectId, provider: "github", currentRevision: headCommit } });
    const definition = validateActionDefinition({ projectId, id: "suite", name: "Test", revision: "1", enabled: true,
      environment: "test", inputSchema: { type: "object" }, outputSchema: { type: "object" }, steps: [{ id: "unit", argv: ["fixture"] }] });
    await f.repo.saveActionDefinition({ id: definition.id, payload: definition, status: "active", revision: 1 });
    const publication = await call("/qa/publications", publisher, subject);
    const action = await call("/development/actions/suite/run", qa, { qa: { publicationId: publication.id, ...pr } });
    await actions.drain();
    const done = (await actions.get(action.id))!;
    const reviewed = await call("/qa/reviewers", reviewer, { ...subject, ...pr, headCommit,
      testResultsDigest: done.outputDigest, testRunReceiptId: done.receiptId });
    await f.worker.drain();
    expect(f.turns).toEqual(["professor.perf"]);
    expect(await f.list("patrol")).toHaveLength(1);
    await patrol.review(f.repo, reviewed.id);
    await f.worker.drain();
    expect(f.turns).toHaveLength(1);
    expect(await f.list("patrol")).toHaveLength(1);
    await f.configure(1);
    await f.repo.saveRepository({ id: repositoryId, revision: 2, status: "verified",
      payload: { projectId, provider: "github", currentRevision: "different" } });
    await patrol.review(f.repo, reviewed.id);
    expect(await f.list("patrol")).toHaveLength(1);
    expect(await f.repo.list("qa_acceptances")).toEqual([]);
  } finally { await actions.close(); f.worker.stop(); await f.store.db.close(); }
});
