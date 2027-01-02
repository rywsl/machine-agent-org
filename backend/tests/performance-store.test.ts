import { expect, test } from "bun:test";
import { AsyncBusinessStore } from "../src/async-db";
import { SqliteStore } from "../src/db";
import { withReviewTransaction } from "../src/human-lock-context";
import { canonicalBytes, digestBytes } from "../src/legacy/foundation";
import { isBenchmarkRun, measureBenchmark } from "../src/performance-benchmark";
import { performanceHost } from "../src/performance-host";
import { performanceRecordDigest, savePerformanceRecord, type PerformanceRecord } from "../src/performance-store";
import {
  captureProfessorDevelopmentArchive, captureProfessorDevelopmentArchiveSync,
  restoreProfessorDevelopmentArchive, restoreProfessorDevelopmentArchiveSync,
  type ProfessorDevelopmentArchive,
} from "../src/professor-development-archive";
import type { ProfessorDevelopmentRepository } from "../src/professor-development-store";
import { AsyncProviderStateDatabase } from "../src/state-database";
import { BunSqliteStateProvider } from "../src/storage-bun-sql";

const at = "2027-01-02T12:30:00.000Z";
const record = (kind: string, fields: Partial<PerformanceRecord> = {}): PerformanceRecord => ({
  id: "perf." + kind, projectId: "project-a", kind, subjectId: "image.processing", requestId: "request",
  status: "completed", revision: 1, generation: 1, createdAt: at, updatedAt: at, ...fields,
});
const save = (repo: ProfessorDevelopmentRepository, data: PerformanceRecord) =>
  withReviewTransaction(repo, tx => savePerformanceRecord(tx, data));

async function database(mode: "sync" | "async") {
  const projects = ["project-a", "project-b"];
  if (mode === "sync") {
    const db = new SqliteStore(":memory:", ":memory:");
    return {
      repo: db.professorDevelopment,
      capture: async () => captureProfessorDevelopmentArchiveSync(db.db, projects, at)!,
      restore: async (archive: ProfessorDevelopmentArchive, map: Map<string, string>) => restoreProfessorDevelopmentArchiveSync(db.db, archive, map),
      close: async () => db.close(),
    };
  }
  const db = await AsyncBusinessStore.open(AsyncProviderStateDatabase.from(new BunSqliteStateProvider({ dsn: "sqlite://:memory:" })));
  return {
    repo: db.professorDevelopment,
    capture: async () => (await captureProfessorDevelopmentArchive(db.db, projects, at))!,
    restore: (archive: ProfessorDevelopmentArchive, map: Map<string, string>) => restoreProfessorDevelopmentArchive(db.db, archive, map, at),
    close: () => db.close(),
  };
}

