import { describe, expect, test } from "bun:test";
import { SqliteStore } from "../src/db";
import { AsyncBusinessStore } from "../src/async-db";
import { AsyncProviderStateDatabase } from "../src/state-database";
import { BunSqliteStateProvider } from "../src/storage-bun-sql";
import { canonicalDefaultProfessorId, defaultProfessorCatalog, defaultProfessorIdAliases, seedDefaultProfessorsAsync, seedDefaultProfessorsSync } from "../src/professor-defaults";
import { defaultProfessorPromptIds, staticProfessorPromptBody, staticProfessorPromptVersion } from "../src/professor-prompt-catalog";

const at = "2027-01-01T00:00:00.000Z";
const fixedClock = { now: () => new Date(at) };

function expectedIds() {
  return defaultProfessorCatalog.map(item => item.id);
}

describe("default Professor catalog seed", () => {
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
      "professor.devops_release", "professor.product_documentation",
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
    }
    expect(store.db.query("SELECT COUNT(*) AS count FROM professor_prompt_revisions").get<{ count: number }>()?.count).toBe(defaultProfessorCatalog.length);
    const prompt = JSON.parse(store.db.query<{ payload: string }>("SELECT payload FROM professor_prompt_revisions WHERE id=?").get("prompt:professor.research:1")!.payload);
    expect(prompt).toMatchObject({ version: "1.0.0", auditReceiptId: "prompt-audit:professor.research:1", revision: 1, enabled: true });
    expect(prompt.digest).toMatch(/^sha256:/);
    expect(store.db.query("SELECT COUNT(*) AS count FROM professor_audit_events WHERE action=?").get<{ count: number }>("professor.prompt.seed")?.count).toBe(defaultProfessorCatalog.length);
    expect(store.db.query("SELECT COUNT(*) AS count FROM professor_grants").get<{ count: number }>()?.count).toBe(defaultProfessorCatalog.length);
    expect(store.db.query("SELECT COUNT(*) AS count FROM professor_skills").get<{ count: number }>()?.count).toBeGreaterThan(30);
    expect(store.db.query("SELECT COUNT(*) AS count FROM professor_tool_bindings").get<{ count: number }>()?.count).toBeGreaterThan(100);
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
    expect(store.db.query("SELECT COUNT(*) AS count FROM professor_agents").get<{ count: number }>()?.count).toBe(defaultProfessorCatalog.length);
    expect(store.db.query<{ revision: number; payload: string }>("SELECT revision,payload FROM professor_agents WHERE id=?").get(id)).toMatchObject({ revision: before + 4, payload: JSON.stringify({ id, kind: "developer", name: "User override", effort: "xhigh" }) });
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
    expect(subscriptions.map(row => JSON.parse(row.payload).eventTypes).flat()).toEqual(expect.arrayContaining(["acceptance.requested", "work_item.todo"]));
    const skills = store.db.query<{ skill_id: string }>("SELECT skill_id FROM professor_skill_bindings WHERE professor_id=?").all("professor.qa_verification").map(row => row.skill_id);
    expect(skills).toEqual(expect.arrayContaining(["mao.skill.qa.acceptance-criteria", "mao.skill.qa.pr-diff-review", "mao.skill.qa.proofs", "mao.skill.qa.acceptance-report"]));
    const tools = store.db.query<{ tool_id: string; payload: string }>("SELECT tool_id,payload FROM professor_tool_bindings WHERE professor_id=?").all("professor.qa_verification");
    expect(tools.map(row => row.tool_id)).toEqual(expect.arrayContaining(["test.run", "playwright", "git.diff", "production.read"]));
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







