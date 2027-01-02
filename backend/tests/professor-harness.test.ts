import { expect, test } from "bun:test";
import { professorHarnessExecutor } from "../src/professor-harness";
import { ProfessorRuntime, ProfessorRuntimeWorker, type ProfessorTurnContext } from "../src/professor-runtime";
import { SqliteStore } from "../src/db";
import { replay } from "./harness-matrix/replay";

function processFor(lines: string[]) {
  const body = new TextEncoder().encode(`${lines.join("\n")}\n`);
  return {
    stdout: new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(body); controller.close(); } }),
    exited: Promise.resolve(0),
    kill() {},
  };
}

const context = {
  runId: "prun-1", generation: 1,
  snapshot: { professorId: "prof-1", promptDigest: "p", skillDigests: [], permissionDigest: "perm", effort: "high", codeRevisions: {}, createdAt: "2026-01-01T00:00:00Z", snapshotDigest: "snap" },
  prompt: "Research the task", input: { taskId: "task-1" }, signal: new AbortController().signal,
} as ProfessorTurnContext;

test("Professor worker follows a Harness-requested escalation exactly once with frozen context at concurrency one", async () => {
  const store = new SqliteStore(":memory:", ":memory:");
  try {
    const runtime = new ProfessorRuntime(store.db);
    const run = await runtime.start({ professorId: "professor.research", projectId: "experiment", task: "Compare two deployment options", taskId: "consult-1",
      executionSource: "foreman", effort: "low", permissionDigest: "permission", skillDigests: ["skill:one"], input: { question: 1 } });
    const commands: string[][] = [];
    const executor = professorHarnessExecutor({
      profile: { runtime: "codex", model: "gpt-6.2-astra", baseUrl: "https://api.openai.com", interfaceType: "official-cli", cwd: process.cwd() },
      spawn: command => {
        commands.push(command);
        const result = commands.length === 1
          ? { kind: "professor.escalate", runId: run.id, generation: 1, reason: "Requires independent experiments" }
          : { done: true };
        return processFor([
          JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Inspecting workload..." } }),
          JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify(result) } }),
          JSON.stringify({ type: "turn.completed" }),
        ]);
      },
    });
    const worker = new ProfessorRuntimeWorker(runtime, { maxConcurrent: 1, executor });
    const [child, duplicate] = await Promise.all([worker.dispatch(run.id!), worker.dispatch(run.id!)]);
    expect(commands).toHaveLength(2);
    expect(commands[0]).toContain('model_reasoning_effort="max"');
    expect(commands[1]).toContain('model_reasoning_effort="ultra"');
    expect(commands[0]).toContain("features.multi_agent=false");
    expect(commands[0]).toContain("features.multi_agent_v2=false");
    expect(commands[1]).toContain("features.multi_agent=true");
    for (const argv of commands) expect(argv.join(" ")).toContain(run.task!);
    expect(commands[0].join(" ")).toContain("professor.escalate");
    expect(child).toMatchObject({ parentRunId: run.id, task: run.task, status: "completed", output: { done: true }, usage: { effectiveEffort: "ultra" } });
    expect(child.snapshot).toMatchObject({ promptDigest: run.snapshot.promptDigest, skillDigests: ["skill:one"], subagentsEnabled: true });
    expect(duplicate.id).toBe(child.id);
    expect(run.delegationId).toBeTruthy();
    expect(child.delegationId).toBe(run.delegationId);
    const delegation = await store.professorDevelopment.get("delegations", run.delegationId!);
    expect(delegation?.payload).toMatchObject({ status: "completed", recipientRunId: child.id, generation: run.generation + 1 });
    const replies = await store.professorDevelopment.list("delegation_replies", "delegation_id=?", [run.delegationId!]);
    expect(replies).toHaveLength(1);
    expect(replies[0]!.payload.runId).toBe(child.id);
    const body = await store.professorDevelopment.get("delegation_bodies", String(replies[0]!.payload.originalBodyRef));
    expect(body?.payload.body).toBe(JSON.stringify({ done: true }));
    const parent = await runtime.get(run.id!);
    expect(parent).toMatchObject({ status: "escalated", escalatedRunId: child.id, usage: { effectiveEffort: "max" } });
    expect(parent!.snapshot).toEqual(run.snapshot);
    expect((await worker.dispatch(run.id!)).id).toBe(child.id);
    expect(commands).toHaveLength(2);
  } finally { store.db.close(); }
});

