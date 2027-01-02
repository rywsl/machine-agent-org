import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AsyncBusinessStore } from "../src/async-db";
import { SqliteStore } from "../src/db";
import { delegationCommand, finishDelegation, type Delegation } from "../src/delegation-service";
import { withReviewTransaction } from "../src/human-lock-context";
import { digestBytes } from "../src/legacy/foundation";
import { professorDevelopmentRepository, type ProfessorDevelopmentRepository } from "../src/professor-development-store";
import { AsyncProviderStateDatabase } from "../src/state-database";
import { BunSqliteStateProvider } from "../src/storage-bun-sql";

const projectId = "project-video";
const recipientPrincipalId = "professor.research";
const at = "2027-01-02T10:00:00.000Z";
const tables = ["delegations", "delegation_receipts", "delegation_relations", "delegation_replies",
  "delegation_bodies", "delegation_context_snapshots", "delegation_evidence_refs"];

async function storage(mode: "sync" | "async") {
  if (mode === "sync") return new SqliteStore(":memory:", ":memory:").db;
  const db = AsyncProviderStateDatabase.from(new BunSqliteStateProvider({ dsn: "sqlite://:memory:" }));
  await AsyncBusinessStore.open(db);
  return db;
}

function commands(repo: ProfessorDevelopmentRepository, scope = projectId) {
  const actor = { role: "foreman", principalId: "foreman", foremanInboxId: "inbox", projectId: scope };
  const call = (op: string, fields: Record<string, unknown>) =>
    delegationCommand(repo, actor, "delegation." + op, { projectId: scope, ...fields });
  const create = async (requestId: string, fields: Record<string, unknown> = {}) =>
    (await call("create", { recipientPrincipalId, requestId, body: "Compare the codecs", ...fields })).delegation as Delegation;
  const finish = (delegationId: string, originalBody: string) =>
    withReviewTransaction(repo, tx => finishDelegation(tx, delegationId, {
      originalBody, structuredResult: { frames: 30 }, context: [{ kind: "report", title: "Review" }],
      evidence: [{ kind: "artifact", reference: "artifact://video" }], artifactRefs: ["artifact://video"],
    }, at));
  const snapshot = async () => Promise.all(tables.map(table => repo.list(table)));
  return { call, create, finish, snapshot };
}

test("sync delegation writes roll back every child row and converge on one concurrent request", () => atomicWrites("sync"));
test("async delegation writes roll back every child row and converge on one concurrent request", () => atomicWrites("async"));

async function atomicWrites(mode: "sync" | "async") {
  const db = await storage(mode);
  const expectAborted = async (work: Promise<unknown>, trigger: string) => {
    if (mode === "sync") await expect(work).rejects.toThrow(trigger);
    else await expect(work).rejects.toMatchObject({
      code: "PROVIDER_UNAVAILABLE", detail: { reason: expect.stringContaining(trigger) },
    });
  };
  try {
    const { create, finish, call, snapshot } = commands(professorDevelopmentRepository(db));
    const upstream = await create("source");
    const args = { dependencies: [{ delegationId: upstream.delegationId, relation: "research_basis" }] };
    const before = await snapshot();
    // Actual SQLite aborts after writing the edge, request body, context and receipt.
    await db.exec(`CREATE TRIGGER abort_request BEFORE INSERT ON delegations
      WHEN NEW.request_id='retry' AND EXISTS (SELECT 1 FROM delegation_receipts WHERE delegation_id=NEW.id)
      BEGIN SELECT RAISE(ABORT, 'abort_request'); END`);
    await expectAborted(create("retry", args), "abort_request");
    expect(await snapshot()).toEqual(before);
    await db.exec("DROP TRIGGER abort_request");
    const attempts = await Promise.all(Array.from({ length: 8 }, () => create("retry", args)));
    const first = attempts[0]!;
    expect(attempts).toEqual(Array(8).fill(first));
    const { delegationId, receiptId } = first;
    expect((await call("receipt", { delegationId, receiptId })).receipt.requestId).toBe("retry");
    const created = await snapshot();
    expect(created.map(rows => rows.length)).toEqual([2, 2, 1, 0, 2, 2, 0]);
    await expect(create("retry", { ...args, body: "Changed" })).rejects.toThrow("DELEGATION_REQUEST_CONFLICT");
    // Force failure only after the new reply, both bodies, evidence and context exist.
    await db.exec(`CREATE TRIGGER abort_result BEFORE INSERT ON delegation_receipts
      WHEN NEW.status='completed' AND EXISTS (SELECT 1 FROM delegation_replies WHERE delegation_id=NEW.delegation_id)
      BEGIN SELECT RAISE(ABORT, 'abort_result'); END`);
    await expectAborted(finish(delegationId, "Evidence"), "abort_result");
    expect(await snapshot()).toEqual(created);
    await db.exec("DROP TRIGGER abort_result");
    const reply = await finish(delegationId, "Evidence");
    expect((await call("reply", { delegationId })).reply.replyId).toBe(reply.replyId);
    expect((await snapshot()).map(rows => rows.length)).toEqual([2, 3, 1, 1, 4, 3, 1]);
  } finally { await db.close(); }
}

