import { expect, test } from "bun:test";
import {
  createLocalMachineLifecycle,
  localMachineCanAcceptWork,
  localMachineIsTerminal,
  localMachineLifecycleRef,
  localMachineScriptAccountability,
  transitionLocalMachineLifecycle,
} from "../src/machine-local-lifecycle";

const times = {
  now: "2026-12-27T00:00:00.000Z",
  deadline: "2026-12-27T01:00:00.000Z",
  step: "2026-12-27T00:05:00.000Z",
};
const operator = { role: "operator" as const, actor: "operator-a", context: "ctx-a" };
const foreman = { role: "foreman" as const, actor: "foreman-a", context: "business-a" };
const script = { id: "script-bootstrap", author: operator, context: "ctx-a", commandDigest: `sha256:${"a".repeat(64)}` };

function codeOf(fn: () => unknown) {
  try { fn(); } catch (error) { return (error as { code?: string }).code; }
  return undefined;
}

test("local Machine lifecycle has a stable ref and a stopped default", () => {
  const record = createLocalMachineLifecycle({ id: "local-1", machineId: "machine-1", owner: operator, now: times.now, totalDeadline: times.deadline, script });
  expect(record.status).toBe("created");
  expect(record.desired).toBe("stopped");
  expect(localMachineLifecycleRef(record)).toMatch(/^sha256:[0-9a-f]{64}$/);
  expect(localMachineScriptAccountability(record)).toEqual(operator);
  expect(localMachineCanAcceptWork(record)).toBe(false);
});

test("local lifecycle fences start, ready, stop and restart by generation", () => {
  let record = createLocalMachineLifecycle({ id: "local-2", machineId: "machine-1", owner: operator, now: times.now, totalDeadline: times.deadline });
  record = transitionLocalMachineLifecycle(record, { type: "start", actor: operator, expectedGeneration: 0, at: times.step });
  expect(record.status).toBe("starting");
  expect(record.generation).toBe(1);
  expect(() => transitionLocalMachineLifecycle(record, { type: "started", actor: operator, expectedGeneration: 0, at: times.step })).toThrow();
  record = transitionLocalMachineLifecycle(record, { type: "started", actor: operator, expectedGeneration: 1, at: times.step });
  expect(localMachineCanAcceptWork(record)).toBe(true);
  record = transitionLocalMachineLifecycle(record, { type: "restart", actor: operator, expectedGeneration: 1, at: times.step });
  expect(record.status).toBe("starting");
  expect(record.generation).toBe(2);
  record = transitionLocalMachineLifecycle(record, { type: "started", actor: operator, expectedGeneration: 2, at: times.step });
  record = transitionLocalMachineLifecycle(record, { type: "stop", actor: operator, expectedGeneration: 2, at: times.step });
  record = transitionLocalMachineLifecycle(record, { type: "stopped", actor: operator, expectedGeneration: 2, at: times.step });
  expect(record.status).toBe("stopped");
  expect(localMachineCanAcceptWork(record)).toBe(false);
});

test("script boundaries preserve author accountability and handoff creates a new epoch", () => {
  let record = createLocalMachineLifecycle({ id: "local-3", machineId: "machine-1", owner: operator, now: times.now, totalDeadline: times.deadline, script });
  record = transitionLocalMachineLifecycle(record, { type: "start", actor: operator, expectedGeneration: 0, at: times.step });
  const before = record.generation;
  record = transitionLocalMachineLifecycle(record, { type: "handoff", actor: operator, expectedGeneration: before, target: foreman, reason: "script_author_needs_foreman", at: times.step });
  expect(record.owner).toEqual(foreman);
  expect(record.script?.author).toEqual(operator);
  expect(localMachineScriptAccountability(record)).toEqual(operator);
  expect(record.generation).toBe(before + 1);
  expect(() => transitionLocalMachineLifecycle(record, { type: "started", actor: foreman, expectedGeneration: before, at: times.step })).toThrow();
  record = transitionLocalMachineLifecycle(record, { type: "started", actor: foreman, expectedGeneration: before + 1, at: times.step });
  expect(record.status).toBe("running");
});

test("failure requires incident evidence and removal is terminal", () => {
  let record = createLocalMachineLifecycle({ id: "local-4", machineId: "machine-1", owner: foreman, now: times.now, totalDeadline: times.deadline });
  record = transitionLocalMachineLifecycle(record, { type: "start", actor: foreman, expectedGeneration: 0, at: times.step });
  expect(codeOf(() => transitionLocalMachineLifecycle(record, { type: "fail", actor: foreman, expectedGeneration: 1, incidentId: "bad id", reason: "x", at: times.step }))).toBe("MACHINE_LOCAL_LIFECYCLE_INVALID");
  record = transitionLocalMachineLifecycle(record, { type: "fail", actor: foreman, expectedGeneration: 1, incidentId: "incident-1", reason: "launch_failed", at: times.step });
  record = transitionLocalMachineLifecycle(record, { type: "remove", actor: foreman, expectedGeneration: 1, reason: "retired", at: times.step });
  expect(localMachineIsTerminal(record)).toBe(true);
  expect(() => transitionLocalMachineLifecycle(record, { type: "start", actor: foreman, expectedGeneration: 1, at: times.step })).toThrow();
});

test("local watchdog recovery events are executable and generation fenced", () => {
  let record = createLocalMachineLifecycle({ id: "local-recovery", machineId: "machine-1", owner: foreman, now: times.now, totalDeadline: times.deadline });
  record = transitionLocalMachineLifecycle(record, { type: "start", actor: foreman, expectedGeneration: 0, at: times.step });
  record = transitionLocalMachineLifecycle(record, { type: "unknown_effect", actor: foreman, expectedGeneration: 1, reason: "watchdog_unknown", at: times.step });
  expect(record.status).toBe("failed");
  expect(record.evidence.at(-1)).toMatchObject({ type: "unknown_effect", reason: "watchdog_unknown" });
  record = transitionLocalMachineLifecycle(record, { type: "timeout", actor: foreman, expectedGeneration: 1, reason: "late_review", at: "2026-12-27T02:00:00.000Z" });
  expect(record.status).toBe("failed");
  expect(() => transitionLocalMachineLifecycle(record, { type: "timeout", actor: foreman, expectedGeneration: 0, reason: "stale", at: times.step })).toThrow();
});