test("Professor Harness adapter executes an official CLI turn and returns structured output", async () => {
  let argv: string[] = [];
  const executor = professorHarnessExecutor({
    profile: { runtime: "codex", model: "fixture", interfaceType: "official-cli", cwd: process.cwd(), env: {} },
    spawn: (command) => { argv = command; return processFor([
      JSON.stringify({ type: "session.started", session_id: "session-1" }),
      JSON.stringify({ type: "assistant", text: JSON.stringify({ ok: true, task: "task-1" }) }),
      JSON.stringify({ type: "result", result: "" }),
    ]); },
  });
  const result = await executor(context);
  expect(argv[0]).toBe("codex");
  expect(result.output).toEqual({ ok: true, task: "task-1" });
});

test("Professor Harness adapter reports official failures", async () => {
  const executor = professorHarnessExecutor({
    profile: { runtime: "codex", interfaceType: "official-cli", cwd: process.cwd() },
    spawn: () => processFor([JSON.stringify({ type: "error", message: "provider unavailable" })]),
  });
  await expect(executor(context)).rejects.toThrow();
});

test("Professor ACP negotiates the first live model tiers and preserves exact final reply bytes", async () => {
  for (const complex of [false, true]) {
    const model = "professor-fixture-first-advertisement";
    const originalBody = "  {\"value\": 7}\n";
    const levels = ["low", "xhigh", "ultra"];
    const effort = (currentValue: string) => ({ id: "reasoning_effort", type: "select", currentValue,
      options: levels.map(value => ({ value })) });
    const sim = replay("codex", (rpc, ctx) => {
      if (rpc.method === "session/new") {
        ctx.reply({ sessionId: ctx.sessionId, configOptions: [{ id: "model", type: "select", currentValue: model,
          options: [{ value: model }] }, effort("low")] });
        return true;
      }
      if (rpc.method === "session/set_config_option") {
        ctx.reply({ configOptions: [effort(rpc.params.value)] });
        return true;
      }
      if (rpc.method === "session/prompt") {
        ctx.text(originalBody);
        ctx.finish();
        return true;
      }
    });
    const executor = professorHarnessExecutor({ profile: { runtime: "codex", interfaceType: "acp", model, cwd: process.cwd() },
      acpSpawn: sim.acpSpawn });
    const result = await executor({ ...context, task: "Determine safe deployment",
      snapshot: { ...context.snapshot, executionIntent: complex ? "complex_work" : "ordinary_delegation", subagentsEnabled: complex } });
    sim.check();
    const config = JSON.parse(sim.launches[0]!.options.env.CODEX_CONFIG!);
    expect(config.features.multi_agent).toBe(complex);
    if (!complex) expect(config.features.multi_agent_v2).toBe(false);
    expect(sim.calls.find(call => call.method === "session/set_config_option")?.params.value).toBe(complex ? "ultra" : "xhigh");
    expect(result.originalBody).toBe(originalBody);
    expect(result.output).toEqual({ value: 7 });
    expect(result.usage).toMatchObject({ effectiveEffort: complex ? "ultra" : "xhigh", subagentsEnabled: complex });
  }
});

test("Professor CLI without an effort flag uses its native defaults", async () => {
  const executor = professorHarnessExecutor({
    profile: { runtime: "pi", interfaceType: "official-cli", cwd: process.cwd() },
    spawn: () => processFor([JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "direct" }] } }),
      JSON.stringify({ type: "agent_end" })]),
  });
  const result = await executor({ ...context, snapshot: { ...context.snapshot, executionIntent: "simple_work", subagentsEnabled: false } });
  expect(result.output).toBe("direct");
  expect(result.usage).toMatchObject({ effectiveEffort: "harness_default", subagentsEnabled: false });
});

test("Professor ACP adapts an inherited model with variant-only effort without crossing provider boundaries", async () => {
  const model = (currentValue: string) => ({ id: "model", type: "select", currentValue,
    options: ["local::fixture[low]", "local::fixture[high]", "other::fixture[max]"].map(value => ({ value })) });
  const sim = replay("pi", (rpc, ctx) => {
    if (rpc.method === "session/new") {
      ctx.reply({ sessionId: ctx.sessionId, configOptions: [model("local::fixture[low]")] });
      return true;
    }
    if (rpc.method === "session/set_config_option") {
      ctx.reply({ configOptions: [model(rpc.params.value)] });
      return true;
    }
    if (rpc.method === "session/prompt") { ctx.text("ok"); ctx.finish(); return true; }
  });
  const executor = professorHarnessExecutor({ profile: { runtime: "pi", interfaceType: "acp", cwd: process.cwd() }, acpSpawn: sim.acpSpawn });
  const result = await executor({ ...context, snapshot: { ...context.snapshot, executionIntent: "complex_work", subagentsEnabled: true } });
  sim.check();
  expect(sim.calls.find(call => call.method === "session/set_config_option")?.params.value).toBe("local::fixture[high]");
  expect(result.usage?.effectiveEffort).toBe("high");
});