test("delegation dependencies reject project escapes and grant revocation fences existing and new access", async () => {
  const db = await storage("sync");
  try {
    const repo = professorDevelopmentRepository(db);
    const { create, snapshot } = commands(repo);
    const local = await create("source");
    const other = commands(repo, "different-project");
    const foreign = await other.create("source");
    const reply = await other.finish(foreign.delegationId, "private");
    const before = await snapshot();
    for (const delegationId of [foreign.delegationId, local.delegationId]) {
      await expect(create("denied", { dependencies: [
        { delegationId: local.delegationId, relation: "depends_on" },
        { delegationId, replyId: reply.replyId, relation: "research_basis" },
      ] })).rejects.toThrow("DELEGATION_NOT_FOUND");
      expect(await snapshot()).toEqual(before);
    }
    const principal = { role: "professor", principalId: recipientPrincipalId, professorId: recipientPrincipalId, projectId };
    const read = () => delegationCommand(repo, principal, "delegation.get", { projectId, delegationId: local.delegationId });
    expect((await read()).body).toBe("Compare the codecs");
    const [grant] = await repo.list("professor_grants", "professor_id=?", [recipientPrincipalId]);
    await repo.saveProfessorGrant({ ...grant!, revision: Number(grant!.revision) + 1,
      payload: { ...grant!.payload, revokedAt: at } });
    await expect(read()).rejects.toThrow("DELEGATION_FORBIDDEN");
    await expect(create("new-work")).rejects.toThrow("DELEGATION_FORBIDDEN");
    expect(await snapshot()).toEqual(before);
  } finally { await db.close(); }
});

test("disk restart preserves three explicit upstream replies and paginated Markdown bytes", async () => {
  const root = await mkdtemp(join(tmpdir(), "mao-delegation-restart-"));
  const file = join(root, "history.db");
  const markdown = "  # 研究记录 🎞️\r\n\r\n" + ("| task-render | 24 fps | café |  \r\n").repeat(4096) +
    "\r\n```ts\r\nconst example = '𝄞';\r\n```\r\n  ";
  let store: SqliteStore | undefined;
  try {
    store = new SqliteStore(file, file);
    const source = commands(professorDevelopmentRepository(store.db));
    const dependencies = [];
    for (const [id, relation] of [
      ["professor.research", "research_basis"], ["professor.chief_architect", "architecture_basis"],
      ["professor.qa_verification", "verification_basis"],
    ] as const) {
      const { delegationId } = await source.create(id, { recipientPrincipalId: id });
      const { replyId } = await source.finish(delegationId, id === recipientPrincipalId ? markdown : relation);
      dependencies.push({ delegationId, replyId, relation, artifactId: "artifact://video" });
    }
    const request = { recipientPrincipalId: "professor.factory_systems", dependencies };
    const child = await source.create("assemble", request);
    const first = await source.call("reply", { ...dependencies[0], limit: 8192 });
    expect(first.nextCursor).toBeTruthy();
    store.close();
    store = new SqliteStore(file, file);
    const restored = commands(professorDevelopmentRepository(store.db));
    expect(await restored.create("assemble", request)).toEqual(child);
    const graph = await restored.call("lineage", { delegationId: child.delegationId });
    expect(graph.items).toHaveLength(3);
    for (const { delegationId, ...edge } of dependencies)
      expect(graph.items).toContainEqual(expect.objectContaining({ ...edge, upstreamDelegationId: delegationId }));
    let page = first, full = first.body;
    while (page.nextCursor) {
      page = await restored.call("reply", { ...dependencies[0], limit: 8192, cursor: page.nextCursor });
      expect(page.bodyDigest).toBe(first.bodyDigest);
      expect(page.body.length).toBeGreaterThan(0);
      full += page.body;
      expect(full.length).toBeLessThanOrEqual(markdown.length);
    }
    expect(full).toBe(markdown);
    expect(first.bodyDigest).toBe(digestBytes(new TextEncoder().encode(markdown)));
  } finally { store?.close(); await rm(root, { recursive: true, force: true, maxRetries: 3 }); }
});
