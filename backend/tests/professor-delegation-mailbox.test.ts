import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { SqliteStore } from "../src/db";
import { delegationCommand, dispatchDelegation } from "../src/delegation-service";
import { harnessProcessCommand, supportsContainerMounts, type HarnessSessionRequest } from "../src/harness";
import { professorDelegationToolIds } from "../src/professor-catalog";
import { defaultProfessorCatalog, seedDefaultProfessorsSync } from "../src/professor-defaults";
import { openProfessorDelegationMailbox } from "../src/professor-delegation-mailbox";
import { professorDevelopmentRepository } from "../src/professor-development-store";
import { professorHarnessExecutor } from "../src/professor-harness";
import { professorMailboxHelper, professorMailboxPermission } from "../src/professor-mailbox-permission";
import { ProfessorRuntime, ProfessorRuntimeWorker } from "../src/professor-runtime";
import { replay } from "./harness-matrix/replay";
import { replayCodexInbox } from "./professor-mailbox-codex.fixture";

const projectId = "p";
const foreman = { role: "foreman" as const, principalId: "foreman", projectId };

function fixture() {
  const store = new SqliteStore(":memory:", ":memory:");
  const repository = professorDevelopmentRepository(store.db);
  const runtime = new ProfessorRuntime(store.db);
  const sessions: { prompt: string; root: string; argv: string[] }[] = [];
  const executor = professorHarnessExecutor({
    profile: { runtime: "codex", interfaceType: "official-cli", model: "fixture", cwd: process.cwd() },
    spawn(argv, options) {
      const prompt = argv.at(-1)!;
      const root = options.env.MAO_PROFESSOR_MAILBOX!;
      sessions.push({ prompt, root, argv });
      const child = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "professor-delegation-mailbox.fixture.ts")], {
        env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...options.env },
        stdin: new TextEncoder().encode(prompt), stdout: "pipe", stderr: "inherit", windowsHide: true,
      });
      return { stdout: child.stdout, exited: child.exited, kill: () => child.kill() };
    },
  });
  const worker = new ProfessorRuntimeWorker(runtime, { maxConcurrent: 1, executor });
  const call = (op: string, args: Record<string, unknown>) => delegationCommand(repository, foreman, op, { projectId, ...args });
  const start = async (professorId: string, task: string) => runtime.start({ professorId, projectId, task,
    permissionDigest: "fixture", effort: "high", taskId: "task-" + professorId + "-" + task, executionSource: "foreman" });
  return { store, runtime, repository, sessions, worker, call, start };
}

test("Professor CLI Harness reads Research lineage, unabridged reply, context and evidence, then asks a direct followup", { timeout: 90_000 }, async () => {
  const { store, sessions, call, repository, runtime, worker } = fixture();
  try {
    const research = (await call("delegation.create", { requestId: "r1", recipientPrincipalId: "professor.research", body: "research" })).delegation;
    await dispatchDelegation(repository, research.delegationId, runtime, worker);
    await worker.drain();
    const original = await call("delegation.reply", { delegationId: research.delegationId });
    expect(original.body).toEqual("\n  " + JSON.stringify({
      report: "# Video\r\n测试源，保留尾随空格  \n", sources: ["https://example.test/video-42"],
      evidence: ["artifact://benchmark/video-42"], throughput: 42,
    }, null, 2) + "\n ");
    const replyId = original.reply.replyId;
    const factory = (await call("delegation.create", { requestId: "d2", body: "factory",
      recipientPrincipalId: "professor.factory_systems", dependencies: [{ delegationId: research.delegationId, replyId, relation: "research_basis" }] })).delegation;
    await dispatchDelegation(repository, factory.delegationId, runtime, worker);
    await worker.drain();
    const initial = sessions[1]!.prompt;
    for (const absent of [research.delegationId, replyId, "video-42", "保留尾随空格", "research_basis", "prlease-"]) expect(initial).not.toContain(absent);
    expect(initial).toContain(factory.delegationId);
    expect(initial).toContain('"senderPrincipalId":"foreman"');
    const answer = await call("delegation.reply", { delegationId: factory.delegationId });
    const result = answer.structuredResult;
    expect(result).toMatchObject({ source: research.delegationId, replyId, request: "research", capacity: 84,
      sourceDigest: createHash("sha256").update(original.body).digest("hex"),
      operations: ["delegation.lineage", "delegation.get", "delegation.reply", "delegation.context", "delegation.evidence", "delegation.followup"] });
    expect(result.context.length).toBeGreaterThan(0);
    expect(result.evidence.length).toBeGreaterThan(0);
    const supplement = await call("delegation.reply", { delegationId: result.followup });
    expect(supplement.structuredResult).toMatchObject({ memory: "8 GB", replyTo: replyId });
    expect(supplement.structuredResult.context).toBeGreaterThan(0);
    expect(supplement.reply.replyId).not.toBe(replyId);
    expect(supplement.delegation.senderPrincipalId).toBe("professor.factory_systems");
    expect(supplement.delegation.recipientPrincipalId).toBe("professor.research");
    expect((await call("delegation.reply", { delegationId: research.delegationId, replyId })).body).toBe(original.body);
    expect(sessions).toHaveLength(3);
    expect(sessions.every(item => !existsSync(item.root))).toBe(true);
  } finally { store.db.close(); }
});

