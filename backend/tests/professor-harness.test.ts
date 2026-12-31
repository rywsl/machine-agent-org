import { expect, test } from "bun:test";
import { professorHarnessExecutor } from "../src/professor-harness";
import type { ProfessorTurnContext } from "../src/professor-runtime";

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
