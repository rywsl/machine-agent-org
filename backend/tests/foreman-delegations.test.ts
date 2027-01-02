import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OfficialSpawn } from "../src/harness";
import type { ProfessorExecutor } from "../src/professor-runtime";
import { openForemanMailbox } from "../src/foreman-mailbox";
import { request } from "../src/legacy/factoryctl";
import { professorDelegationToolIds, professorPerfEngineeringToolIds, professorPerfToolIds } from "../src/professor-catalog";
import { perfOperations } from "../src/performance-contract";
import { engineeringOperations } from "../src/performance-engineering-contract";
import { locales } from "../../shared/locales";
import { platformPromptFiles } from "../src/platform-contract";

test("all mounted Foreman mailbox guides explain dependency references without embedding historical replies", () => {
  for (const locale of locales) {
    const guide = platformPromptFiles("foreman", locale)["contract/foreman/mailbox.md"];
    for (const term of ["delegation.create", "dependencies", "delegationId", "replyId", "relation", "delegation.lineage", "delegation.reply",
      "foreman.skills.catalog", "foreman.skills.load", "professor.perf", "perf.study", "perf.overview", "perf.benchmark"])
      expect(guide).toContain(term);
  }
});

test("Foreman discovers all Perf and engineering tools while plan mode fences every write", async () => {
  let execute = false;
  const mailbox = openForemanMailbox({
    inboxId: "turn", projectId: "project", systems: new Set(["sys"]), projectSystem: () => "sys",
    ownsClaim: () => true, canWrite: () => execute, delegation: async () => ({ accepted: true }),
  }, async () => { throw new Error("no business HTTP needed"); });
  try {
    const send = (op: string, args = {}) => request(op, args, { ctl: mailbox.root, timeoutMs: 5000 });
    const contracts = { ...perfOperations, ...engineeringOperations };
    for (const mode of [false, true]) {
      execute = mode;
      const catalog = (await send("management.capabilities")).result as {
        items: Array<{ op: string; available: boolean; parameters: { required: string[]; optional: string[] } }>;
      };
      for (const op of [...professorPerfToolIds, ...professorPerfEngineeringToolIds]) {
        expect(catalog.items.filter(entry => entry.op === op).length).toBeGreaterThanOrEqual(1);
        if (op !== "research.search" && op !== "research.fetch") expect(contracts[op]).toBeDefined();
      }
      for (const [op, contract] of Object.entries(contracts)) {
        if (op.startsWith("research.")) continue;
        const item = catalog.items.find(entry => entry.op === op);
        expect(item).toMatchObject({ available: mode || !contract.write || op.startsWith("research."), scope: "project", effect: contract.write ? "write" : "read",
          parameters: { required: contract.required, optional: contract.optional } });
      }
      expect((await send("perf.study", { title: "CPU profile", requestId: "1" })).ok).toBe(mode);
      expect((await send("perf.profile", { runId: "benchmark-run" })).ok).toBe(true);
      expect((await send("perf.study", { title: "CPU", requestId: "2", principalKind: "human" })).ok).toBe(false);
      expect((await send("perf.overview", { projectId: "other" })).ok).toBe(false);
    }
  } finally { await mailbox.stop(); mailbox.remove(); }
});

test("Foreman delegation discovery follows claim, plan and consultation fences and never traces a raw result", async () => {
  const trace: unknown[] = [];
  let claimed = true;
  const mailbox = openForemanMailbox({
    inboxId: "turn", projectId: "project", systems: new Set(["sys"]), projectSystem: () => "sys",
    ownsClaim: () => claimed, canWrite: () => false, onOperation: record => { trace.push(record); },
    delegation: async () => ({ body: "private-original-body" }),
  }, async () => { throw new Error("no business HTTP needed"); });
  try {
    const send = (op: string, args = {}) => request(op, args, { ctl: mailbox.root, timeoutMs: 3000 });
    const available = await send("management.capabilities", { prefix: "delegation." });
    const items = (available.result as { items: {op: string; available: boolean}[] }).items;
    expect(items.map(item => item.op).sort()).toEqual([...professorDelegationToolIds].sort());
    expect(items.filter(item => !item.available).map(item => item.op).sort()).toEqual(["delegation.create", "delegation.followup"]);
    expect(await send("delegation.get", { delegationId: "a" })).toMatchObject({ ok: true, result: { body: "private-original-body" } });
    expect(await send("delegation.get", { delegationId: "a", projectId: "outside" })).toMatchObject({ ok: false });
    expect(await send("delegation.create", { recipientPrincipalId: "professor.research", body: "blocked" })).toMatchObject({ ok: false });
    expect(await send("delegation.inbox", { senderId: "false" })).toMatchObject({ ok: false });
    expect(JSON.stringify(trace)).not.toContain("private-original-body");
    claimed = false;
    expect(await send("delegation.inbox")).toMatchObject({ ok: false, error: { code: "FOREMAN_CLAIM_LOST" } });
  } finally { await mailbox.stop(); mailbox.remove(); }
});