test("Built-in and custom Professor Harnesses discover a run-local CLI while simple turns can skip it", { timeout: 90_000 }, async () => {
  const { store, sessions, repository, worker, start } = fixture();
  try {
    const custom = "professor.fixture";
    await repository.saveProfessorAgent({ id: custom, status: "active", revision: 1,
      payload: { id: custom, name: "Fixture", kind: "custom", status: "active", scope: "project", projectId } });
    seedDefaultProfessorsSync(store.db);
    const ids: string[] = [...defaultProfessorCatalog.map(item => item.id), custom];
    for (const id of ids) {
      const run = await start(id, "discover");
      const completed = await worker.dispatch(run.id!);
      expect(completed.error).toBeUndefined();
      expect(completed.output).toEqual({ operations: ["delegation.inbox"] });
      const { prompt, root, argv } = sessions.at(-1)!;
      for (const tool of professorDelegationToolIds) expect(prompt).toContain(tool + "(");
      if (process.platform === "win32") {
        expect(argv).toContain("sandbox_workspace_write.writable_roots=[]");
        expect(argv).toContain('mcp_servers.mao_professor.tools.mailbox.approval_mode="approve"');
        expect(prompt).not.toContain("professor-mailbox.mjs");
      } else expect(argv).toContain("sandbox_workspace_write.writable_roots=" + JSON.stringify([join(root, "requests")]));
      expect(argv).not.toContain("--dangerously-bypass-approvals-and-sandbox");
      expect(existsSync(root)).toBe(false);
    }
    const simple = await start(custom, "simple");
    expect((await worker.dispatch(simple.id!)).output).toEqual({ answer: 42, calls: 0 });
    expect(sessions).toHaveLength(ids.length + 1);
    expect(new Set(sessions.map(item => item.root)).size).toBe(sessions.length);
  } finally { store.db.close(); }
});

test("A thousand unrelated DAG entries do not grow Professor CLI prompts or launch history readers", { timeout: 120_000 }, async () => {
  const { store, sessions, call, runtime, worker } = fixture();
  try {
    const simple = async (taskId: string) => {
      const run = await runtime.start({ professorId: "professor.backend_developer", projectId, task: "simple", taskId,
        permissionDigest: "fixture", effort: "high", executionSource: "foreman" });
      const completed = await worker.dispatch(run.id!);
      expect(completed.output).toEqual({ answer: 42, calls: 0 });
      return sessions.at(-1)!.prompt;
    };
    const before = await simple("simple-1");
    let previous: string | undefined;
    for (let index = 0; index < 1_000; index++) {
      const entry = await call("delegation.create", {
        requestId: "history-" + index, recipientPrincipalId: "professor.research",
        body: "history-only-marker-" + index + " " + "research ".repeat(20),
        ...(index % 8 && previous ? { dependencies: [{ delegationId: previous, relation: "depends_on" }] } : {}),
      });
      previous = entry.delegation.delegationId;
    }
    const after = await simple("simple-2");
    expect(after).not.toContain("history-only-marker");
    expect(after).not.toContain(previous!);
    expect(after.length).toBe(before.length);
    expect(sessions).toHaveLength(2);
    expect((await runtime.list()).length).toBe(2);
  } finally { store.db.close(); }
});

