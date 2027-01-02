import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { archivePlan, type ArchiveRead } from "../../tools/mao-archive-plan";
import { createDelegation, finishDelegation } from "../src/delegation-service";
import { withReviewTransaction } from "../src/human-lock-context";
import { canonicalBytes, digestBytes } from "../src/legacy/foundation";
import { isBenchmarkRun } from "../src/performance-benchmark";
import { savePerformanceRecord } from "../src/performance-store";
import { captureProfessorDevelopmentArchive, captureProfessorDevelopmentArchiveSync } from "../src/professor-development-archive";
import { professorDevelopmentRepository, professorDevelopmentSchema } from "../src/professor-development-store";
import { ManagedDatabase } from "../src/sqlite";
import { AsyncProviderStateDatabase } from "../src/state-database";
import { BunSqliteStateProvider } from "../src/storage-bun-sql";

const at = "2027-01-02T10:00:00.000Z";
test("sync MAO archive limits SQL materialization without changing a byte", () => verifyScope("sync"));
test("async MAO archive limits SQL materialization without changing a byte", () => verifyScope("async"));

async function verifyScope(mode: "sync" | "async") {
  const db = mode === "sync" ? new ManagedDatabase(":memory:") :
    AsyncProviderStateDatabase.from(new BunSqliteStateProvider({ dsn: "sqlite://:memory:" }));
  try {
    for (const sql of professorDevelopmentSchema.split(";")) if (sql.trim()) await db.exec(sql);
    const repo = professorDevelopmentRepository(db);
    const special = "研发 ? ' OR 1=1 --";
    for (const [i, projectId] of ["other", special, "project", special, "other"].entries()) {
      const id = "test-" + i;
      await withReviewTransaction(repo, async tx => {
        const entry = await createDelegation(tx, { projectId, senderPrincipalId: "foreman", senderPrincipalKind: "foreman",
          recipientPrincipalId: "professor.research", recipientPrincipalKind: "professor", requestId: id, body: "Inspect" }, at);
        await finishDelegation(tx, entry.delegationId, { originalBody: "视频\r\n".repeat(512) + projectId }, at);
        await savePerformanceRecord(tx, { projectId, id, kind: "benchmark", subjectId: "render", requestId: id,
          status: "completed", revision: 1, generation: 1, createdAt: at, updatedAt: at, credential: "never-export" });
      });
    }
    // SQL filtering cannot authorize a mismatched payload.
    await repo.save("delegation_bodies", { id: "wrong-project", payload: { projectId: "other", body: "private" } },
      { project_id: special, delegation_id: "foreign" });
    for (const ids of [[special], ["project", special, special], [], ["missing"], ["other", special, "project"]]) {
      const trace = new Map<string, ArchiveRead>();
      const read = (plan: "scan" | "indexed") => db instanceof ManagedDatabase
        ? captureProfessorDevelopmentArchiveSync(archivePlan(db, plan, trace), ids, at)
        : captureProfessorDevelopmentArchive(archivePlan(db, plan, trace), ids, at);
      const scan = await read("scan");
      const indexed = await read("indexed");
      expect(JSON.stringify(indexed)).toBe(JSON.stringify(scan));
      if (!ids.includes(special)) { expect(indexed).toBeUndefined(); continue; }
      expect(indexed!.rows.filter(row => row.table === "performance_records")).toHaveLength(
        ids.includes("other") ? 5 : ids.includes("project") ? 3 : 2);
      expect(JSON.stringify(indexed)).not.toContain("never-export");
      expect(JSON.stringify(indexed)).not.toContain("private");
      for (const table of ["delegation_bodies", "performance_records"]) {
        const { sql, params } = trace.get(table)!;
        expect(sql).not.toContain(special);
        const rows = await db.query<{project_id:string}>(sql).all(...params);
        expect(rows.length).toBeGreaterThan(0);
        expect(rows.every(row => ids.includes(row.project_id))).toBe(true);
        const plan = await db.query<{detail:string}>("EXPLAIN QUERY PLAN " + sql).all(...params);
        expect(plan.map(row => row.detail).join(" ")).toContain("COVERING INDEX");
        expect(plan.map(row => row.detail).join(" ")).not.toContain("TEMP B-TREE FOR ORDER BY");
      }
    }
  } finally { await db.close(); }
}

test("recorded MAO benchmark binds raw samples and retains the baseline when local speed does not carry through", () => {
  const { reportDigest, ...report } = JSON.parse(readFileSync(new URL("../../examples/performance/mao-benchmark.json", import.meta.url), "utf8"));
  expect(digestBytes(canonicalBytes(report))).toBe(reportDigest);
  const outcomes = new Map<string,string>();
  for (const result of report.results) {
    for (const timing of [result.bodyTime, result.captureTime]) {
      expect(isBenchmarkRun(timing.baseline)).toBe(true);
      expect(isBenchmarkRun(timing.candidate)).toBe(true);
      expect(timing.verification.passed).toBe(true);
      expect(timing.baseline.outputDigest).toBe(timing.candidate.outputDigest);
      expect(timing.decision.verificationDigest).toBe(timing.verification.digest);
    }
    if (result.work.name === "large-selected-report") {
      expect(result.bodyTime.decision.improvementPct).toBeGreaterThan(10);
      expect(result.captureTime.retainBaseline).toBe(true);
      expect(result.captureTime.decision.reasons.length).toBeGreaterThan(0);
    }
    outcomes.set(result.work.name, result.captureTime.decision.outcome);
  }
  expect(outcomes.get("select-one")).toBe("confirmed_improvement");
  expect(outcomes.has("large-selected-report")).toBe(true);
});
