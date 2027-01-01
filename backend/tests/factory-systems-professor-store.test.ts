import { expect, test } from "bun:test";
import { SqliteStore } from "../src/db";
import { AsyncBusinessStore } from "../src/async-db";
import { AsyncProviderStateDatabase } from "../src/state-database";
import { BunSqliteStateProvider } from "../src/storage-bun-sql";
import { professorDevelopmentRepository } from "../src/professor-development-store";

const entity = (id: string, payload: Record<string, unknown>, status = "active") => ({ id, status, payload });

test("sync Professor repository persists Factory Systems sandbox, topology, experiments, candidates and receipts", async () => {
  const store = new SqliteStore(":memory:", ":memory:");
  const repo = professorDevelopmentRepository(store.db);
  await repo.saveFactorySandbox(entity("sandbox:1", { projectId: "project:1", configDigest: "sha256:config" }));
  await repo.saveFactoryProductionUnit(entity("unit:1", { sandboxId: "sandbox:1", projectId: "project:1" }));
  await repo.saveFactoryProductionLine(entity("line:1", { sandboxId: "sandbox:1", projectId: "project:1" }));
  await repo.saveFactoryExperiment(entity("experiment:1", { sandboxId: "sandbox:1", projectId: "project:1", lineId: "line:1" }));
  await repo.saveFactoryProductionCandidate(entity("candidate:1", { sandboxId: "sandbox:1", projectId: "project:1", candidateDigest: "sha256:candidate" }));
  await repo.saveFactoryReceipt(entity("receipt:1", { projectId: "project:1", action: "factory.experiment", actorId: "professor.factory_systems", requestId: "request:1", outcome: "succeeded", payloadDigest: "sha256:result" }));
  await repo.saveFactoryEmergencyState(entity("line:1", { projectId: "project:1", targetKind: "line", targetId: "line:1", generation: 1 }));
  expect((await repo.get("factory_sandboxes", "sandbox:1"))?.payload.projectId).toBe("project:1");
  expect((await repo.list("factory_production_candidates", "project_id=?", ["project:1"])).length).toBe(1);
  expect((await repo.list("factory_receipts", "project_id=?", ["project:1"])).length).toBe(1);
  store.close();
});

test("async Professor repository persists Factory Systems records", async () => {
  const db = AsyncProviderStateDatabase.from(new BunSqliteStateProvider({ dsn: "sqlite://:memory:" }));
  const store = await AsyncBusinessStore.open(db);
  const repo = store.professorDevelopment;
  await repo.saveFactorySandbox(entity("sandbox:async", { projectId: "project:async", configDigest: "sha256:config" }));
  await repo.saveFactoryProductionCandidate(entity("candidate:async", { sandboxId: "sandbox:async", projectId: "project:async", candidateDigest: "sha256:candidate" }));
  expect((await repo.get("factory_sandboxes", "sandbox:async"))?.payload.projectId).toBe("project:async");
  expect((await repo.get("factory_production_candidates", "candidate:async"))?.payload.candidateDigest).toBe("sha256:candidate");
  await db.close();
});