test("Professor Harness adapter preserves artifact references and fences cancellation", async () => {
  const executor = professorHarnessExecutor({
    profile: { runtime: "codex", interfaceType: "official-cli", cwd: process.cwd() },
    spawn: () => processFor([
      JSON.stringify({ type: "record", ref: "artifact://professor/output" }),
      JSON.stringify({ type: "assistant", text: "done" }),
      JSON.stringify({ type: "result", result: "" }),
    ]),
  });
  const result = await executor(context);
  expect(result.artifacts).toEqual(["artifact://professor/output"]);
  const controller = new AbortController();
  controller.abort(new Error("cancelled"));
  await expect(executor({ ...context, signal: controller.signal })).rejects.toThrow("cancelled");
});

test("Professor Harness adapter selects Harness-specific highest effort for complex and ordinary runs", async () => {
  let complexArgv: string[] = [];
  const complex = professorHarnessExecutor({
    profile: { runtime: "codex", model: "gpt-6.2-astra", baseUrl: "https://api.openai.com", interfaceType: "official-cli", cwd: process.cwd(), env: {} },
    spawn: (command) => { complexArgv = command; return processFor([JSON.stringify({ type: "assistant", text: "done" }), JSON.stringify({ type: "result", result: "" })]); },
  });
  await complex({ ...context, snapshot: { ...context.snapshot, executionIntent: "complex_work", subagentsEnabled: true, effort: "high" } });
  expect(complexArgv).toContain('-c');
  expect(complexArgv).toContain('model_reasoning_effort="ultra"');

  let consultationArgv: string[] = [];
  const consultation = professorHarnessExecutor({
    profile: { runtime: "codex", model: "gpt-6.2-astra", baseUrl: "https://api.openai.com", interfaceType: "official-cli", cwd: process.cwd(), env: {} },
    spawn: (command) => { consultationArgv = command; return processFor([JSON.stringify({ type: "assistant", text: "done" }), JSON.stringify({ type: "result", result: "" })]); },
  });
  const consultationResult = await consultation({ ...context, snapshot: { ...context.snapshot, executionIntent: "ordinary_delegation", subagentsEnabled: false, effort: "high" } });
  expect(consultationArgv).toContain('model_reasoning_effort="max"');
  expect(consultationResult.usage).toMatchObject({ effectiveEffort: "max", snapshotEffort: "high", subagentsEnabled: false });
});

test("Professor Harness adapter does not let a saved profile effort downgrade policy defaults", async () => {
  let complexArgv: string[] = [];
  const complex = professorHarnessExecutor({
    profile: { runtime: "codex", model: "gpt-6.2-astra", baseUrl: "https://api.openai.com", thinkingEffort: "low", interfaceType: "official-cli", cwd: process.cwd(), env: {} },
    spawn: (command) => { complexArgv = command; return processFor([JSON.stringify({ type: "assistant", text: "done" }), JSON.stringify({ type: "result", result: "" })]); },
  });
  await complex({ ...context, snapshot: { ...context.snapshot, executionIntent: "complex_work", subagentsEnabled: true, effort: "high" } });
  expect(complexArgv).toContain('model_reasoning_effort="ultra"');

  let ordinaryArgv: string[] = [];
  const ordinary = professorHarnessExecutor({
    profile: { runtime: "codex", model: "gpt-6.2-astra", baseUrl: "https://api.openai.com", thinkingEffort: "low", interfaceType: "official-cli", cwd: process.cwd(), env: {} },
    spawn: (command) => { ordinaryArgv = command; return processFor([JSON.stringify({ type: "assistant", text: "done" }), JSON.stringify({ type: "result", result: "" })]); },
  });
  await ordinary({ ...context, snapshot: { ...context.snapshot, executionIntent: "ordinary_delegation", subagentsEnabled: false, effort: "high" } });
  expect(ordinaryArgv).toContain('model_reasoning_effort="max"');
});