async function exerciseMailbox(mode: "sync" | "async") {
  const { createApp } = await import("../src/server");
  const { createAsyncApp } = await import("../src/async-server");
  const root = await mkdtemp(join(tmpdir(), "mao-foreman-delegation-"));
  const replies: Awaited<ReturnType<typeof request>>[] = [];
  const performance: Awaited<ReturnType<typeof request>>[] = [];
  const task = "Check external frame formats";
  const original = "# Evidence\n\n  whitespace retained\n";
  let executions = 0;
  let consultation = false;
  const executor: ProfessorExecutor = async () => {
    executions++;
    return { originalBody: original, output: { recommendation: "test" } };
  };
  const spawn: OfficialSpawn = async (_, options) => {
    const ask = async (op: string, args: Record<string, unknown>) =>
      replies.push(await request(op, args, { ctl: options.foremanMailbox!, timeoutMs: 5000 }));
    const output = (text: string, session_id: string) => {
      const events = [
        { type: "assistant", message: { content: [{ type: "text", text }] } },
        { type: "result", result: text, session_id },
      ];
      return { stdout: new Response(events.map(event => JSON.stringify(event)).join("\n") + "\n").body!, kill() {} };
    };
    if (consultation) {
      await ask("perf.overview", {});
      await ask("delegation.inbox", {});
      await ask("delegation.create", { recipientPrincipalId: "professor.research", body: "cannot inherit management authority" });
      await ask("business.run", { systemId: "forbidden" });
      return output("additional advice", "advice");
    }
    const args = { recipientPrincipalId: "professor.research", body: task, requestId: "research-1" };
    await ask("management.help", { op: "delegation.create" });
    await ask("delegation.create", { ...args, senderPrincipalId: "professor.alien" });
    await ask("delegation.create", { ...args, projectId: "other-project" });
    await ask("delegation.create", args);
    await ask("delegation.create", args);
    await ask("delegation.outbox", {});
    const command = async (op: string, params: Record<string, unknown>) => {
      const response = await request(op, params, { ctl: options.foremanMailbox!, timeoutMs: 5000 });
      performance.push(response);
      return response.result;
    };
    const professorId = "professor.perf";
    const index = await command("foreman.skills.catalog", { professorId, limit: 50 }) as {
      entries: Array<{ skillId: string; versionId: string; digest: string }>;
    };
    const entry = index?.entries.find(item => item.skillId === "mao.skill.perf.baseline");
    if (entry) {
      const pick = { professorId, skillId: entry.skillId, versionId: entry.versionId, digest: entry.digest, requestId: "load-baseline" };
      await command("foreman.skills.load", { ...pick, digest: "stale" });
      await command("foreman.skills.load", pick);
      await command("foreman.skills.load", pick);
    }
    const study = { title: "Video pipeline latency", requestId: "perf-study" };
    await command("perf.study", study);
    await command("perf.study", study);
    await command("perf.overview", {});
    await command("production.read", {});
    return output("delegated", "foreman-1");
  };
  const sync = mode === "sync" ? createApp({
    dbPath: ":memory:", legacyPath: ":memory:", storageRoot: root, dispatchWork: false, professor: { executor },
    runtime: { health: async () => ({ available: true, platform: "linux", executable: "fixture", machine: null, rootless: null }) },
    foreman: { spawn },
  }) : undefined;
  const app = sync ?? createAsyncApp({ root, env: { MAO_STORAGE_MODE: "local", MAO_SQLITE_DSN: "sqlite://:memory:" },
    ensureRuntime: async () => {}, spawn, professor: { executor } });
  try {
    const store = await app.store;
    const system = await store.createBusinessSystem({ name: "Video" });
    const project = "createProject" in store
      ? await store.createProject({ name: "Video", businessSystemId: system.id })
      : store.createIntake({ name: "Video", business_system_id: system.id, skip_default_units: true });
    await store.saveHarnessProfile({ role: "foreman", runtime: "claude-code", model: "fixture", mode: "session", baseUrl: "" });
    const response = await app.fetch(new Request("http://localhost/api/web/talk", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "Build a video line", business_system_id: system.id, project_id: project.id,
        metadata: { foreman_principal_id: "forged" } }),
    }));
    expect(response.status).toBe(sync ? 201 : 202);
    const inboxId = (await response.json() as { foremanTurn: {id: string} }).foremanTurn.id;
    if (sync) await sync.foreman.dispatch(inboxId);
    for (let i = 0; i < 600 && (await store.getForemanMessage(inboxId))?.status !== "done"; i++) await Bun.sleep(20);
    expect(replies[0]).toMatchObject({ ok: true, result: { items: [{ available: true }] } });
    expect(replies[1]?.ok).toBe(false);
    expect(replies[2]?.ok).toBe(false);
    for (const result of replies.slice(3)) expect(result).toMatchObject({ ok: true });
    expect(replies.length).toBe(6);
    expect(performance[0]).toMatchObject({ ok: true });
    if (performance[0].ok) expect(JSON.stringify(performance[0])).not.toContain("Record commit, source and dataset digests");
    expect(performance[1]).toMatchObject({ ok: false, error: { code: "FOREMAN_SKILL_STALE" } });
    expect(performance[2]).toMatchObject({ ok: true, result: {
      recommendedProfessorId: "professor.perf", skillId: "mao.skill.perf.baseline", content: expect.stringContaining("Record commit, source and dataset digests"),
    } });
    expect(performance[3].result).toEqual(performance[2].result);
    for (const item of performance.slice(4)) expect(item).toMatchObject({ ok: true });
    expect(performance).toHaveLength(8);
    expect(JSON.stringify(performance[6].result)).toContain("Video pipeline latency");
    const repository = store.professorDevelopment;
    const loaded = await repository.list("professor_audit_events", "action=? AND project_id=?", ["foreman.skill.load", project.id]);
    expect(loaded).toHaveLength(1);
    expect(loaded[0].payload).toMatchObject({ runId: inboxId, professorId: "professor.perf", actorId: "foreman", target: "mao.skill.perf.baseline" });
    const context = await repository.list("delegation_context_snapshots", "project_id=?", [project.id]);
    expect(context.some(item => JSON.stringify(item.payload.skills ?? []).includes(String(loaded[0].payload.receiptId)))).toBe(true);
    for (let i = 0; i < 150 && (await repository.list("delegation_replies")).length < 2; i++) await Bun.sleep(20);
    const entries = await repository.list("delegations");
    const parent = entries.find(row => row.payload.recipientPrincipalKind === "foreman")!;
    const child = entries.find(row => row.payload.recipientPrincipalId === "professor.research")!;
    expect(entries.length).toBe(2);
    expect(parent.payload).toMatchObject({ projectId: project.id, senderPrincipalId: "local:human", rootTaskId: inboxId });
    expect(child.payload).toMatchObject({ parentDelegationId: parent.id, projectId: project.id,
      senderPrincipalId: "foreman", recipientPrincipalId: "professor.research" });
    expect((await repository.get("delegation_bodies", String(parent.payload.requestRef)))?.payload.body).toBe("Build a video line");
    expect((await repository.get("delegation_bodies", String(child.payload.requestRef)))?.payload.body).toBe(task);
    const results = await repository.list("delegation_replies");
    const result = results.find(row => row.payload.delegationId === child.id)!;
    expect((await repository.get("delegation_bodies", String(result.payload.originalBodyRef)))?.payload.body).toBe(original);
    expect(executions).toBe(1);
    consultation = true;
    const { createDelegation } = await import("../src/delegation-service");
    const { dispatchForemanDelegation } = await import("../src/foreman-delegations");
    const { withReviewTransaction } = await import("../src/human-lock-context");
    const consultationTask = await withReviewTransaction(repository, tx => createDelegation(tx, {
      projectId: project.id, senderPrincipalId: "professor.research", senderPrincipalKind: "professor",
      recipientPrincipalId: "foreman", recipientPrincipalKind: "foreman", parentDelegationId: child.id,
      body: "Does the target run on GPU?", requestId: "clarify-gpu",
    }, store.timestamp()));
    await dispatchForemanDelegation(repository, consultationTask.delegationId);
    await dispatchForemanDelegation(repository, consultationTask.delegationId);
    const consultationInboxId = "professor-delegation-" + consultationTask.delegationId;
    if (sync) await sync.foreman.dispatch(consultationInboxId);
    for (let i = 0; i < 300 && !(await repository.get("delegations", consultationTask.delegationId))?.payload.latestReplyId; i++)
      await Bun.sleep(20);
    expect(replies.slice(6)).toMatchObject([
      { ok: false, error: { code: "FOREMAN_MAILBOX_READ_ONLY" } },
      { ok: true }, { ok: false }, { ok: false, error: { code: "FOREMAN_MAILBOX_READ_ONLY" } },
    ]);
    const consultationReplies = (await repository.list("delegation_replies")).filter(row => row.payload.delegationId === consultationTask.delegationId);
    expect(consultationReplies).toHaveLength(1);
    expect((await repository.get("delegation_bodies", String(consultationReplies[0].payload.originalBodyRef)))?.payload.body).toBe("additional advice");
    expect(executions).toBe(1);
  } finally {
    await app.shutdown();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

test("sync Foreman Harness mailbox links the authenticated request to the Professor run and exact reply", { timeout: 30_000 }, () => exerciseMailbox("sync"));
test("async Foreman Harness mailbox links the authenticated request to the Professor run and exact reply", { timeout: 30_000 }, () => exerciseMailbox("async"));

test("Foreman append and plan execution keep explicit message parents and roll back failed reply settlement", async () => {
  const { createApp } = await import("../src/server");
  const { foremanDelegationTurn } = await import("../src/foreman-delegations");
  const app = createApp({ dbPath: ":memory:", legacyPath: ":memory:", dispatchWork: false });
  const { store } = app;
  try {
    const system = store.createBusinessSystem({ name: "Video" });
    const project = store.createIntake({ name: "Video", business_system_id: system.id, skip_default_units: true });
    const submit = async (text: string, extra = {}) => {
      const response = await app.fetch(new Request("http://localhost/api/web/talk", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ text, business_system_id: system.id, project_id: project.id, ...extra }),
      }));
      return (await response.json() as { foremanTurn: {id: string} }).foremanTurn.id;
    };
    const repo = store.professorDevelopment;
    async function claim(id: string) {
      const envelope = store.claimForemanMessage(id, "worker")!;
      return foremanDelegationTurn({ repo, envelope, claimToken: "worker", projectId: project.id, businessSystemId: system.id,
        metadata: store.talkMessageMetadata(envelope.messageId), interactionId: "interaction:" + id,
        getMessage: key => store.getForemanMessage(key), getPlan: key => store.getForemanPlan(key), now: () => store.timestamp(),
      });
    }
    const id = await submit("Original requirement");
    const first = await claim(id);
    const settleDelegation = await first.prepareSync("R1");
    store.db.exec("CREATE TRIGGER fail_reply BEFORE INSERT ON delegation_replies BEGIN SELECT RAISE(ABORT, 'injected'); END;");
    expect(() => store.finishForemanTurn(id, { claimToken: "worker", reply: { body: "R1", metadata: {} }, settleDelegation })).toThrow("injected");
    expect(store.getForemanMessage(id)?.status).toBe("claimed");
    expect(await repo.list("delegation_replies")).toHaveLength(0);
    expect(await repo.list("delegation_bodies")).toHaveLength(1);
    store.db.exec("DROP TRIGGER fail_reply");
    store.finishForemanTurn(id, { claimToken: "worker", reply: { body: "R1", metadata: {} }, settleDelegation });
    const original = (await repo.list("delegations"))[0];
    await expect(first.command("delegation.search", { projectId: project.id }, "stale")).rejects.toThrow("DELEGATION_RUN_FENCED");
    expect(await submit("Additional requirement", { append_to_inbox_id: id })).toBe(id);
    const second = await claim(id);
    store.finishForemanTurn(id, { claimToken: "worker", reply: { body: "R2", metadata: {} }, settleDelegation: await second.prepareSync("R2") });
    const appended = (await repo.list("delegations")).find(row => row.payload.parentDelegationId === original.id)!;
    expect((await repo.get("delegation_bodies", String(original.payload.requestRef)))?.payload.body).toBe("Original requirement");
    expect((await repo.get("delegation_bodies", String(appended.payload.requestRef)))?.payload.body).toBe("Additional requirement");
    expect(await repo.list("delegation_replies")).toHaveLength(2);
    await app.fetch(new Request("http://localhost/api/v1/foreman/plan-mode", {
      method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled: true }),
    }));
    const planId = await submit("Design a pipeline");
    const planning = await claim(planId);
    store.saveForemanPlan(planId, "worker", { status: "ready", body: "Plan version 1", entries: [], nativeReview: false });
    store.finishForemanTurn(planId, { claimToken: "worker", reply: { body: "Plan ready", metadata: {} },
      settleDelegation: await planning.prepareSync("Plan ready") });
    const response = await app.fetch(new Request("http://localhost/api/v1/foreman/inbox/" + planId + "/plan/execute", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ version: 1 }),
    }));
    expect(response.status).toBe(200);
    const execution = (await response.json() as { plan: { executionInboxId: string } }).plan.executionInboxId;
    await claim(execution);
    const records = await repo.list("delegations");
    const plan = records.find(item => item.payload.recipientRunId === planId)!;
    const approved = records.find(item => item.payload.recipientRunId === execution)!;
    expect(approved.payload.parentDelegationId).toBe(plan.id);
    expect((await repo.get("delegation_bodies", String(approved.payload.requestRef)))?.payload.body).toBe("Design a pipeline");
    expect((await repo.list("delegation_context_snapshots")).find(item => item.payload.delegationId === approved.id)?.payload)
      .toMatchObject({ planId, planRevision: 1, planBody: "Plan version 1" });
  } finally { await app.shutdown(); }
});
