// Run from the repository root with bun --no-env-file tools/benchmark-mao-archive.ts
import { compareBenchmarks, measureBenchmark, verifyImplementations,
  type BenchmarkDefinition, type BenchmarkImplementation } from "../backend/src/performance-benchmark";
import { readFileSync } from "node:fs";
import { createDelegation, finishDelegation } from "../backend/src/delegation-service";
import { withReviewTransaction } from "../backend/src/human-lock-context";
import { canonicalBytes, digestBytes } from "../backend/src/legacy/foundation";
import { captureProfessorDevelopmentArchiveSync as capture } from "../backend/src/professor-development-archive";
import { professorDevelopmentRepository, professorDevelopmentSchema } from "../backend/src/professor-development-store";
import { ManagedDatabase } from "../backend/src/sqlite";
import { archivePlan, type ArchiveRead } from "./mao-archive-plan";

const at = "2027-01-02T10:00:00.000Z";
const warmup = 5, samples = 21;
const plans = ["scan", "indexed"] as const;
const hash = (value: unknown) => digestBytes(canonicalBytes(value));
type Plan = typeof plans[number];
type Work = { name: string; projects: number; rounds: number; scope: number; replyBytes: number; largeReplyBytes?: number };
const workloads: Work[] = [
  { name: "single-project", projects: 1, rounds: 16, scope: 1, replyBytes: 4096 },
  { name: "select-one", projects: 32, rounds: 8, scope: 1, replyBytes: 16384 },
  { name: "select-four", projects: 32, rounds: 8, scope: 4, replyBytes: 16384 },
  { name: "large-selected-report", projects: 32, rounds: 2, scope: 1, replyBytes: 32768, largeReplyBytes: 1048576 },
];

const baseCommit = "3b821badd18af502f84d31a6cf0432a217b0da35";
const source = ["backend/src/professor-development-archive.ts", "backend/src/professor-development-store.ts",
  "backend/src/delegation-service.ts", "backend/src/performance-benchmark.ts",
  "backend/src/performance-store.ts",
  "tools/mao-archive-plan.ts", "tools/benchmark-mao-archive.ts"];
const sourceDigests = Object.fromEntries(source.map(file => [file, digestBytes(readFileSync(file))]));
async function bench(definition: BenchmarkDefinition, work: (plan: Plan) => string | number) {
  const make = (plan: Plan): BenchmarkImplementation => ({
    capabilityId: "mao.professor.archive." + definition.scope, implementationId: plan, revision: 1,
    sourceDigest: hash(sourceDigests), artifactDigest: hash({ sourceDigests, plan }),
    effectContract: "pure", execute: () => work(plan),
  });
  const reference = make("scan"), optimized = make("indexed");
  const baseline = await measureBenchmark(reference, definition);
  const candidate = await measureBenchmark(optimized, definition);
  const verification = await verifyImplementations(reference, optimized, definition);
  if (!verification.passed || baseline.status !== "completed" || candidate.status !== "completed")
    throw Error(JSON.stringify({ verification, baseline: baseline.error, candidate: candidate.error }));
  const decision = compareBenchmarks(baseline, candidate, { verification, minimumImprovementPct: 10 });
  return { baseline, candidate, verification, decision, retainBaseline: decision.outcome !== "confirmed_improvement" };
}

async function run(work: Work) {
  const db = new ManagedDatabase(":memory:");
  try {
    db.exec(professorDevelopmentSchema);
    const repo = professorDevelopmentRepository(db);
    const projectIds = Array.from({ length: work.projects }, (_, i) => "project-" + i);
    const selected = projectIds.slice(0, work.scope);
    const inputs: string[] = [];
    for (let round = 0; round < work.rounds; round++) {
      for (const projectId of projectIds) {
        const bytes = projectId === selected[0] && work.largeReplyBytes || work.replyBytes;
        const originalBody = ("# " + projectId + " / " + round + "\r\n").padEnd(bytes, "Video throughput 24 fps.\r\n");
        inputs.push(digestBytes(new TextEncoder().encode(originalBody)));
        await withReviewTransaction(repo, async tx => {
          const d = await createDelegation(tx, { projectId, senderPrincipalId: "foreman", senderPrincipalKind: "foreman",
            recipientPrincipalId: "professor.research", recipientPrincipalKind: "professor", requestId: "report-" + round,
            body: "Check throughput", context: [{ kind: "video" }] }, at);
          await finishDelegation(tx, d.delegationId, { originalBody, evidence: [{ kind: "measurement", fps: 24 }] }, at);
        });
      }
    }
    const trace = { scan: new Map<string, ArchiveRead>(), indexed: new Map<string, ArchiveRead>() };
    const paths = { scan: archivePlan(db, "scan", trace.scan), indexed: archivePlan(db, "indexed", trace.indexed) };
    const inputDigest = hash({ work, inputs });
    const definition: BenchmarkDefinition = { projectId: "mao", repositoryId: "machine_agent_org", commit: baseCommit,
      environmentRevision: "sqlite-memory-v1", hostId: "development", workload: work.name, warmup, samples,
      iterations: 1, concurrency: 1, inputs: [{ inputDigest, selected }], timeoutMs: 60_000, scope: "end_to_end" };
    const captureTime = await bench(definition, plan => capture(paths[plan], selected, at)!.digest);
    const expected = capture(paths.scan, selected, at)!;
    if (JSON.stringify(expected) !== JSON.stringify(capture(db, selected, at))) throw Error("archive bytes changed");
    const body = (plan: Plan) => {
      const { sql, params } = trace[plan].get("delegation_bodies")!;
      const query = db.query<{project_id:string}>(sql);
      return { explain: db.query<{detail:string}>("EXPLAIN QUERY PLAN " + sql).all(...params).map(row => row.detail),
        rows: query.all(...params).length, read: () => query.all(...params).filter(r => selected.includes(r.project_id)).length };
    };
    const queries = { scan: body("scan"), indexed: body("indexed") };
    const bodyTime = await bench({ ...definition, scope: "micro" }, plan => queries[plan].read());
    return { work, inputDigest, archiveDigest: expected.digest, exportedRows: expected.rows.length,
      equivalent: true, queries: Object.fromEntries(plans.map(plan => [plan, { explain: queries[plan].explain, rows: queries[plan].rows }])),
      bodyTime, captureTime };
  } finally { db.close(); }
}

const results = [];
for (const workload of workloads) results.push(await run(workload));
const report = { createdAt: new Date().toISOString(), baseCommit, sourceDigests, results };
console.log(JSON.stringify({ ...report, reportDigest: hash(report) }, null, 2));
