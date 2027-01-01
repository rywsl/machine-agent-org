import { describe, expect, test } from "bun:test";
import { SqliteStore } from "../src/db";
import { AsyncBusinessStore } from "../src/async-db";
import { AsyncProviderStateDatabase } from "../src/state-database";
import { BunSqliteStateProvider } from "../src/storage-bun-sql";
import { defaultProfessorCatalog, seedDefaultProfessorsAsync, seedDefaultProfessorsSync } from "../src/professor-defaults";

const at = "2027-01-01T00:00:00.000Z";
const fixedClock = { now: () => new Date(at) };

function expectedIds() {
  return defaultProfessorCatalog.map(item => item.id);
}

describe("default Professor catalog seed", () => {
  test("sync seed creates the seven stable platform instances with skills, tools, prompts, and grants", () => {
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
    }
    expect(store.db.query("SELECT COUNT(*) AS count FROM professor_prompt_revisions").get<{ count: number }>()?.count).toBe(7);
    expect(store.db.query("SELECT COUNT(*) AS count FROM professor_grants").get<{ count: number }>()?.count).toBe(7);
    expect(store.db.query("SELECT COUNT(*) AS count FROM professor_skills").get<{ count: number }>()?.count).toBeGreaterThan(30);
    expect(store.db.query("SELECT COUNT(*) AS count FROM professor_tool_bindings").get<{ count: number }>()?.count).toBeGreaterThan(100);
  });

  test("sync seed is idempotent and preserves user edits", () => {
    const store = new SqliteStore(":memory:", ":memory:");
    seedDefaultProfessorsSync(store.db, fixedClock);
    const id = "professor.frontend-developer";
    const before = store.db.query<{ revision: number }>("SELECT revision FROM professor_agents WHERE id=?").get(id)!.revision;
    store.db.query("UPDATE professor_agents SET revision=?,payload=? WHERE id=?").run(before + 4, JSON.stringify({ id, kind: "developer", name: "User override", effort: "xhigh" }), id);
    const first = seedDefaultProfessorsSync(store.db, fixedClock);
    const second = seedDefaultProfessorsSync(store.db, fixedClock);
    expect(first).toEqual(second);
    expect(store.db.query("SELECT COUNT(*) AS count FROM professor_agents").get<{ count: number }>()?.count).toBe(7);
    expect(store.db.query<{ revision: number; payload: string }>("SELECT revision,payload FROM professor_agents WHERE id=?").get(id)).toMatchObject({ revision: before + 4, payload: JSON.stringify({ id, kind: "developer", name: "User override", effort: "xhigh" }) });
  });

  test("async seed has the same stable catalog and idempotency contract", async () => {
    const db = AsyncProviderStateDatabase.from(new BunSqliteStateProvider({ dsn: "sqlite://:memory:" }));
    const store = await AsyncBusinessStore.open(db);
    const first = await seedDefaultProfessorsAsync(store.db, fixedClock);
    const second = await seedDefaultProfessorsAsync(store.db, fixedClock);
    expect(first).toEqual(expectedIds());
    expect(second).toEqual(first);
    const agents = await store.db.query<{ id: string; payload: string }>("SELECT id,payload FROM professor_agents ORDER BY id").all();
    expect(agents).toHaveLength(7);
    expect(agents.every(row => JSON.parse(row.payload).builtin === true && JSON.parse(row.payload).kind !== "custom")).toBe(true);
    expect((await store.db.query<{ count: number }>("SELECT COUNT(*) AS count FROM professor_skill_bindings").get())?.count).toBeGreaterThan(70);
    expect((await store.db.query<{ count: number }>("SELECT COUNT(*) AS count FROM professor_tool_bindings").get())?.count).toBeGreaterThan(100);
  });
});
