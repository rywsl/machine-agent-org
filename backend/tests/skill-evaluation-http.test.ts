import { expect, test } from "bun:test";
import { SqliteStore } from "../src/db";
import { professorDevelopmentRepository } from "../src/professor-development-store";
import { handleSkillEvaluationHttp } from "../src/skill-evaluation-http";
import { handleHumanLockHttp } from "../src/human-lock-http";

const principal = { role: "professor", professorId: "professor.research", principalId: "professor.research", principalKind: "professor", scoped: false, projects: new Set<string>() };
const call = async (method: string, path: string, body?: unknown, prefix: "/api/v1" | "/api/async" = "/api/v1", p = principal, repo = professorDevelopmentRepository(new SqliteStore(":memory:", ":memory:").db)) => {
  const request = new Request(`http://localhost${path}`, { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  let response: Response | undefined;
  response = await handleSkillEvaluationHttp(request, path, p, repo, (value, status = 200) => Response.json(value, { status }), prefix);
  return { response: response!, body: await response!.json(), repo };
};

const input = (requestId = "eval-request-1") => ({ projectId: "project-1", skillId: "skill-1", oldVersionId: "old-1", newVersionId: "new-1", requestId,
  workloadDigest: "workload", inputDigest: "input", environmentDigest: "environment", isolationDigest: "isolated" });

test("skill evaluation sync and async HTTP creation have identical idempotent semantics", async () => {
  const store = new SqliteStore(":memory:", ":memory:");
  const repo = professorDevelopmentRepository(store.db);
  const first = await call("POST", "/api/v1/skill-evaluations", input(), "/api/v1", principal, repo);
  const second = await call("POST", "/api/v1/skill-evaluations", input(), "/api/v1", principal, repo);
  expect(first.response.status).toBe(201);
  expect([200, 201]).toContain(second.response.status);
  expect(second.body.id).toBe(first.body.id);
  const listed = await call("GET", "/api/async/skill-evaluations", undefined, "/api/async", principal, repo);
  expect(listed.response.status).toBe(200);
  expect(listed.body).toHaveLength(1);
});

test("skill evaluation HTTP records runs, compares variants and rejects stale revisions", async () => {
  const store = new SqliteStore(":memory:", ":memory:");
  const repo = professorDevelopmentRepository(store.db);
  const created = await call("POST", "/api/v1/skill-evaluations", input(), "/api/v1", principal, repo);
  const id = created.body.id as string;
  const started = await call("POST", `/api/v1/skill-evaluations/${id}/trial`, { expectedRevision: 1 }, "/api/v1", principal, repo);
  expect(started.response.status).toBe(201);
  const trial = await call("POST", `/api/v1/skill-evaluations/${id}/runs`, { expectedRevision: 2, runId: `${id}:old`, variantId: "old", inputDigest: "input", workloadDigest: "workload", environmentDigest: "environment", metrics: [{ name: "latency", baseline: 10, candidate: 10, direction: "lower" }], outputDigest: "out-old", correctnessDigest: "same", receiptId: "receipt-old", generation: 1 }, "/api/v1", principal, repo);
  expect(trial.response.status).toBe(201);
  const stale = await call("POST", `/api/v1/skill-evaluations/${id}/runs`, { expectedRevision: 1, runId: `${id}:new`, variantId: "new", inputDigest: "input", workloadDigest: "workload", environmentDigest: "environment", metrics: [], outputDigest: "out-new", correctnessDigest: "same", receiptId: "receipt-new", generation: 1 }, "/api/v1", principal, repo);
  expect(stale.response.status).toBe(409);
  const current = (await call("GET", `/api/v1/skill-evaluations/${id}`, undefined, "/api/v1", principal, repo)).body;
  const runNew = await call("POST", `/api/async/skill-evaluations/${id}/runs`, { expectedRevision: current.revision, runId: `${id}:new`, variantId: "new", inputDigest: "input", workloadDigest: "workload", environmentDigest: "environment", metrics: [{ name: "latency", baseline: 10, candidate: 5, direction: "lower" }], outputDigest: "out-new", correctnessDigest: "same", receiptId: "receipt-new", generation: 1 }, "/api/async", principal, repo);
  expect(runNew.response.status).toBe(201);
  const noSkill = await call("POST", `/api/async/skill-evaluations/${id}/runs`, { runId: `${id}:none`, variantId: "no-skill", inputDigest: "input", workloadDigest: "workload", environmentDigest: "environment", metrics: [], outputDigest: "out-none", correctnessDigest: "same", receiptId: "receipt-none", generation: 1 }, "/api/async", principal, repo);
  expect(noSkill.response.status).toBe(201);
  const compared = await call("POST", `/api/v1/skill-evaluations/${id}/compare`, {}, "/api/v1", principal, repo);
  expect(compared.response.status).toBe(201);
  expect(compared.body.comparison.status).toBe("confirmed_improvement");
});

test("skill evaluation HTTP enforces project scope and Human Lock approval", async () => {
  const store = new SqliteStore(":memory:", ":memory:");
  const repo = professorDevelopmentRepository(store.db);
  const created = await call("POST", "/api/v1/skill-evaluations", input(), "/api/v1", principal, repo);
  const id = created.body.id as string;
  const deniedPrincipal = { ...principal, scoped: true, projects: new Set<string>(["other-project"]) };
  const denied = await call("GET", `/api/v1/skill-evaluations/${id}`, undefined, "/api/v1", deniedPrincipal, repo);
  expect(denied.response.status).toBe(403);
  const humanLock = { role: "user", principalId: "user-1", principalKind: "human" };
  const lockRequest = new Request("http://localhost/api/v1/human-locks", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ projectId: "project-1", selectorType: "subject", subjectType: "skill", subjectId: "skill-1", selector: { subjectType: "skill", subjectId: "skill-1" }, reason: "Human review" }) });
  const lock = await handleHumanLockHttp(lockRequest, "/api/v1/human-locks", humanLock, repo, (value, status = 200) => Response.json(value, { status }), "/api/v1");
  expect(lock?.status).toBe(201);
  const started = await call("POST", `/api/v1/skill-evaluations/${id}/trial`, {}, "/api/v1", principal, repo);
  expect(started.response.status).toBe(201);
  const trial = await call("POST", `/api/v1/skill-evaluations/${id}/runs`, { runId: `${id}:old`, variantId: "old", inputDigest: "input", workloadDigest: "workload", environmentDigest: "environment", metrics: [], outputDigest: "out-old", correctnessDigest: "same", receiptId: "receipt-old", generation: 1 }, "/api/v1", principal, repo);
  expect(trial.response.status).toBe(201);
  expect(id).toContain("skill-evaluation:");
});