for (const mode of ["sync", "async"] as const) {
  test(`performance records bind project, identity, revision, generation and canonical evidence on ${mode}`, async () => {
    const db = await database(mode);
    try {
      const input = record("run", { generation: 3, status: "running", digest: "forged", samples: [10, 20, 15], optional: undefined });
      const first = await save(db.repo, input);
      expect(first.digest).toMatch(/^sha256:[a-f0-9]{64}$/);
      expect(first.digest).toBe(performanceRecordDigest(input));
      expect(await save(db.repo, input)).toEqual(first);
      const read = await db.repo.get("performance_records", input.id);
      expect(read?.payload).toEqual(first);
      expect(read?.payload.digest).toBe(performanceRecordDigest(read!.payload));
      for (const change of [{ projectId: "other" }, { subjectId: "different" }, { kind: "budget" }]) {
        await expect(save(db.repo, { ...input, revision: 2, ...change })).rejects.toThrow("PERFORMANCE_RECORD_SCOPE_CONFLICT");
      }
      await expect(save(db.repo, { ...input, status: "completed" })).rejects.toThrow("PERFORMANCE_REVISION_CONFLICT");
      await expect(save(db.repo, { ...input, revision: 3 })).rejects.toThrow("PERFORMANCE_REVISION_CONFLICT");
      await expect(save(db.repo, { ...input, revision: 2, generation: 2 })).rejects.toThrow("PERFORMANCE_GENERATION_CONFLICT");
      await expect(save(db.repo, record("invalid", { throughput: Infinity }))).rejects.toThrow("PERFORMANCE_NONFINITE_VALUE");
      const complete = await save(db.repo, { ...input, status: "completed", revision: 2, generation: 4 });
      expect(complete.digest).not.toBe(first.digest);
      await save(db.repo, record("receipt", { runId: input.id, runDigest: complete.digest }));
      expect(await db.repo.list("performance_records", "project_id=? AND request_id=?", ["project-a", "request"])).toHaveLength(2);
      expect(await db.repo.list("performance_records", "project_id=? AND kind=? AND subject_id=?", ["project-a", "run", input.subjectId])).toHaveLength(1);
      await expect(withReviewTransaction(db.repo, async tx => {
        await savePerformanceRecord(tx, record("comparison"));
        await savePerformanceRecord(tx, { ...input, revision: 1 });
      })).rejects.toThrow();
      expect(await db.repo.get("performance_records", "perf.comparison")).toBeUndefined();
    } finally { await db.close(); }
  });

  test(`performance archive preserves scoped evidence, disables host variants and never resumes work on ${mode}`, async () => {
    const db = await database(mode);
    const restored = await database(mode);
    try {
      const frozen = ["topic", "benchmark", "baseline", "measurement", "budget", "candidate", "selection", "verification", "review", "receipt"];
      const runtime = performanceHost(db.repo, "project-a");
      const measurement = await measureBenchmark(runtime.implementations[0]!, {
        projectId: "project-a", workload: "real histogram", environmentRevision: runtime.environmentRevision,
        samples: 2, warmup: 0, iterations: 1, inputs: [[0, 1, 0, 255]],
      });
      expect(measurement.status).toBe("completed");
      for (const kind of frozen) await save(db.repo, record(kind, {
        ...(kind === "measurement" ? { measurement } : {}),
        evidenceDigest: "benchmark-evidence", artifactId: "project-a", samples: [1, 2], nested: { projectId: "project-a" },
      }));
      await save(db.repo, record("variant", {
        status: "approved", available: true, approvalStatus: "approved", compatible: true, generation: 9,
        variant: { approvalStatus: "approved", availability: true, hostId: "gpu-node", artifactDigest: "sha256:frozen" },
      }));
      await save(db.repo, record("compatibility", { status: "verified", compatible: true }));
      await save(db.repo, record("policy", { status: "active", primaryImplementationId: "perf.variant" }));
      await save(db.repo, record("run", { status: "running", leaseUntil: at, leaseToken: "lease-value" }));
      await save(db.repo, record("execution", { status: "running", effect: "external" }));
      await save(db.repo, record("unknown", { status: "unknown", effectId: "effect-1" }));
      await save(db.repo, record("artifact", {
        projectId: "project-b", apiKey: "key-value", privateKey: "private-value", token: "token-value", inputTokens: 240,
        cookie: "cookie-value", log: "stderr Bearer session-value or vault://secret/path and secret://reference",
      }));
      await save(db.repo, record("foreign", { projectId: "outside", description: "foreign evidence" }));
      const archive = await db.capture();
      expect(archive.rows.filter(row => row.table === "professor_subscriptions" &&
        String(row.columns.id).startsWith("subscription:perf:"))).toHaveLength(0);
      const serialized = JSON.stringify(archive);
      for (const secret of ["foreign evidence", "lease-value", "key-value", "private-value", "token-value", "cookie-value",
        "session-value", "vault://secret/path", "secret://reference"]) expect(serialized).not.toContain(secret);
      const exported = archive.rows.filter(row => row.table === "performance_records");
      expect(exported).toHaveLength(frozen.length + 7);
      const remap = new Map([["project-a", "target-a"], ["project-b", "target-b"]]);
      await restored.restore(archive, remap);
      await restored.restore(archive, remap);
      expect(await restored.repo.list("performance_records")).toHaveLength(exported.length);
      const get = async (kind: string) => (await restored.repo.get("performance_records", "perf." + kind))!.payload;
      const historical = (await get("measurement")).measurement;
      expect(isBenchmarkRun(historical)).toBe(true);
      expect(historical).toEqual(measurement);
      for (const kind of frozen) {
        const evidence = await get(kind);
        const source = await db.repo.get("performance_records", "perf." + kind);
        expect(evidence).toMatchObject({
          status: "completed", revision: 1, generation: 1, evidenceDigest: "benchmark-evidence", artifactId: "project-a",
          projectId: "target-a", nested: { projectId: "target-a" },
          archiveRestore: { originalDigest: source!.payload.digest, replayed: false },
        });
        expect(evidence.digest).toBe(performanceRecordDigest(evidence));
      }
      expect(await get("variant")).toMatchObject({
        status: "needs_revalidation", approvalStatus: "draft", generation: 10, available: false, compatible: false,
        variant: { approvalStatus: "draft", availability: false, hostId: "gpu-node", artifactDigest: "sha256:frozen" },
      });
      expect(await get("compatibility")).toMatchObject({ status: "needs_revalidation", compatible: false });
      expect(await get("policy")).toMatchObject({ status: "needs_revalidation", primaryImplementationId: "perf.variant" });
      expect(await get("execution")).toMatchObject({ status: "needs_reconcile", effect: "external", generation: 2 });
      expect(await get("unknown")).toMatchObject({ status: "unknown", effectId: "effect-1", generation: 2 });
      const run = await get("run");
      expect(run).toMatchObject({ status: "cancelled", generation: 2, archiveRestore: { originalStatus: "running", replayed: false } });
      expect(run.leaseToken).toBeUndefined();
      expect(run.leaseUntil).toBeUndefined();
      expect((await get("artifact")).inputTokens).toBe(240);
      expect(await restored.repo.list("professor_archive_rebind_tasks", "project_id=?", ["target-b"])).not.toHaveLength(0);
      const tampered = structuredClone(archive);
      tampered.rows.find(row => row.table === "performance_records")!.columns.project_id = "outside";
      const { digest: _old, ...base } = tampered;
      tampered.digest = digestBytes(canonicalBytes(base));
      await expect(restored.restore(tampered, remap)).rejects.toThrow("PERFORMANCE_ARCHIVE_INVALID");
    } finally {
      await db.close();
      await restored.close();
    }
  });
}
