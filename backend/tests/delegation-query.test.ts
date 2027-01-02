import { expect, test } from "bun:test";
import { ManagedDatabase } from "../src/sqlite";
import { AsyncProviderStateDatabase } from "../src/state-database";
import { BunSqliteStateProvider } from "../src/storage-bun-sql";
import { ProfessorDevelopmentRepository, professorDevelopmentSchema } from "../src/professor-development-store";
import { withReviewTransaction } from "../src/human-lock-context";
import * as service from "../src/delegation-service";
import { readDelegation } from "../src/delegation-query";

const at = "2027-01-01T01:23:45.000Z";
const foreman = { role: "foreman", principalId: "foreman" };
const agent = { role: "professor", principalId: "professor.research", professorId: "professor.research" };

async function setup(mode: "sync" | "async") {
  const db = mode === "sync" ? new ManagedDatabase(":memory:") :
    AsyncProviderStateDatabase.from(new BunSqliteStateProvider({ dsn: "sqlite://:memory:" }));
  for (const sql of professorDevelopmentSchema.split(";")) if (sql.trim()) await db.exec(sql);
  const repo = new ProfessorDevelopmentRepository(db);
  const create = (requestId: string, input: Partial<service.DelegationInput> = {}, date = at) =>
    withReviewTransaction(repo, tx => service.createDelegation(tx, {
      projectId: "p", senderPrincipalId: "foreman", senderPrincipalKind: "foreman", recipientPrincipalId: "professor.research",
      recipientPrincipalKind: "professor", requestId, body: "Read the recording", ...input,
    }, date));
  const finish = (id: string, result: Parameters<typeof service.finishDelegation>[2]) =>
    withReviewTransaction(repo, tx => service.finishDelegation(tx, id, result, at));
  const read = (op: string, args: Record<string, unknown> = {}, actor: typeof foreman = foreman) =>
    readDelegation(repo, actor, "p", "delegation." + op, args);
  return { repo, db, create, finish, read };
}

test("delegation keyset pages traverse 1,005 equal timestamps exactly once and keep bodies out of indexes", { timeout: 30_000 }, async () => {
  const { db, create, read } = await setup("sync");
  try {
    const expected: string[] = [];
    for (let i = 0; i < 1005; i++) {
      const d = await create("row-" + i, { rootTaskId: "task-" + (i % 2), workItemId: "item-" + i,
        body: i === 317 ? "视频 Test!%_ 🤖" : "private request" });
      expected.push(d.delegationId);
    }
    const other = await create("elsewhere", { projectId: "other", body: "视频 Test!%_ 🤖" });
    const first = await read("search", { limit: 87 });
    expect(JSON.stringify(first)).not.toContain("private request");
    expect(first.items.length).toBe(87);
    await create("later", {}, "2027-01-02T00:00:00.000Z");
    let page = first;
    const ids = [];
    for (;;) {
      ids.push(...page.items.map((value: service.Delegation) => value.delegationId));
      if (!page.nextCursor) break;
      page = await read("search", { limit: 87, cursor: page.nextCursor });
    }
    expect(ids).toEqual([...expected].sort().reverse());
    for (const op of ["inbox", "outbox", "search"]) {
      const mailbox = await read(op, { keyword: "test!%_", taskId: "item-317" }, op === "inbox" ? agent : foreman);
      expect(mailbox.items).toMatchObject([{ delegationId: expected[317] }]);
    }
    expect((await read("search", { q: "视频", rootTaskId: "task-1", workItemId: "item-317",
      senderPrincipalId: "foreman", recipientPrincipalId: agent.principalId, status: "queued", from: at, to: at })).items)
      .toMatchObject([{ delegationId: expected[317] }]);
    expect((await read("search", { keyword: "%' OR 1=1 --" })).items).toEqual([]);
    expect((await read("search", { from: "2027-01-02" })).items).toHaveLength(1);
    await expect(read("inbox", { professorId: "else" }, agent)).rejects.toThrow("FORBIDDEN");
    await expect(read("search", { cursor: first.nextCursor, q: "different" })).rejects.toThrow("CURSOR");
    await expect(read("search", { cursor: "???" })).rejects.toThrow("CURSOR");
    await expect(read("search", { limit: 101 })).rejects.toThrow("INVALID");
    await expect(read("get", { delegationId: other.delegationId })).rejects.toThrow("NOT_FOUND");
  } finally { await db.close(); }
});

