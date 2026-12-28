import { expect, test } from "bun:test";
import { createApp } from "../src/server";
import { SqliteStore } from "../src/db";
import { readInteractionLogPage, readInteractionLogsSince } from "../src/interaction-log-query";

function createInteractionTables(store: SqliteStore) {
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS interaction_logs (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      conversation_id TEXT,
      turn_id TEXT,
      request_message_id TEXT,
      reply_message_id TEXT,
      run_id TEXT,
      unit_run_id TEXT,
      attempt INTEGER,
      session_id TEXT,
      harness TEXT,
      transport TEXT,
      status TEXT NOT NULL,
      request_text TEXT,
      reply_text TEXT,
      error TEXT,
      started_at TEXT NOT NULL,
      completed_at TEXT,
      chunk_count INTEGER NOT NULL DEFAULT 0,
      raw_event_count INTEGER NOT NULL DEFAULT 0,
      legacy_inferred INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS interaction_log_fragments (
      id TEXT PRIMARY KEY,
      interaction_id TEXT NOT NULL,
      source_event_id TEXT,
      created_at TEXT NOT NULL
    );
  `);
}

test("canonical interaction projection keeps request and reply in one readable record", () => {
  const store = new SqliteStore(":memory:", ":memory:");
  try {
    createInteractionTables(store);
    const first = store.appendEvent("foreman.reply.delta", { interactionId: "ix-1", text: "片段一" });
    const last = store.appendEvent("foreman.reply.delta", { interactionId: "ix-1", text: "片段二" });
    store.db.query(`INSERT INTO interaction_logs
      (id,kind,conversation_id,turn_id,request_message_id,reply_message_id,status,request_text,reply_text,started_at,completed_at,chunk_count,raw_event_count,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      "ix-1", "foreman", "conv-1", "turn-1", "request-1", "reply-1", "completed",
      "请检查日志", "已完成检查", "2026-12-28T10:00:00.000Z", "2026-12-28T10:00:01.000Z", 2, 2,
      "2026-12-28T10:00:00.000Z", "2026-12-28T10:00:01.000Z",
    );
    store.db.query("INSERT INTO interaction_log_fragments(id,interaction_id,stream_id,ordinal,kind,source_event_id,created_at) VALUES (?,?,?,?,?,?,?)")
      .run("fragment-1", "ix-1", "reply", 1, "text", first.id, first.createdAt);
    store.db.query("INSERT INTO interaction_log_fragments(id,interaction_id,stream_id,ordinal,kind,source_event_id,created_at) VALUES (?,?,?,?,?,?,?)")
      .run("fragment-2", "ix-1", "reply", 2, "text", last.id, last.createdAt);

    const page = readInteractionLogPage(store.db, 10);
    expect(page?.items).toHaveLength(1);
    expect(page?.items[0]).toMatchObject({
      id: "ix-1", recordType: "interaction", seq: last.seq, firstSeq: first.seq, lastSeq: last.seq,
      data: {
        interactionId: "ix-1", turnId: "turn-1", requestMessageId: "request-1", replyMessageId: "reply-1",
        request: "请检查日志", reply: "已完成检查", status: "completed", chunkCount: 2,
      },
    });
    expect(readInteractionLogsSince(store.db, 10, first.seq)).toHaveLength(1);
  } finally {
    store.close();
  }
});

test("web logs expose canonical interaction rows and keep raw events opt-in", async () => {
  const app = createApp({ dbPath: ":memory:", legacyPath: ":memory:", dispatchWork: false });
  try {
    const store = app.store;
    createInteractionTables(store);
    const raw = store.appendEvent("foreman.reply.delta", { inboxId: "turn-2", text: "raw" });
    store.db.query(`INSERT INTO interaction_logs
      (id,kind,turn_id,status,request_text,reply_text,started_at,completed_at,chunk_count,raw_event_count,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      "ix-2", "foreman", "turn-2", "completed", "原始请求", "完整回复",
      "2026-12-28T11:00:00.000Z", "2026-12-28T11:00:02.000Z", 1, 1,
      "2026-12-28T11:00:00.000Z", "2026-12-28T11:00:02.000Z",
    );
    store.db.query("INSERT INTO interaction_log_fragments(id,interaction_id,stream_id,ordinal,kind,source_event_id,created_at) VALUES (?,?,?,?,?,?,?)")
      .run("fragment-3", "ix-2", "reply", 1, "text", raw.id, raw.createdAt);

    const canonical = await (await app.fetch(new Request("http://localhost/api/web/logs/page?limit=10"))).json() as { items: Array<{ id: string; data: Record<string, unknown> }> };
    expect(canonical.items).toHaveLength(1);
    expect(canonical.items[0]).toMatchObject({ id: "ix-2", data: { reply: "完整回复", request: "原始请求" } });

    const rawPage = await (await app.fetch(new Request("http://localhost/api/web/logs/page?limit=10&include_raw=1"))).json() as { items: Array<{ kind: string }> };
    expect(rawPage.items.some(item => item.kind === "foreman.reply.delta")).toBe(true);
  } finally {
    await app.shutdown();
  }
});