test("Live Professor mailbox rejects actor forgery, project escape, disabled tools and stale leases", { timeout: 90_000 }, async () => {
  const { store, repository, runtime, start } = fixture();
  try {
    const professorId = "professor.research";
    const run = await start(professorId, "fence");
    const completed = await runtime.execute(run.id!, async context => {
      const controller = new AbortController();
      const mailbox = await openProfessorDelegationMailbox({ ...context, signal: controller.signal });
      const helper = professorMailboxHelper(mailbox.root!, false);
      async function invoke(op: string, args = {}) {
        const child = Bun.spawn([process.execPath, "--no-env-file", helper, op, JSON.stringify(args)], {
          env: { ...process.env, ...mailbox.env }, stdout: "pipe", stderr: "inherit", windowsHide: true,
        });
        return await new Response(child.stdout).json() as { ok: boolean; error?: { code: string } };
      }
      try {
        expect((await invoke("delegation.inbox")).ok).toBe(true);
        for (const fields of [{ senderId: "foreman" }, { projectId: "elsewhere" }, { leaseToken: "forged" }]) {
          expect((await invoke("delegation.inbox", fields)).error?.code).toBe("DELEGATION_FORBIDDEN");
        }
        expect((await invoke("management.help")).error?.code).toBe("DELEGATION_FORBIDDEN");
        const tool = (await repository.list("professor_tool_bindings", "professor_id=? AND tool_id=?", [professorId, "delegation.inbox"]))[0]!;
        await repository.saveProfessorToolBinding({ ...tool, status: "disabled", revision: 2, payload: { ...tool.payload, enabled: false } });
        expect((await invoke("delegation.inbox")).error?.code).toBe("DELEGATION_FORBIDDEN");
        const claim = (await repository.get("professor_run_claims", context.runId + ":" + context.generation))!;
        try {
          await repository.saveProfessorRunClaim({ ...claim, payload: { ...claim.payload, leaseToken: "rotated" } });
          expect((await invoke("delegation.outbox")).error?.code).toBe("DELEGATION_RUN_FENCED");
        } finally { await repository.saveProfessorRunClaim(claim); }
        controller.abort();
        expect((await invoke("delegation.outbox")).error?.code).toBe("DELEGATION_FORBIDDEN");
      } finally { await mailbox.close(); }
      return { output: "tested" };
    });
    expect(completed.error).toBeUndefined();
    expect(completed.output).toBe("tested");
  } finally { store.db.close(); }
});

test("Professor container only mounts the run's requests writable and responses read-only", async () => {
  const { store, repository } = fixture();
  const containerImage = "fixture@sha256:" + "a".repeat(64);
  try {
    const mailbox = await openProfessorDelegationMailbox({
      runId: "mount-check", generation: 1, repository, projectId, professorId: "professor.research",
      leaseToken: "host-only", signal: new AbortController().signal, prompt: "", input: {}, snapshot: {} as never,
    }, { containerImage });
    try {
      expect(mailbox.contract).toContain("/factory/operator/responses/professor-mailbox.mjs");
      expect(mailbox.contract).not.toContain(mailbox.root!);
      expect(mailbox.env).toEqual({ MAO_PROFESSOR_MAILBOX: "/factory/operator" });
      const command = () => harnessProcessCommand(["codex"], { env: mailbox.env, containerImage, operatorMailbox: mailbox.root }).command;
      if (!supportsContainerMounts()) expect(command).toThrow("canonical local container directory");
      else {
        const argv = command();
        expect(argv).toContain(`type=bind,source=${join(mailbox.root!, "requests")},target=/factory/operator/requests`);
        expect(argv).toContain(`type=bind,source=${join(mailbox.root!, "responses")},target=/factory/operator/responses,readonly`);
      }
    } finally { await mailbox.close(); }
  } finally { store.db.close(); }
});

test("ACP gives single-use permission only to the Professor helper with literal typed arguments", () => {
  const request = { professorMailbox: true, operatorMailbox: "/host/private", containerImage: "image" } as HarnessSessionRequest;
  const permit = professorMailboxPermission(request);
  const helper = professorMailboxHelper(request.operatorMailbox!, true);
  function check(id: string, command: unknown) {
    return permit({ sessionId: "s", toolCall: { kind: "execute", toolCallId: id, rawInput: { command } },
      options: [{ kind: "allow_once", optionId: "once" }] }, "s");
  }
  const literal = `bun "${helper}" delegation.inbox '{}'`;
  expect(check("a", literal)).toBe("once");
  expect(check("a", literal)).toBeUndefined();
  expect(check("b", ["bun", helper, "delegation.search", "{}"])).toBe("once");
  for (const command of [literal + "; whoami", literal.replace("inbox", "inbox && ls"), literal.replace(helper, "/other"),
    literal.replace("delegation.inbox", "management.help"), literal.replace("'{}'", "$(echo {})")]) {
    expect(check(command, command)).toBeUndefined();
  }
});

