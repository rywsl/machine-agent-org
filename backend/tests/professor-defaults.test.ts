import { describe, expect, test } from "bun:test";
import { SqliteStore } from "../src/db";
import { AsyncBusinessStore } from "../src/async-db";
import { AsyncProviderStateDatabase } from "../src/state-database";
import { BunSqliteStateProvider } from "../src/storage-bun-sql";
import { canonicalDefaultProfessorId, defaultProfessorCatalog, defaultProfessorIdAliases, seedDefaultProfessorsAsync, seedDefaultProfessorsSync } from "../src/professor-defaults";
import { defaultProfessorPromptIds, staticProfessorPromptBody, staticProfessorPromptVersion } from "../src/professor-prompt-catalog";
import { defaultProfessorToolIds, professorDelegationToolIds, validateProfessorToolBinding, type ProfessorToolBinding } from "../src/professor-catalog";
import { summarizeProfessorTools } from "../src/professor-capability-pack";
import { FakeClock } from "../src/legacy/foundation";
import { locales, type Locale } from "../../shared/locales";
import { ProfessorRuntime } from "../src/professor-runtime";
import { ProfessorDevelopmentRepository } from "../src/professor-development-store";

const at = "2027-01-01T00:00:00.000Z";
const fixedClock = new FakeClock(new Date(at));

function expectedIds() {
  return defaultProfessorCatalog.map(item => item.id);
}