for (const mode of ["sync", "async"] as const) {
  test(mode + " delegation replies page large structured JSON separately from the original and pin both cursors", { timeout: 30_000 }, async () => {
    const { db, create, finish, read } = await setup(mode);
    try {
      const { delegationId } = await create("large-result");
      const structuredResult = { title: "Evidence", report: "🎥".repeat(270_000) };
      const originalBody = "Original response";
      const { replyId } = await finish(delegationId, { originalBody, structuredResult });
      const page = await read("reply", { delegationId, limit: 8 });
      expect(page.body).toBe("Original");
      expect(page.structuredResult).toBeUndefined();
      expect(page.structuredResultPaged).toBe(true);
      expect(page.structuredResultQuery).toEqual({ delegationId, replyId, format: "structured" });
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(1_048_576);
      const query = { ...page.structuredResultQuery, limit: 32768 };
      await expect(read("reply", { ...query, cursor: page.nextCursor })).rejects.toThrow("CURSOR");
      let part = await read("reply", query);
      expect(part.nextCursor).toBeTruthy();
      await expect(read("reply", { delegationId, cursor: part.nextCursor })).rejects.toThrow("CURSOR");
      await finish(delegationId, { originalBody: "New", supersedesReplyId: replyId });
      let result = "";
      for (;;) {
        expect(part.reply.replyId).toBe(replyId);
        expect(part.bodyDigest).toBe(part.reply.structuredResultDigest);
        expect(Buffer.byteLength(JSON.stringify(part))).toBeLessThan(1_048_576);
        result += part.body;
        if (!part.nextCursor) break;
        part = await read("reply", { ...query, cursor: part.nextCursor });
      }
      expect(JSON.parse(result)).toEqual(structuredResult);
      expect(page.body + (await read("reply", { delegationId, cursor: page.nextCursor })).body).toBe(originalBody);
      await expect(read("reply", { delegationId, format: "structured" })).rejects.toThrow("RESULT_NOT_FOUND");
      await expect(read("reply", { delegationId, format: "raw" })).rejects.toThrow("FORMAT_INVALID");
    } finally { await db.close(); }
  });

  test(mode + " delegation lineage follows explicit edges, history retains followups and superseded reply dependencies turn stale", async () => {
    const { db, create, finish, read } = await setup(mode);
    try {
      const root = await create("root", { body: "Video project" });
      const research = await create("research", { parentDelegationId: root.delegationId, context: [{ kind: "plan", content: "plan-1" }] });
      const delegationId = research.delegationId;
      const originalBody = "  研究🎞️\r\n" + "exact text! ".repeat(1000) + "  ";
      const original = await finish(delegationId, { originalBody, structuredResult: { rate: 42 },
        evidence: [{ kind: "link", reference: "video-42" }], context: [{ kind: "run", runId: "run-1" }] });
      const { replyId } = original;
      const factory = await create("factory", { recipientPrincipalId: "professor.factory_systems", parentDelegationId: root.delegationId,
        dependencies: [{ delegationId, replyId, relation: "research_basis" }] });
      const check = await create("verify", { dependencies: [{ delegationId: factory.delegationId, relation: "verification_basis" }] });
      const followup = await create("ask", { body: "8 GB?", dependencies: [{ delegationId, replyId, relation: "followup" }] });
      const related = await finish(followup.delegationId, { originalBody: "Yes" });
      expect((await read("reply", { delegationId: followup.delegationId, replyId: related.replyId })).body).toBe("Yes");
      const first = await read("reply", { delegationId, limit: 5 });
      expect(first.body).toBe("  研究🎞");
      expect(first.structuredResult).toEqual({ rate: 42 });
      const other = await finish(delegationId, { originalBody: "correction", supersedesReplyId: replyId,
        context: [{ kind: "run", runId: "run-2" }], evidence: [{ kind: "link", reference: "video-43" }] });
      expect((await read("reply", { delegationId })).reply).toMatchObject({ replyId: other.replyId, supersedesReplyId: replyId });
      await expect(read("reply", { delegationId, replyId: other.replyId, cursor: first.nextCursor })).rejects.toThrow("CURSOR_STALE");
      const next = await read("reply", { delegationId, cursor: first.nextCursor });
      const last = await read("reply", { delegationId, replyId, cursor: next.nextCursor });
      expect(last.nextCursor).toBeUndefined();
      expect(first.body + next.body + last.body).toBe(originalBody);
      expect(last.reply.replyId).toBe(replyId);
      expect((await read("search", { keyword: "exact text!" })).items).toMatchObject([{ delegationId }]);
      const originalContext = (await read("context", { delegationId, replyId })).items;
      expect(originalContext).toHaveLength(2);
      expect(originalContext).toContainEqual(expect.objectContaining({ kind: "plan", content: "plan-1" }));
      expect(originalContext).toContainEqual(expect.objectContaining({ kind: "run", runId: "run-1", replyId }));
      expect((await read("context", { delegationId, replyId: related.replyId })).items).toEqual([]);
      expect((await read("evidence", { delegationId, replyId })).items).toMatchObject([{ reference: "video-42" }]);
      expect((await read("receipt", { receiptId: original.receiptId })).receipt).toMatchObject({ delegationId, replyId });
      const history = await read("history", { delegationId });
      expect(history.items).toContainEqual(expect.objectContaining({ relation: "followup", delegationId: followup.delegationId, replyId }));
      expect(history.items).toContainEqual(expect.objectContaining({ replyId: other.replyId, supersedesReplyId: replyId }));
      expect(JSON.stringify(history)).not.toContain("exact text!");
      const deep = { delegationId: check.delegationId, depth: 3 };
      const lineage = await read("lineage", deep);
      expect(lineage.items).toHaveLength(4);
      expect(lineage.nodes.map((n: service.Delegation) => n.delegationId).sort())
        .toEqual([root.delegationId, delegationId, factory.delegationId, check.delegationId].sort());
      expect(lineage.items).toContainEqual(expect.objectContaining({ relation: "research_basis", replyId, depth: 2 }));
      expect((await read("lineage", { ...deep, depth: 1 })).items).toHaveLength(1);
      const page = await read("lineage", { ...deep, limit: 2 });
      const page2 = await read("lineage", { ...deep, limit: 2, cursor: page.nextCursor });
      expect([...page.items, ...page2.items]).toEqual(lineage.items);
      expect((await read("lineage", { delegationId, direction: "downstream" })).items).toHaveLength(2);
      await expect(read("lineage", { delegationId, depth: 9 })).rejects.toThrow("INVALID");
      await expect(read("lineage", { delegationId, direction: "invalid" })).rejects.toThrow("INVALID");
      expect((await read("stale", { delegationId: followup.delegationId })).dependencyStale).toBe(false);
      expect((await read("stale", { delegationId: check.delegationId })).dependencyStale).toBe(true);
      expect((await read("stale")).items.map((n: service.Delegation) => n.delegationId).sort())
        .toEqual([factory.delegationId, check.delegationId].sort());
    } finally { await db.close(); }
  });

  test(mode + " delegation body, receipt, metadata and lineage enforce project and owner ID even with corrupt references", async () => {
    const { db, repo, create, finish, read } = await setup(mode);
    try {
      const local = await create("local");
      const { delegationId } = local;
      const external = await create("outside", { projectId: "other", body: "confidential" });
      const reply = await finish(external.delegationId, { originalBody: "confidential" });
      await expect(read("get", { delegationId: external.delegationId })).rejects.toThrow("NOT_FOUND");
      await expect(read("reply", { delegationId, replyId: reply.replyId })).rejects.toThrow("NOT_FOUND");
      await expect(read("receipt", { receiptId: reply.receiptId })).rejects.toThrow("NOT_FOUND");
      await repo.save("delegation_relations", { id: "bad-link", payload: { relation: "depends_on" } },
        { project_id: "p", delegation_id: delegationId, upstream_id: external.delegationId });
      for (const table of ["delegation_context_snapshots", "delegation_evidence_refs", "delegation_receipts"]) {
        await repo.save(table, { id: "wrong-project", payload: { body: "confidential" } }, { project_id: "other", delegation_id: delegationId });
      }
      for (const op of ["context", "evidence", "history", "receipt", "lineage"]) {
        const data = JSON.stringify(await read(op, { delegationId }));
        expect(data).not.toContain("confidential");
        expect(data).not.toContain(external.delegationId);
      }
      const row = (await repo.get("delegation_bodies", local.requestRef))!;
      await repo.save("delegation_bodies", { ...row, payload: { ...row.payload, body: "bad digest" } },
        { project_id: "p", delegation_id: delegationId });
      await expect(read("get", { delegationId })).rejects.toThrow("DIGEST_INVALID");
      await db.query("UPDATE delegation_bodies SET project_id=? WHERE id=?").run("other", local.requestRef);
      await expect(read("get", { delegationId })).rejects.toThrow("BODY_NOT_FOUND");
    } finally { await db.close(); }
  });

  test(mode + " project mailbox isolates legacy messages and never invents causal edges", async () => {
    const { db, repo, create, read } = await setup(mode);
    try {
      for (const [id, projectId] of [["visible", "p"], ["foreign", "elsewhere"], ["unscoped", undefined]]) {
        await repo.saveProfessorMessage({ id: id!, createdAt: at, updatedAt: at, payload: {
          senderId: "foreman", recipientId: agent.professorId, projectId, body: "old message",
        } });
      }
      await create("unrelated", { body: "old message" });
      const inbox = await read("inbox", { status: "legacy_unlinked" }, agent);
      expect(inbox.items).toMatchObject([{ kind: "legacy_unlinked", delegationId: "visible" }]);
      expect(JSON.stringify(inbox)).not.toContain("old message");
      expect((await read("get", { delegationId: "visible" })).body).toBe("old message");
      expect((await read("lineage", { delegationId: "visible" })).items).toEqual([]);
      for (const delegationId of ["foreign", "unscoped"]) await expect(read("get", { delegationId })).rejects.toThrow("NOT_FOUND");
    } finally { await db.close(); }
  });
}