test("Professor ACP session performs the discovered CLI call through an allow-once handshake without MCP schemas", { timeout: 90_000 }, async () => {
  const { store, runtime, start } = fixture();
  try {
    const run = await start("professor.research", "inspect");
    let command: string[] = [];
    const peer = replay("codex", async (rpc, ctx) => {
      if (rpc.method === "session/new") {
        expect(rpc.params.mcpServers).toEqual([]);
        expect(rpc.params.additionalDirectories).toEqual([join(ctx.options.operatorMailbox!, "requests")]);
        expect(ctx.options.cwd).toBe(join(ctx.options.operatorMailbox!, "workspace"));
      }
      if (rpc.method === "session/prompt") {
        const prompt = rpc.params.prompt.map((part: { text: string }) => part.text).join("");
        const helper = prompt.match(/bun "([^"]+professor-mailbox\.mjs)" <operation>/)?.[1];
        expect(helper).toBe(professorMailboxHelper(ctx.options.operatorMailbox!, false));
        command = [process.execPath, helper, "delegation.inbox", "{}"];
        ctx.send({ id: "permit-inbox", method: "session/request_permission", params: {
          sessionId: ctx.sessionId, toolCall: { toolCallId: "inbox-1", kind: "execute", rawInput: { command } },
          options: [{ kind: "allow_once", optionId: "once" }],
        } });
        return true;
      }
      if (rpc.id === "permit-inbox") {
        expect(rpc.result.outcome).toEqual({ outcome: "selected", optionId: "once" });
        const child = Bun.spawn(command, {
          env: { ...process.env, ...ctx.options.env }, stdout: "pipe", stderr: "inherit", windowsHide: true,
        });
        const response = await new Response(child.stdout).json() as any;
        expect(await child.exited).toBe(0);
        expect(response.ok).toBe(true);
        ctx.text(JSON.stringify({ session: ctx.sessionId, found: response.result.items.some((item: any) => item.delegationId === run.delegationId) }));
        ctx.finish();
        return true;
      }
    });
    const executor = professorHarnessExecutor({ profile: { runtime: "codex", interfaceType: "acp", model: "fixture" }, acpSpawn: peer.acpSpawn });
    const result = await runtime.execute(run.id!, executor);
    peer.check();
    expect(result.error).toBeUndefined();
    expect(result.output).toEqual({ session: "session-1", found: true });
    expect(existsSync(peer.launches[0]!.options.operatorMailbox!)).toBe(false);
  } finally { store.db.close(); }
});

if (process.env.MAO_TEST_CODEX_MAILBOX === "1") test("Installed Codex CLI returns scoped Professor inbox evidence to the same turn over loopback", { timeout: 90_000 }, async () => {
  const { store, runtime, start, worker, call } = fixture();
  try {
    const research = await start("professor.research", "research");
    await worker.dispatch(research.id!);
    const original = await call("delegation.reply", { delegationId: research.delegationId });
    const run = await runtime.start({ professorId: "professor.factory_systems", projectId, task: "consult", executionSource: "foreman",
      effort: "high", permissionDigest: "fixture", dependencies: [
        { delegationId: research.delegationId!, replyId: original.reply.replyId, relation: "research_basis" },
      ] });
    let observed: Awaited<ReturnType<typeof replayCodexInbox>> | undefined;
    const completed = await runtime.execute(run.id!, async context => {
      observed = await replayCodexInbox(context);
      return observed.result;
    });
    expect(completed.error).toBeUndefined();
    expect(observed!.requests).toHaveLength(6);
    expect(observed!.requests[0]).not.toContain(research.delegationId!);
    expect(observed!.requests[0]).not.toContain("video-42");
    expect(observed!.requests.join("")).not.toContain("prlease-");
    expect(completed.output).toMatchObject({ source: research.delegationId, replyId: original.reply.replyId,
      sourceDigest: createHash("sha256").update(original.body).digest("hex"), capacity: 84 });
    expect((completed.output as any).contextCount).toBeGreaterThan(0);
    expect((completed.output as any).evidenceCount).toBeGreaterThan(0);
    expect(completed.status).toBe("completed");
  } finally { store.db.close(); }
});