describe("default Professor catalog seed", () => {
  test("mailbox defaults are shared across present and future Professor kinds with fixed permissions", () => {
    const store = new SqliteStore(":memory:", ":memory:");
    seedDefaultProfessorsSync(store.db, fixedClock);
    const ids = ["delegation.inbox", "delegation.outbox", "delegation.search", "delegation.get",
      "delegation.reply", "delegation.lineage", "delegation.context", "delegation.evidence",
      "delegation.followup", "delegation.history", "delegation.create", "delegation.receipt"];
    expect(professorDelegationToolIds).toEqual(ids);
    for (const kind of ["custom", "future_kind"]) {
      const tools = defaultProfessorToolIds(kind);
      for (const id of ids) expect(tools).toContain(id);
    }
    for (const professor of defaultProfessorCatalog) {
      const bindings = store.db.query<{ payload: string }>("SELECT payload FROM professor_tool_bindings WHERE professor_id=?").all(professor.id)
        .map(row => JSON.parse(row.payload) as ProfessorToolBinding);
      const entries = summarizeProfessorTools(bindings).entries.filter(entry => entry.toolId.startsWith("delegation."));
      expect(entries.map(item => item.toolId)).toEqual([...ids].sort());
      for (const entry of entries) {
        expect(entry.enabled).toBe(true);
        expect(entry.effect).toBe(["delegation.followup", "delegation.create"].includes(entry.toolId) ? "execute" : "read");
        expect(entry.summary).not.toBe("Authorized Professor capability.");
        expect(entry.receiptContract).toBe("durable-receipt");
      }
      const read = bindings.find(binding => binding.toolId === "delegation.reply")!;
      expect(() => validateProfessorToolBinding({ ...read, permission: "write" })).toThrow("PROFESSOR_TOOL_PERMISSION_INVALID");
    }
  });

  for (const provider of ["sync", "async"] as const) {
    test(`${provider} Perf seed pins localized identities and preserves project governance edits`, async () => {
      const db = provider === "sync" ? new SqliteStore(":memory:", ":memory:").db
        : (await AsyncBusinessStore.open(AsyncProviderStateDatabase.from(new BunSqliteStateProvider({ dsn: "sqlite://:memory:" })))).db;
      const seed = () => provider === "sync"
        ? seedDefaultProfessorsSync(db as SqliteStore["db"], fixedClock)
        : seedDefaultProfessorsAsync(db as AsyncBusinessStore["db"], fixedClock);
      const repository = new ProfessorDevelopmentRepository(db);
      const professorId = "professor.perf";
      let locale: Locale = "zh-CN";
      const runtime = new ProfessorRuntime(db, { promptLocale: () => locale });
      try {
        await seed();
        const agent = (await repository.get("professor_agents", professorId))!;
        expect(agent.payload).toMatchObject({ kind: "perf", scope: "platform", status: "active", name: "Performance Optimization Professor",
          localizedNames: { "zh-CN": "性能优化教授" }, groupIds: ["professor-group.perf"], subagentsEnabled: true });
        const group = (await repository.get("professor_groups", "professor-group.perf"))!;
        expect(group.payload.professorIds).toEqual([professorId]);
        const rules = await repository.list("professor_subscriptions", "group_id=?", [group.id]);
        expect(rules.flatMap(rule => rule.payload.labels).sort()).toEqual(["perf", "performance", "性能优化"].sort());
        expect(rules.every(rule => rule.payload.enabled === false && rule.status === "disabled")).toBe(true);
        const audit = (await repository.get("professor_audit_events", "audit:prompt:professor.perf:1"))!;
        const initial = (await repository.get("professor_prompt_revisions", "prompt:professor.perf:1"))!;
        expect(audit.payload.promptDigest).toBe(initial.payload.digest);
        expect(Object.keys(audit.payload.translationDigests as object).sort()).toEqual([...locales].sort());
        const digests = new Set<string>();
        const runs = [];
        for (locale of locales) {
          const run = await runtime.start({ professorId, task: "Check baseline", permissionDigest: "p", effort: "high" });
          expect(run.prompt).toBe(staticProfessorPromptBody(professorId, locale));
          expect(run.snapshot.promptLocale).toBe(locale);
          expect(run.snapshot.promptLayerIds).toEqual([initial.id]);
          digests.add(run.snapshot.promptDigest);
          runs.push(run);
        }
        expect(digests.size).toBe(locales.length);
        const [zh] = runs;
        expect((await runtime.get(zh.id!))!.prompt).toBe(staticProfessorPromptBody(professorId, "zh-CN"));
        await repository.saveProfessorAgent({ ...agent, payload: { ...agent.payload, effort: "medium", subagentsEnabled: false } });
        const grant = (await repository.get("professor_grants", "grant:professor.perf:1"))!;
        await repository.saveProfessorGrant({ ...grant, payload: { ...grant.payload, capabilities: ["project.read"] } });
        const tool = (await repository.list("professor_tool_bindings", "professor_id=? AND tool_id=?", [professorId, "perf.execute"]))[0];
        await repository.saveProfessorToolBinding({ ...tool, status: "disabled", payload: { ...tool.payload, enabled: false } });
        const skill = (await repository.list("professor_skill_bindings", "professor_id=? AND skill_id=?", [professorId, "mao.skill.perf.cpu"]))[0];
        await repository.saveProfessorSkillBinding({ ...skill, payload: { ...skill.payload, enabled: false, hiddenByProfessor: true } });
        await repository.saveSubscription({ ...rules[0], status: "active", payload: { ...rules[0].payload, enabled: true } });
        await seed();
        expect((await repository.get("professor_prompt_revisions", initial.id))!.payload).toEqual(initial.payload);
        expect((await repository.get("professor_agents", professorId))!.payload).toMatchObject({ effort: "medium", subagentsEnabled: false });
        expect((await repository.get("professor_grants", grant.id))!.payload.capabilities).toEqual(["project.read"]);
        expect((await repository.get("professor_subscriptions", rules[0].id))!.payload.enabled).toBe(true);
        expect((await repository.list("professor_tool_bindings", "professor_id=? AND tool_id=?", [professorId, "perf.execute"]))[0].payload.enabled).toBe(false);
        expect((await repository.list("professor_skill_bindings", "professor_id=? AND skill_id=?", [professorId, "mao.skill.perf.cpu"]))[0].payload.hiddenByProfessor).toBe(true);
      } finally { await db.close(); }
    });

    test(`${provider} mailbox upgrade preserves disabled tools, revoked grants and edited expert groups`, async () => {
      const db = provider === "sync" ? new SqliteStore(":memory:", ":memory:").db
        : (await AsyncBusinessStore.open(AsyncProviderStateDatabase.from(new BunSqliteStateProvider({ dsn: "sqlite://:memory:" })))).db;
      const seed = () => provider === "sync"
        ? seedDefaultProfessorsSync(db as SqliteStore["db"], fixedClock)
        : seedDefaultProfessorsAsync(db as AsyncBusinessStore["db"], fixedClock);
      const id = "professor.custom";
      const custom = { id, kind: "custom", scope: "project", projectId: "proj", effort: "max", status: "active" };
      await db.query("INSERT INTO professor_agents (id,scope,project_id,status,revision,payload,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)").run(id, custom.scope, custom.projectId, custom.status, 4, JSON.stringify(custom), at, at);
      await seed();
      const expertId = "professor-group.expert_review";
      const group = async () => JSON.parse((await db.query<{ payload: string }>("SELECT payload FROM professor_groups WHERE id=?").get(expertId))!.payload);
      expect((await group()).professorIds).toEqual(["professor.chief_architect", "professor.product_documentation", "professor.backend_developer", "professor.qa_verification"]);
      await db.query("UPDATE professor_groups SET payload=? WHERE id=?").run(JSON.stringify({ professorIds: [id] }), expertId);
      const grant = await db.query<{ payload: string }>("SELECT payload FROM professor_grants WHERE professor_id=?").get(id);
      expect(JSON.parse(grant!.payload)).toMatchObject({ projectIds: ["proj"], capabilities: ["professor.message", "project.read"], productionRead: false, productionWrite: false });
      for (const professorId of [id, "professor.research"]) {
        await db.query("DELETE FROM professor_grants WHERE professor_id=?").run(professorId);
        await db.query("DELETE FROM professor_tool_bindings WHERE professor_id=? AND tool_id=?").run(professorId, "delegation.context");
        await db.query("UPDATE professor_tool_bindings SET revision=5,status='disabled',payload=? WHERE professor_id=? AND tool_id=?").run(JSON.stringify({ professorId, toolId: "delegation.reply", enabled: false, revision: 5 }), professorId, "delegation.reply");
      }
      await seed();
      await seed();
      for (const professorId of [id, "professor.research"]) {
        const rows = await db.query<{ tool_id: string; payload: string }>("SELECT tool_id,payload FROM professor_tool_bindings WHERE professor_id=?").all(professorId);
        expect(rows.filter(row => row.tool_id.startsWith("delegation."))).toHaveLength(professorDelegationToolIds.length);
        expect(JSON.parse(rows.find(row => row.tool_id === "delegation.reply")!.payload)).toMatchObject({ enabled: false, revision: 5 });
        expect(await db.query("SELECT id FROM professor_grants WHERE professor_id=?").all(professorId)).toHaveLength(0);
      }
      expect((await group()).professorIds).toEqual([id]);
      expect(await db.query("SELECT revision,payload FROM professor_agents WHERE id=?").get(id)).toMatchObject({ revision: 4, payload: JSON.stringify(custom) });
    });
  }

  test("loads all default Professor prompt bodies from the static prompt catalog", () => {
    expect(defaultProfessorPromptIds).toHaveLength(defaultProfessorCatalog.length);
    for (const definition of defaultProfessorCatalog) {
      expect(staticProfessorPromptBody(definition.id, "en-US")).toBe(definition.prompt);
      expect(staticProfessorPromptVersion(definition.id)).toBe("1.0.0");
    }
  });

  test("uses underscore identifiers and canonicalizes legacy aliases", () => {
    expect(defaultProfessorCatalog.map(item => item.id)).toEqual([
      "professor.chief_architect", "professor.research", "professor.factory_systems",
      "professor.frontend_developer", "professor.backend_developer", "professor.qa_verification",
      "professor.devops_release", "professor.product_documentation", "professor.creative_vision", "professor.perf",
    ]);
    for (const [legacy, canonical] of Object.entries(defaultProfessorIdAliases)) expect(canonicalDefaultProfessorId(legacy)).toBe(canonical);
    expect(canonicalDefaultProfessorId("professor.research")).toBe("professor.research");
  });
  test("default prompt content carries identity, responsibilities, and runtime boundaries", () => {
    for (const definition of defaultProfessorCatalog) {
      expect(definition.prompt).toContain("Identity:");
      expect(definition.prompt).toContain("Responsibilities:");
      expect(definition.prompt).not.toContain("Delegation and communication:");
      expect(definition.prompt).toContain("Runtime constraints:");
    }
  });
  test("sync seed creates the stable platform instances with skills, tools, prompts, and grants", () => {
    const store = new SqliteStore(":memory:", ":memory:");
    const ids = seedDefaultProfessorsSync(store.db, fixedClock);
    expect(ids).toEqual(expectedIds());
    const agents = store.db.query<{ id: string; payload: string }>("SELECT id,payload FROM professor_agents ORDER BY id").all();
    expect(agents.map(row => row.id).sort()).toEqual([...expectedIds()].sort());
    for (const row of agents) {
      const payload = JSON.parse(row.payload);
      expect(payload).toMatchObject({ id: row.id, scope: "platform", status: "active", builtin: true, effort: "high", subagentsEnabled: true });
      expect(payload.kind).not.toBe("custom");
      expect(payload.defaultPromptRevision).toContain(`prompt:${row.id}:1`);
      expect(payload.defaultSkillPackRevision).toMatch(/^sha256:/);
      expect(payload.toolPackRevision).toMatch(/^sha256:/);
      if (row.id === "professor.factory_systems") expect(payload.localizedNames).toEqual({ "zh-CN": "工厂系统教授" });
      if (row.id === "professor.creative_vision") {
        expect(payload.localizedNames).toEqual({ "zh-CN": "创意愿景教授" });
        expect(payload.modelConfig).toEqual({ profile: "creative-vision" });
        expect(payload.modelConfig.provider).toBeUndefined();
        expect(payload.modelConfig.model).toBeUndefined();
      }
    }
    expect(store.db.query<{ count: number }>("SELECT COUNT(*) AS count FROM professor_prompt_revisions").get()?.count).toBe(defaultProfessorCatalog.length);
    const prompt = JSON.parse(store.db.query<{ payload: string }>("SELECT payload FROM professor_prompt_revisions WHERE id=?").get("prompt:professor.research:1")!.payload);
    expect(prompt).toMatchObject({ version: "1.0.0", auditReceiptId: "prompt-audit:professor.research:1", revision: 1, enabled: true });
    expect(prompt.digest).toMatch(/^sha256:/);
    expect(store.db.query<{ count: number }>("SELECT COUNT(*) AS count FROM professor_audit_events WHERE action=?").get("professor.prompt.seed")?.count).toBe(defaultProfessorCatalog.length);
    expect(store.db.query<{ count: number }>("SELECT COUNT(*) AS count FROM professor_grants").get()?.count).toBe(defaultProfessorCatalog.length);
    expect(store.db.query<{ count: number }>("SELECT COUNT(*) AS count FROM professor_skills").get()?.count).toBeGreaterThan(30);
    expect(store.db.query<{ count: number }>("SELECT COUNT(*) AS count FROM professor_tool_bindings").get()?.count).toBeGreaterThan(100);
  });

  test("sync seed is idempotent and preserves user edits", () => {
    const store = new SqliteStore(":memory:", ":memory:");
    seedDefaultProfessorsSync(store.db, fixedClock);
    const id = "professor.frontend_developer";
    const before = store.db.query<{ revision: number }>("SELECT revision FROM professor_agents WHERE id=?").get(id)!.revision;
    store.db.query("UPDATE professor_agents SET revision=?,payload=? WHERE id=?").run(before + 4, JSON.stringify({ id, kind: "developer", name: "User override", effort: "xhigh" }), id);
    const first = seedDefaultProfessorsSync(store.db, fixedClock);
    const second = seedDefaultProfessorsSync(store.db, fixedClock);
    expect(first).toEqual(second);
    expect(store.db.query<{ count: number }>("SELECT COUNT(*) AS count FROM professor_agents").get()?.count).toBe(defaultProfessorCatalog.length);
    expect(store.db.query<{ revision: number; payload: string }>("SELECT revision,payload FROM professor_agents WHERE id=?").get(id)).toMatchObject({ revision: before + 4, payload: JSON.stringify({ id, kind: "developer", name: "User override", effort: "xhigh" }) });
  });

  test("sync seed tolerates a legacy skill-version id with the same semantic key", () => {
    const store = new SqliteStore(":memory:", ":memory:");
    seedDefaultProfessorsSync(store.db, fixedClock);
    const version = store.db.query<{ skill_id: string; version: string; content_digest: string; source_digest: string | null; status: string; revision: number; payload: string; created_at: string; updated_at: string }>(
      "SELECT skill_id,version,content_digest,source_digest,status,revision,payload,created_at,updated_at FROM professor_skill_versions LIMIT 1",
    ).get()!;
    store.db.query("DELETE FROM professor_skill_versions WHERE skill_id=? AND version=?").run(version.skill_id, version.version);
    store.db.query("INSERT INTO professor_skill_versions (id,skill_id,version,content_digest,source_digest,status,revision,payload,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)")
      .run(`legacy:${version.skill_id}:${version.version}`, version.skill_id, version.version, version.content_digest, version.source_digest, version.status, version.revision, version.payload, version.created_at, version.updated_at);
    expect(() => seedDefaultProfessorsSync(store.db, fixedClock)).not.toThrow();
    expect(store.db.query<{ count: number }>("SELECT COUNT(*) AS count FROM professor_skill_versions WHERE skill_id=? AND version=?").get(version.skill_id, version.version)?.count).toBe(1);
  });

  test("seed refresh never overwrites edited prompt, skill, tool, or grant records", () => {
    const store = new SqliteStore(":memory:", ":memory:");
    seedDefaultProfessorsSync(store.db, fixedClock);
    const professorId = "professor.backend_developer";
    const skillId = "mao.skill.backend.api";
    const toolId = "code.edit";
    store.db.query("UPDATE professor_prompt_revisions SET payload=? WHERE id=?").run(JSON.stringify({ id: `prompt:${professorId}:1`, text: "user prompt" }), `prompt:${professorId}:1`);
    store.db.query("UPDATE professor_skill_bindings SET payload=? WHERE professor_id=? AND skill_id=?").run(JSON.stringify({ professorId, skillId, enabled: false, hiddenByProfessor: true, pinnedVersion: "1.0.0" }), professorId, skillId);
    store.db.query("UPDATE professor_tool_bindings SET payload=? WHERE professor_id=? AND tool_id=?").run(JSON.stringify({ professorId, toolId, enabled: false, permission: "read", revision: 9 }), professorId, toolId);
    store.db.query("UPDATE professor_grants SET payload=? WHERE professor_id=?").run(JSON.stringify({ id: `grant:${professorId}:1`, professorId, capabilities: ["platform.read"], productionWrite: false }), professorId);
    seedDefaultProfessorsSync(store.db, fixedClock);
    expect(JSON.parse(store.db.query<{ payload: string }>("SELECT payload FROM professor_prompt_revisions WHERE id=?").get(`prompt:${professorId}:1`)!.payload).text).toBe("user prompt");
    expect(JSON.parse(store.db.query<{ payload: string }>("SELECT payload FROM professor_skill_bindings WHERE professor_id=? AND skill_id=?").get(professorId, skillId)!.payload)).toMatchObject({ enabled: false, hiddenByProfessor: true });
    expect(JSON.parse(store.db.query<{ payload: string }>("SELECT payload FROM professor_tool_bindings WHERE professor_id=? AND tool_id=?").get(professorId, toolId)!.payload)).toMatchObject({ enabled: false, revision: 9 });
    expect(JSON.parse(store.db.query<{ payload: string }>("SELECT payload FROM professor_grants WHERE professor_id=?").get(professorId)!.payload).capabilities).toEqual(["platform.read"]);
  });

  test("QA/Verification Professor is grouped and receives QA work subscriptions", () => {
    const store = new SqliteStore(":memory:", ":memory:");
    seedDefaultProfessorsSync(store.db, fixedClock);
    const qa = JSON.parse(store.db.query<{ payload: string }>("SELECT payload FROM professor_agents WHERE id=?").get("professor.qa_verification")!.payload);
    expect(qa.name).toBe("QA/Verification Professor");
    expect(qa.kind).toBe("qa");
    expect(qa.groupIds).toContain("professor-group.qa_verification");
    const subscriptions = store.db.query<{ group_id: string; payload: string }>("SELECT group_id,payload FROM professor_subscriptions WHERE group_id=? ORDER BY id").all("professor-group.qa_verification");
    expect(subscriptions.length).toBeGreaterThanOrEqual(3);
    const eventTypes = subscriptions.flatMap(row => JSON.parse(row.payload).eventTypes);
    for (const event of ["acceptance.requested", "work_item.todo"]) expect(eventTypes).toContain(event);
    const skills = store.db.query<{ skill_id: string }>("SELECT skill_id FROM professor_skill_bindings WHERE professor_id=?").all("professor.qa_verification").map(row => row.skill_id);
    for (const skill of ["mao.skill.qa.acceptance-criteria", "mao.skill.qa.pr-diff-review", "mao.skill.qa.proofs", "mao.skill.qa.acceptance-report"]) expect(skills).toContain(skill);
    const tools = store.db.query<{ tool_id: string; payload: string }>("SELECT tool_id,payload FROM professor_tool_bindings WHERE professor_id=?").all("professor.qa_verification");
    const toolIds = tools.map(row => row.tool_id);
    for (const tool of ["test.run", "playwright", "git.diff", "production.read"]) expect(toolIds).toContain(tool);
    expect(tools.every(row => row.tool_id !== "production.read" || JSON.parse(row.payload).permission === "read")).toBe(true);
  });
  test("async seed has the same stable catalog and idempotency contract", async () => {
    const db = AsyncProviderStateDatabase.from(new BunSqliteStateProvider({ dsn: "sqlite://:memory:" }));
    const store = await AsyncBusinessStore.open(db);
    const first = await seedDefaultProfessorsAsync(store.db, fixedClock);
    const second = await seedDefaultProfessorsAsync(store.db, fixedClock);
    expect(first).toEqual(expectedIds());
    expect(second).toEqual(first);
    const agents = await store.db.query<{ id: string; payload: string }>("SELECT id,payload FROM professor_agents ORDER BY id").all();
    expect(agents).toHaveLength(defaultProfessorCatalog.length);
    expect(agents.every(row => JSON.parse(row.payload).builtin === true && JSON.parse(row.payload).kind !== "custom")).toBe(true);
    expect((await store.db.query<{ count: number }>("SELECT COUNT(*) AS count FROM professor_skill_bindings").get())?.count).toBeGreaterThan(70);
    expect((await store.db.query<{ count: number }>("SELECT COUNT(*) AS count FROM professor_tool_bindings").get())?.count).toBeGreaterThan(100);
    const prompt = JSON.parse((await store.db.query<{ payload: string }>("SELECT payload FROM professor_prompt_revisions WHERE id=?").get("prompt:professor.research:1"))!.payload);
    expect(prompt).toMatchObject({ version: "1.0.0", auditReceiptId: "prompt-audit:professor.research:1" });
    expect((await store.db.query<{ count: number }>("SELECT COUNT(*) AS count FROM professor_audit_events WHERE action=?").get("professor.prompt.seed"))?.count).toBe(defaultProfessorCatalog.length);
  });
});







