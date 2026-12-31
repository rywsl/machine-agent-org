import { describe, expect, test } from "bun:test";
import { SqliteStore } from "../src/db";
import { AsyncBusinessStore } from "../src/async-db";
import { AsyncProviderStateDatabase } from "../src/state-database";
import { BunSqliteStateProvider } from "../src/storage-bun-sql";
import { professorDevelopmentRepository } from "../src/professor-development-store";
import { captureProfessorDevelopmentArchiveSync, restoreProfessorDevelopmentArchiveSync, captureProfessorDevelopmentArchive, restoreProfessorDevelopmentArchive, PROFESSOR_DEVELOPMENT_ARCHIVE_LEGACY_SCHEMA } from "../src/professor-development-archive";
import { canonicalBytes, digestBytes } from "../src/legacy/foundation";

const entity = (id: string, payload: Record<string, unknown>, status = "active") => ({ id, status, payload });

describe("Professor development persistence", () => {
  test("sync store creates additive tables and persists every supported table shape", async () => {
    const store = new SqliteStore(":memory:", ":memory:");
    const repo = store.professorDevelopment;
    await repo.saveProfessorAgent(entity("prof-1", { scope: "platform", name: "Architect" }));
    await repo.saveProfessorGroup(entity("group-1", { scope: "platform", name: "Architecture" }));
    await repo.saveProfessorGrant(entity("grant-1", { professorId: "prof-1", capabilities: ["read"] }));
    await repo.saveProfessorPromptRevision(entity("prompt-1", { scope: "global", digest: "d1", text: "rules" }));
    await repo.saveProfessorRun(entity("run-1", { professorId: "prof-1", input: "research" }));
    await repo.saveProfessorRunEvent(entity("run-event-1", { runId: "run-1", eventType: "queued" }));
    await repo.saveProfessorMessage(entity("msg-1", { senderId: "prof-1", recipientId: "prof-2", body: "hello" }));
    await repo.saveProfessorSkill(entity("skill-1", { scope: "personal", ownerProfessorId: "prof-1", name: "testing" }));
    await repo.saveProfessorSkillVersion(entity("skill-version-1", { skillId: "skill-1", version: "1", contentDigest: "sha256:test", provenance: { sourceDigest: "sha256:source" } }));
    await repo.saveProfessorSkillTrash(entity("skill-trash-1", { skillId: "skill-1", actorId: "prof-1", restoreStatus: "draft" }));
    await repo.saveProfessorSkillReview(entity("skill-review-1", { skillId: "skill-1", versionId: "skill-version-1", reviewerId: "prof-2", decision: "approved", receiptId: "receipt-1" }));
    await repo.saveProfessorSkillDependency(entity("skill-dep-1", { skillId: "skill-1", dependency: "cursor-team-kit", status: "unverified" }));
    await repo.saveProfessorSkillBinding(entity("binding-1", { professorId: "prof-1", skillId: "skill-1" }));
    await repo.saveWorkItem(entity("wi-1", { projectId: "project-1", type: "epic", title: "Build" }, "suspend"));
    await repo.saveWorkItemEvent(entity("event-1", { workItemId: "wi-1", eventType: "created" }));
    await repo.saveSubscription(entity("sub-1", { professorId: "prof-1", projectId: "project-1", labels: ["architecture"] }));
    await repo.saveClaim(entity("claim-1", { workItemId: "wi-1", subscriptionId: "sub-1", claimKey: "wi-1:prof-1" }));
    await repo.saveRepository(entity("repo-1", { projectId: "project-1", provider: "github", purpose: "main" }));
    await repo.saveEnvironment(entity("env-1", { projectId: "project-1", kind: "development" }, "declared"));
    await repo.saveActionDefinition(entity("act-1", { projectId: "project-1", environment: "development", steps: [] }));
    await repo.saveActionRun(entity("action-run-1", { projectId: "project-1", definitionId: "act-1", environment: "development" }, "queued"));
    await repo.saveExpertMeeting(entity("meeting-1", { projectId: "project-1", workItemId: "wi-1" }));
    await repo.saveExpertMeetingFork(entity("fork-1", { meetingId: "meeting-1", professorId: "prof-1", forkDigest: "fork-d1" }));

    expect((await repo.get("professor_agents", "prof-1"))?.payload.name).toBe("Architect");
    expect((await repo.list("development_work_items", "project_id=?", ["project-1"])).length).toBe(1);
    expect((await repo.get("mao_action_runs", "action-run-1"))?.status).toBe("queued");
    expect((await repo.list("professor_skill_bindings", "professor_id=?", ["prof-1"])).length).toBe(1);
    expect((await repo.list("professor_skill_versions", "skill_id=?", ["skill-1"])).length).toBe(1);
    expect((await repo.list("professor_skill_trash", "skill_id=?", ["skill-1"])).length).toBe(1);
    expect((await repo.list("professor_skill_reviews", "skill_id=?", ["skill-1"])).length).toBe(1);
    expect((await repo.list("professor_skill_dependencies", "skill_id=?", ["skill-1"])).length).toBe(1);
    expect((await repo.list("development_work_item_events", "work_item_id=?", ["wi-1"])).length).toBe(1);
    expect((await repo.list("expert_meeting_forks", "meeting_id=?", ["meeting-1"])).length).toBe(1);
  });

  test("async store uses the Promise-only database path for every supported table shape", async () => {
    const db = AsyncProviderStateDatabase.from(new BunSqliteStateProvider({ dsn: "sqlite://:memory:" }));
    const store = await AsyncBusinessStore.open(db);
    const repo = store.professorDevelopment;
    await repo.saveProfessorAgent(entity("async-prof-1", { scope: "platform", name: "Researcher" }));
    await repo.saveProfessorGroup(entity("async-group-1", { scope: "platform" }));
    await repo.saveProfessorGrant(entity("async-grant-1", { professorId: "async-prof-1" }));
    await repo.saveProfessorPromptRevision(entity("async-prompt-1", { scope: "global", digest: "d" }));
    await repo.saveProfessorRun(entity("async-run-1", { professorId: "async-prof-1" }));
    await repo.saveProfessorRunEvent(entity("async-run-event-1", { runId: "async-run-1", eventType: "queued" }));
    await repo.saveProfessorMessage(entity("async-msg-1", { senderId: "async-prof-1", recipientId: "async-prof-2" }));
    await repo.saveProfessorSkill(entity("async-skill-1", { scope: "personal", ownerProfessorId: "async-prof-1" }));
    await repo.saveProfessorSkillBinding(entity("async-binding-1", { professorId: "async-prof-1", skillId: "async-skill-1" }));
    await repo.saveWorkItem(entity("async-wi-1", { projectId: "async-project", type: "task" }));
    await repo.saveWorkItemEvent(entity("async-event-1", { workItemId: "async-wi-1", eventType: "created" }));
    await repo.saveSubscription(entity("async-sub-1", { professorId: "async-prof-1", projectId: "async-project" }));
    await repo.saveClaim(entity("async-claim-1", { workItemId: "async-wi-1", subscriptionId: "async-sub-1", claimKey: "async-claim" }));
    await repo.saveRepository(entity("async-repo-1", { projectId: "async-project", provider: "gitlab", purpose: "main" }));
    await repo.saveEnvironment(entity("async-env-1", { projectId: "async-project", kind: "development" }));
    await repo.saveActionDefinition(entity("async-action-1", { projectId: "async-project", environment: "development" }));
    await repo.saveActionRun(entity("async-action-run-1", { projectId: "async-project", definitionId: "async-action-1", environment: "development" }));
    await repo.saveExpertMeeting(entity("async-meeting-1", { projectId: "async-project" }));
    await repo.saveExpertMeetingFork(entity("async-fork-1", { meetingId: "async-meeting-1", professorId: "async-prof-1", forkDigest: "d" }));
    expect((await repo.get("professor_agents", "async-prof-1"))?.payload.name).toBe("Researcher");
    expect((await repo.list("expert_meeting_forks", "meeting_id=?", ["async-meeting-1"])).length).toBe(1);
    await db.close();
  });

  test("repository rejects unknown table names and composite-key get/remove", async () => {
    const store = new SqliteStore(":memory:", ":memory:");
    await expect(store.professorDevelopment.list("not_a_table")).rejects.toThrow("PROFESSOR_DEVELOPMENT_TABLE_INVALID");
    await expect(store.professorDevelopment.get("professor_skill_bindings", "binding-1")).rejects.toThrow("COMPOSITE_KEY_REQUIRED");
  });

  test("development archive redacts credentials, validates its digest and remaps project IDs", async () => {
    const source = new SqliteStore(":memory:", ":memory:");
    await source.professorDevelopment.saveProfessorAgent(entity("prof-archive", { scope: "platform", apiToken: "do-not-export" }));
    await source.professorDevelopment.saveWorkItem(entity("wi-archive", { projectId: "project-source", type: "task" }));
    await source.professorDevelopment.saveRepositoryAuth(entity("auth-archive", {
      repositoryId: "repo-archive", vaultRef: "vault://git/token", authKind: "oauth2", refreshSecret: "do-not-export",
    }));
    const archive = captureProfessorDevelopmentArchiveSync(source.db, ["project-source"], "2026-12-31T00:00:00.000Z");
    expect(archive).toBeDefined();
    expect(JSON.stringify(archive)).not.toContain("do-not-export");
    expect(archive?.requiredCredentialRebinds.some(path => path.includes("vault_ref"))).toBe(true);
    const target = new SqliteStore(":memory:", ":memory:");
    const restored = restoreProfessorDevelopmentArchiveSync(target.db, archive, new Map([["project-source", "project-target"]]));
    expect(restored.restored).toBeGreaterThan(0);
    expect((target.db.query<{ project_id: string }>("SELECT project_id FROM development_work_items WHERE id=?").get("wi-archive"))?.project_id).toBe("project-target");
    expect(() => restoreProfessorDevelopmentArchiveSync(target.db, { ...archive!, digest: "sha256:" + "0".repeat(64) }, new Map())).toThrow("digest mismatch");
  });

  test("async archive capture and restore share the same contract", async () => {
    const sourceDb = AsyncProviderStateDatabase.from(new BunSqliteStateProvider({ dsn: "sqlite://:memory:" }));
    const source = await AsyncBusinessStore.open(sourceDb);
    await source.professorDevelopment.saveWorkItem(entity("async-wi-archive", { projectId: "async-project-source", type: "task" }));
    const archive = await captureProfessorDevelopmentArchive(source.db, ["async-project-source"], "2026-12-31T00:00:00.000Z");
    const targetDb = AsyncProviderStateDatabase.from(new BunSqliteStateProvider({ dsn: "sqlite://:memory:" }));
    const target = await AsyncBusinessStore.open(targetDb);
    const restored = await restoreProfessorDevelopmentArchive(target.db, archive, new Map([["async-project-source", "async-project-target"]]), "2026-12-31T00:00:00.000Z");
    expect(restored.restored).toBe(1);
    expect((await target.db.query<{ project_id: string }>("SELECT project_id FROM development_work_items WHERE id=?").get("async-wi-archive"))?.project_id).toBe("async-project-target");
    await sourceDb.close();
    await targetDb.close();
  });

  test("archive v2 captures operational proof tables and creates durable rebind tasks", async () => {
    const source = new SqliteStore(":memory:", ":memory:");
    await source.professorDevelopment.savePerceptionStructure(entity("perception-1", { projectId: "project-source", machineId: "machine-1", sourceGeneration: "g1", schemaVersion: "1", structureRevisionId: "r1", structureDigest: "sd", labels: { app: "video" }, captureReceipt: "receipt-1" }));
    await source.professorDevelopment.saveHumanActionBlocker(entity("blocker-1", { projectId: "project-source", resourceKind: "payment", messageDigest: "md", state: "pending" }));
    await source.professorDevelopment.saveGitProviderSession(entity("session-1", { projectId: "project-source", provider: "github", stateHash: "state", verifierRef: "vault://verifier" }));
    const archive = captureProfessorDevelopmentArchiveSync(source.db, ["project-source"], "2026-12-31T00:00:00.000Z");
    expect(archive?.schema).toBe("mao.professor-development/2");
    expect(archive?.rows.some(row => row.table === "operator_perception_structures")).toBe(true);
    expect(JSON.stringify(archive)).not.toContain("vault://verifier");
    const target = new SqliteStore(":memory:", ":memory:");
    const restored = restoreProfessorDevelopmentArchiveSync(target.db, archive, new Map([["project-source", "project-target"]]));
    expect(restored.rebindTasks.length).toBeGreaterThan(0);
    expect(target.db.query("SELECT COUNT(*) AS count FROM professor_archive_rebind_tasks").get() as { count: number }).toMatchObject({ count: restored.rebindTasks.length });
  });

  test("archive v1 remains importable and is upgraded during restore", () => {
    const source = new SqliteStore(":memory:", ":memory:");
    const rows = [{ table: "development_work_items", columns: { id: "legacy-wi", project_id: "legacy-project", parent_id: null, item_type: "task", status: "suspend", revision: 1, payload: "{}", created_at: "2026-12-31T00:00:00.000Z", updated_at: "2026-12-31T00:00:00.000Z" } }];
    const base = { schema: PROFESSOR_DEVELOPMENT_ARCHIVE_LEGACY_SCHEMA, exportedAt: "2026-12-31T00:00:00.000Z", projectIds: ["legacy-project"], rows, requiredCredentialRebinds: [] };
    const archive = { ...base, digest: digestBytes(canonicalBytes(base)) };
    const restored = restoreProfessorDevelopmentArchiveSync(source.db, archive, new Map([["legacy-project", "new-project"]]));
    expect(restored.restored).toBe(1);
    expect((source.db.query<{ project_id: string }>("SELECT project_id FROM development_work_items WHERE id=?").get("legacy-wi"))?.project_id).toBe("new-project");
  });
});
