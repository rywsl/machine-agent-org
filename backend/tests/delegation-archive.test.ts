import { expect, test } from "bun:test";
import { AsyncBusinessStore } from "../src/async-db";
import { SqliteStore } from "../src/db";
import { delegationCommand, dispatchDelegation } from "../src/delegation-service";
import { captureProfessorDevelopmentArchive, captureProfessorDevelopmentArchiveSync,
  restoreProfessorDevelopmentArchive, restoreProfessorDevelopmentArchiveSync } from "../src/professor-development-archive";
import { professorDevelopmentRepository } from "../src/professor-development-store";
import { ProfessorRuntime, ProfessorRuntimeWorker } from "../src/professor-runtime";
import { AsyncProviderStateDatabase } from "../src/state-database";
import { BunSqliteStateProvider } from "../src/storage-bun-sql";

const projectId = "video-source", destination = "video-destination";
const projects = new Map([["another-project", "other-target"], [projectId, destination]]);
const at = "2027-01-02T10:00:00.000Z";
const tables = ["delegations", "delegation_bodies", "delegation_replies", "delegation_relations",
  "delegation_context_snapshots", "delegation_evidence_refs", "delegation_receipts"];
const actor = (scope: string) => ({ role: "foreman" as const, principalId: "foreman", projectId: scope });

async function storage(mode: string) {
  if (mode === "async") {
    const db = AsyncProviderStateDatabase.from(new BunSqliteStateProvider({ dsn: "sqlite://:memory:" }));
    await AsyncBusinessStore.open(db);
    return { db, capture: () => captureProfessorDevelopmentArchive(db, [...projects.keys()], at),
      restore: (archive: unknown) => restoreProfessorDevelopmentArchive(db, archive, projects, at) };
  }
  const { db } = new SqliteStore(":memory:", ":memory:");
  return { db, capture: () => captureProfessorDevelopmentArchiveSync(db, [...projects.keys()], at),
    restore: (archive: unknown) => restoreProfessorDevelopmentArchiveSync(db, archive, projects) };
}

test("sync delegation archive preserves exact replies, lineage and scoped rebinds without replay", () => verifyRestore("sync"));
test("async delegation archive preserves exact replies, lineage and scoped rebinds without replay", () => verifyRestore("async"));

async function verifyRestore(mode: "sync" | "async") {
  const source = await storage(mode), target = await storage(mode);
  try {
    const repository = professorDevelopmentRepository(source.db);
    const runtime = new ProfessorRuntime(source.db);
    const input = { projectId, professorId: "professor.research", taskId: "video-1", task: projectId,
      permissionDigest: "fixture", effort: "high", executionSource: "foreman" as const };
    const foreign = await runtime.start({ ...input, projectId: "excluded", taskId: "foreign", task: "private-foreign-request" });
    const run = await runtime.start(input);
    const originalBody = "\n  " + projectId + "\r\n研究结果 🎞️  \n";
    const output = { recommendation: projectId, evidence: ["artifact://benchmarks/video"], notes: "Pipeline token=private-fixture" };
    const completed = await runtime.execute(run.id!, async () => ({ originalBody, output, artifacts: output.evidence }));
    expect(completed.status).toBe("completed");
    const delegationId = completed.delegationId!;
    const original = await delegationCommand(repository, actor(projectId), "delegation.reply", { projectId, delegationId });
    expect(original.body).toBe(originalBody);
    const replyId = original.reply.replyId;
    const pending = (await delegationCommand(repository, actor(projectId), "delegation.create", {
      projectId, requestId: "video-2", recipientPrincipalId: "professor.factory_systems", body: projectId,
      dependencies: [{ delegationId, replyId, relation: "research_basis" }],
    })).delegation;
    // Simulate metadata imported before the command service screened credentials.
    await repository.save("delegation_evidence_refs", {
      id: "legacy-evidence", status: "recorded", revision: 1,
      payload: { projectId, delegationId, notes: "See vault://private/legacy", accessToken: "hidden-value" },
    }, { project_id: projectId, delegation_id: delegationId });
    const archive = (await source.capture())!;
    expect(archive.rows.map(row => row.table)).toEqual(expect.arrayContaining(tables));
    const serialized = JSON.stringify(archive);
    for (const excluded of [foreign.id!, foreign.delegationId!, "private-foreign-request", "vault://private/legacy", "hidden-value", "private-fixture"])
      expect(serialized).not.toContain(excluded);
    const result = await target.restore(archive);
    const rebound = result.rebindTasks.filter(task => task.path.includes("legacy-evidence"));
    expect(rebound).toHaveLength(2);
    for (const task of rebound) {
      expect(await target.db.query("SELECT project_id, state FROM professor_archive_rebind_tasks WHERE id=?").get(task.id))
        .toMatchObject({ project_id: destination, state: "pending" });
    }
    await target.restore(archive);
    const restored = professorDevelopmentRepository(target.db);
    for (const table of tables) {
      const rows = archive.rows.filter(row => row.table === table);
      const history = await restored.list(table, "project_id=?", [destination]);
      expect(history).toHaveLength(rows.length);
      for (const row of rows) {
        const previous = JSON.parse(String(row.columns.payload));
        const current = history.find(item => item.id === row.columns.id)!;
        expect(current.revision).toBe(row.columns.revision);
        expect(current.payload.projectId).toBe(destination);
        if (table !== "delegations" || current.id !== pending.delegationId)
          expect(current.payload).toEqual({ ...previous, projectId: destination });
      }
    }
    const read = (op: string, fields: Record<string, unknown> = {}) =>
      delegationCommand(restored, actor(destination), op, { projectId: destination, delegationId, ...fields });
    const historical = await read("delegation.reply", { replyId });
    expect(historical.body).toBe(originalBody);
    expect(historical.bodyDigest).toBe(original.bodyDigest);
    expect(historical.structuredResult).toEqual({ ...output, notes: "Pipeline token=[redacted]" });
    expect(historical.reply.replyId).toBe(replyId);
    expect((await read("delegation.get", { delegationId: pending.delegationId })).body).toBe(projectId);
    expect((await read("delegation.lineage", { delegationId: pending.delegationId })).items)
      .toMatchObject([{ upstreamDelegationId: delegationId, replyId, relation: "research_basis" }]);
    expect((await read("delegation.receipt", { receiptId: historical.reply.receiptId })).receipt)
      .toMatchObject({ projectId: destination, replyId, delegationId, sourceReceiptId: completed.receiptId });
    expect((await read("delegation.context")).items).toContainEqual(expect.objectContaining({ replyId }));
    expect((await read("delegation.evidence")).items).toContainEqual(expect.objectContaining({ replyId, value: output.evidence[0] }));
    expect((await restored.get("delegations", pending.delegationId))?.payload).toMatchObject({
      status: "cancelled", archiveRestore: { originalStatus: "queued", replayed: false },
    });
    let executions = 0;
    const destinationRuntime = new ProfessorRuntime(target.db);
    const worker = new ProfessorRuntimeWorker(destinationRuntime, { executor: async () => {
      executions++;
      return { output: {} };
    } });
    expect(await worker.recover()).toEqual([]);
    await dispatchDelegation(restored, pending.delegationId, destinationRuntime, worker);
    await dispatchDelegation(restored, delegationId, destinationRuntime, worker);
    await worker.drain();
    expect(await destinationRuntime.list()).toHaveLength(1);
    expect((await worker.dispatch(run.id!)).status).toBe("cancelled");
    expect(executions).toBe(0);
    expect((await destinationRuntime.get(run.id!))?.task).toBe(projectId);
  } finally {
    await source.db.close();
    await target.db.close();
  }
}
