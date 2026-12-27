import { expect, test } from "bun:test";
import {
  configurationTaskRef,
  createConfigurationTask,
  createMachineRuntimeLifecycle,
  lifecycleReadyForProduction,
  machineRuntimeLifecycleRef,
  machineRuntimeReadyForUse,
  transitionMachineRuntimeLifecycle,
  isTrustedMachineRuntimeFencing,
  transitionConfigurationTask,
  lifecycleNeedsSupervision,
} from "../src/machine-lifecycle-contract";

const times = {
  now: "2026-12-26T00:00:00.000Z",
  claimBy: "2026-12-26T00:05:00.000Z",
  progressBy: "2026-12-26T00:15:00.000Z",
  totalDeadline: "2026-12-26T01:00:00.000Z",
};

const operator = { role: "operator" as const, actor: "operator-a", context: "ctx-a" };
const foreman = { role: "foreman" as const, actor: "foreman-a", context: "business-a" };

test("configuration tasks keep a bounded lifecycle and only publish approved revisions", () => {
  let task = createConfigurationTask({ id: "config-1", machineId: "machine-orders", owner: operator, ...times });
  expect(task.status).toBe("draft");
  expect(lifecycleReadyForProduction(task)).toBe(false);
  const initialRef = configurationTaskRef(task);
  task = transitionConfigurationTask(task, { type: "start", actor: operator, expectedEpoch: task.epoch, at: times.claimBy });
  task = transitionConfigurationTask(task, { type: "begin_testing", actor: operator, expectedEpoch: task.epoch, at: times.progressBy });
  task = transitionConfigurationTask(task, { type: "approve", actor: operator, expectedEpoch: task.epoch, revision: "revision-7", at: times.progressBy });
  expect(lifecycleReadyForProduction(task)).toBe(false);
  task = transitionConfigurationTask(task, { type: "publish", actor: operator, expectedEpoch: task.epoch, releaseId: "release-7", at: times.progressBy });
  expect(lifecycleReadyForProduction(task)).toBe(true);
  expect(configurationTaskRef(task)).toBe(initialRef);
});

test("operator configuration failures hand off to the business Foreman with a new epoch", () => {
  let task = createConfigurationTask({ id: "config-2", machineId: "machine-orders", owner: operator, ...times });
  task = transitionConfigurationTask(task, { type: "start", actor: operator, expectedEpoch: task.epoch, at: times.claimBy });
  task = transitionConfigurationTask(task, { type: "fail", actor: operator, expectedEpoch: task.epoch, reason: "mcp_changed", at: times.progressBy });
  const previousEpoch = task.epoch;
  task = transitionConfigurationTask(task, { type: "handoff", actor: operator, expectedEpoch: task.epoch, target: foreman, reason: "operator_unresolved", at: times.progressBy });
  expect(task.accountableOwner).toEqual(foreman);
  expect(task.epoch).toBe(previousEpoch + 1);
  expect(task.executor).toBeUndefined();
  expect(configurationTaskRef(task)).toBe(configurationTaskRef({ id: "config-2", machineId: "machine-orders" }));
  expect(task.evidence.map(item => item.type)).toEqual(["start", "fail", "handoff", "handoff_reason"]);
});

test("configuration retries and reconfiguration advance the responsibility epoch", () => {
  let failed = createConfigurationTask({ id: "config-retry", machineId: "machine-orders", owner: operator, ...times });
  failed = transitionConfigurationTask(failed, { type: "start", actor: operator, expectedEpoch: failed.epoch, at: times.claimBy });
  failed = transitionConfigurationTask(failed, { type: "fail", actor: operator, expectedEpoch: failed.epoch, reason: "probe_failed", at: times.progressBy });
  const failedEpoch = failed.epoch;
  failed = transitionConfigurationTask(failed, { type: "start", actor: operator, expectedEpoch: failed.epoch, at: times.progressBy });
  expect(failed.epoch).toBe(failedEpoch + 1);

  let reconfigure = createConfigurationTask({ id: "config-reconfigure", machineId: "machine-orders", owner: operator, ...times });
  reconfigure = transitionConfigurationTask(reconfigure, { type: "start", actor: operator, expectedEpoch: reconfigure.epoch, at: times.claimBy });
  reconfigure = transitionConfigurationTask(reconfigure, { type: "reconfigure", actor: operator, expectedEpoch: reconfigure.epoch, reason: "schema_changed", at: times.progressBy });
  expect(reconfigure.epoch).toBe(1);
  expect(reconfigure.executor).toBeUndefined();
  reconfigure = transitionConfigurationTask(reconfigure, { type: "start", actor: operator, expectedEpoch: reconfigure.epoch, at: times.progressBy });
  expect(reconfigure.epoch).toBe(2);
  expect(reconfigure.executor).toEqual(operator);
});

test("a Foreman-authored task cannot be handed to an Operator and expired deadlines are fenced", () => {
  const task = createConfigurationTask({ id: "config-3", machineId: "machine-orders", owner: foreman, ...times });
  const codeOf = (fn: () => unknown) => {
    try { fn(); } catch (error) { return (error as { code?: string }).code; }
    return undefined;
  };
  expect(codeOf(() => transitionConfigurationTask(task, { type: "start", actor: operator, expectedEpoch: task.epoch, at: times.claimBy }))).toBe("MACHINE_CONFIGURATION_INVALID");
  expect(codeOf(() => transitionConfigurationTask(task, { type: "start", actor: foreman, expectedEpoch: task.epoch, at: "2026-12-26T01:01:00.000Z" }))).toBe("MACHINE_CONFIGURATION_INVALID");
  expect(codeOf(() => transitionConfigurationTask(task, { type: "handoff", actor: foreman, expectedEpoch: task.epoch, target: operator, reason: "delegate", at: times.claimBy }))).toBe("MACHINE_CONFIGURATION_INVALID");
});

test("published and retired configuration tasks cannot reopen accountability through handoff", () => {
  let published = createConfigurationTask({ id: "config-terminal-published", machineId: "machine-orders", owner: foreman, ...times });
  published = transitionConfigurationTask(published, { type: "start", actor: foreman, expectedEpoch: published.epoch, at: times.claimBy });
  published = transitionConfigurationTask(published, { type: "begin_testing", actor: foreman, expectedEpoch: published.epoch, at: times.progressBy });
  published = transitionConfigurationTask(published, { type: "approve", actor: foreman, expectedEpoch: published.epoch, revision: "revision-terminal", at: times.progressBy });
  published = transitionConfigurationTask(published, { type: "publish", actor: foreman, expectedEpoch: published.epoch, releaseId: "release-terminal", at: times.progressBy });
  expect(() => transitionConfigurationTask(published, { type: "handoff", actor: foreman, expectedEpoch: published.epoch, target: foreman, reason: "late", at: times.progressBy }))
    .toThrow();

  let retired = createConfigurationTask({ id: "config-terminal-retired", machineId: "machine-orders", owner: foreman, ...times });
  retired = transitionConfigurationTask(retired, { type: "retire", actor: foreman, expectedEpoch: retired.epoch, reason: "superseded", at: times.claimBy });
  expect(() => transitionConfigurationTask(retired, { type: "handoff", actor: foreman, expectedEpoch: retired.epoch, target: foreman, reason: "late", at: times.progressBy }))
    .toThrow();
});

test("all Machine capability kinds share a generation-fenced runtime lifecycle", () => {
  const owner = { role: "foreman" as const, actor: "foreman-a", context: "business-a" };
  const now = "2026-12-26T00:00:00.000Z";
  const readyRef = "sha256:" + "a".repeat(64);
  for (const kind of ["web", "desktop", "inside", "application_mcp", "native_app", "local"] as const) {
    let record = createMachineRuntimeLifecycle({ id: `runtime-${kind}`, machineId: "machine-orders", kind, owner, now, totalDeadline: times.totalDeadline });
    expect(machineRuntimeLifecycleRef(record)).toMatch(/^sha256:[0-9a-f]{64}$/);
    record = transitionMachineRuntimeLifecycle(record, { type: "start", actor: owner, expectedGeneration: 0, at: times.claimBy });
    record = transitionMachineRuntimeLifecycle(record, { type: "ready", actor: owner, expectedGeneration: 0, configurationRef: readyRef, releaseId: "release-1", at: times.progressBy });
    expect(machineRuntimeReadyForUse(record)).toBe(true);
    expect(record.status).toBe("ready");
    expect(() => transitionMachineRuntimeLifecycle(record, { type: "degrade", actor: owner, expectedGeneration: 99, reason: "stale", at: times.progressBy })).toThrow();
  }
});

test("runtime readiness cannot replace its bound configuration revision", () => {
  const owner = { role: "foreman" as const, actor: "foreman-a", context: "business-a" };
  const first = "sha256:" + "a".repeat(64);
  const second = "sha256:" + "b".repeat(64);
  let record = createMachineRuntimeLifecycle({ id: "runtime-bound", machineId: "machine-orders", kind: "desktop", owner,
    now: times.now, totalDeadline: times.totalDeadline, configurationRef: first });
  record = transitionMachineRuntimeLifecycle(record, { type: "start", actor: owner, expectedGeneration: 0, at: times.claimBy });
  expect(() => transitionMachineRuntimeLifecycle(record, { type: "ready", actor: owner, expectedGeneration: 0,
    configurationRef: second, at: times.progressBy })).toThrow();
});

test("runtime fencing accepts only a structured non-sensitive summary and binds trusted sources to evidence", () => {
  const owner = { role: "foreman" as const, actor: "foreman-a", context: "business-a" };
  const fencing = {
    source: "mcp2cli",
    leaseEpoch: 4,
    tokenDigest: "sha256:" + "c".repeat(64),
    evidenceRef: "mcp2cli:req-1:4",
  };
  expect(isTrustedMachineRuntimeFencing(fencing)).toBe(true);
  expect(isTrustedMachineRuntimeFencing({ ...fencing, evidenceRef: "other:req-1:4" })).toBe(false);
  expect(isTrustedMachineRuntimeFencing({ ...fencing, tokenDigest: "raw-token" })).toBe(false);
  const record = createMachineRuntimeLifecycle({ id: "runtime-fenced", machineId: "machine-orders", kind: "inside", owner,
    now: times.now, totalDeadline: times.totalDeadline, fencing });
  const started = transitionMachineRuntimeLifecycle(record, { type: "start", actor: owner, expectedGeneration: 0, at: times.claimBy });
  const ready = transitionMachineRuntimeLifecycle(started, { type: "ready", actor: owner, expectedGeneration: 0,
    configurationRef: "sha256:" + "a".repeat(64), fencing, at: times.progressBy });
  expect(ready.fencing).toEqual(fencing);
  expect(() => transitionMachineRuntimeLifecycle(started, { type: "ready", actor: owner, expectedGeneration: 0,
    configurationRef: "sha256:" + "a".repeat(64), at: times.progressBy })).toThrow();
  expect(() => transitionMachineRuntimeLifecycle(started, { type: "ready", actor: owner, expectedGeneration: 0,
    configurationRef: "sha256:" + "a".repeat(64), fencing: { ...fencing, generation: 3 }, at: times.progressBy })).toThrow();
  expect(() => createMachineRuntimeLifecycle({ id: "runtime-bad-fence", machineId: "machine-orders", kind: "inside", owner,
    now: times.now, totalDeadline: times.totalDeadline, fencing: { ...fencing, tokenDigest: "bearer" } as any })).toThrow();
  expect(() => createMachineRuntimeLifecycle({ id: "runtime-stale-fence", machineId: "machine-orders", kind: "inside", owner,
    now: times.now, totalDeadline: times.totalDeadline, fencing: { ...fencing, generation: 1 } })).toThrow();
});

test("runtime lifecycle blocks unsafe recovery and preserves Foreman accountability", () => {
  const operator = { role: "operator" as const, actor: "operator-a", context: "ctx-a" };
  const foreman = { role: "foreman" as const, actor: "foreman-a", context: "business-a" };
  let record = createMachineRuntimeLifecycle({ id: "runtime-1", machineId: "machine-orders", kind: "desktop", owner: operator,
    now: times.now, totalDeadline: times.totalDeadline });
  record = transitionMachineRuntimeLifecycle(record, { type: "start", actor: operator, expectedGeneration: 0, at: times.claimBy });
  record = transitionMachineRuntimeLifecycle(record, { type: "block", actor: operator, expectedGeneration: 0, incidentId: "incident-1", reason: "crossdesk_lost", at: times.progressBy });
  record = transitionMachineRuntimeLifecycle(record, { type: "handoff", actor: operator, expectedGeneration: 0, target: foreman, reason: "operator_unresolved", at: times.progressBy });
  expect(record.accountableOwner).toEqual(foreman);
  expect(record.generation).toBe(1);
  expect(() => transitionMachineRuntimeLifecycle(record, { type: "start", actor: operator, expectedGeneration: 0, at: times.progressBy })).toThrow();
  expect(() => transitionMachineRuntimeLifecycle(record, { type: "start", actor: foreman, expectedGeneration: 0, at: times.progressBy })).toThrow();
  const resumed = transitionMachineRuntimeLifecycle(record, { type: "start", actor: foreman, expectedGeneration: 1, at: times.progressBy });
  expect(resumed.generation).toBe(2);
});

test("runtime ready keeps an existing configuration digest stable", () => {
  const owner = { role: "foreman" as const, actor: "foreman-a", context: "business-a" };
  const firstRef = "sha256:" + "a".repeat(64);
  const secondRef = "sha256:" + "b".repeat(64);
  let record = createMachineRuntimeLifecycle({ id: "runtime-config", machineId: "machine-orders", kind: "desktop", owner,
    now: times.now, totalDeadline: times.totalDeadline, configurationRef: firstRef });
  record = transitionMachineRuntimeLifecycle(record, { type: "start", actor: owner, expectedGeneration: 0, at: times.claimBy });
  expect(() => transitionMachineRuntimeLifecycle(record, { type: "ready", actor: owner, expectedGeneration: 0,
    configurationRef: secondRef, at: times.progressBy })).toThrow();
  record = transitionMachineRuntimeLifecycle(record, { type: "ready", actor: owner, expectedGeneration: 0,
    configurationRef: firstRef, at: times.progressBy });
  expect(record.configurationRef).toBe(firstRef);
});

test("runtime keeps capability binding digest separate from the published configuration reference", () => {
  const owner = { role: "foreman" as const, actor: "foreman-a", context: "business-a" };
  const configurationRef = "sha256:" + "a".repeat(64);
  const bindingDigest = "sha256:" + "b".repeat(64);
  let record = createMachineRuntimeLifecycle({ id: "runtime-binding", machineId: "machine-orders", kind: "inside", owner,
    now: times.now, totalDeadline: times.totalDeadline, configurationRef, bindingDigest });
  record = transitionMachineRuntimeLifecycle(record, { type: "start", actor: owner, expectedGeneration: 0, at: times.claimBy });
  record = transitionMachineRuntimeLifecycle(record, { type: "ready", actor: owner, expectedGeneration: 0,
    configurationRef, bindingDigest, at: times.progressBy });
  expect(record.configurationRef).toBe(configurationRef);
  expect(record.bindingDigest).toBe(bindingDigest);
  expect(() => transitionMachineRuntimeLifecycle(record, { type: "ready", actor: owner, expectedGeneration: 0,
    configurationRef, bindingDigest: configurationRef, at: times.progressBy })).toThrow();
});

test("lifecycle supervision is due only for non-terminal missed wakes or deadlines", () => {
  const now = "2026-12-26T02:00:00.000Z";
  expect(lifecycleNeedsSupervision({ status: "configuring", nextWakeAt: "2026-12-26T01:00:00.000Z", totalDeadline: "2026-12-26T03:00:00.000Z" }, now)).toBe(true);
  expect(lifecycleNeedsSupervision({ status: "testing", nextWakeAt: "2026-12-26T03:00:00.000Z", totalDeadline: "2026-12-26T03:00:00.000Z" }, now)).toBe(false);
  expect(lifecycleNeedsSupervision({ status: "published", nextWakeAt: "2026-12-26T00:00:00.000Z", totalDeadline: "2026-12-26T01:00:00.000Z" }, now)).toBe(false);
  expect(lifecycleNeedsSupervision({ status: "ready", nextWakeAt: "2026-12-26T03:00:00.000Z", totalDeadline: "2026-12-26T01:00:00.000Z" }, now)).toBe(true);
  expect(lifecycleNeedsSupervision({ status: "stopped", nextWakeAt: "2026-12-26T00:00:00.000Z", totalDeadline: "2026-12-26T01:00:00.000Z" }, now)).toBe(false);
  expect(lifecycleNeedsSupervision({ status: "failed", nextWakeAt: "2026-12-26T00:00:00.000Z", totalDeadline: "2026-12-26T01:00:00.000Z" }, now)).toBe(false);
  expect(lifecycleNeedsSupervision({ status: "blocked", nextWakeAt: "2026-12-26T00:00:00.000Z", totalDeadline: "2026-12-26T01:00:00.000Z" }, now)).toBe(false);
  expect(lifecycleNeedsSupervision({ status: "reconfigure_required", nextWakeAt: "2026-12-26T00:00:00.000Z", totalDeadline: "2026-12-26T01:00:00.000Z" }, now)).toBe(false);
});

test("MRL recovery events are executable and remain generation fenced", () => {
  const owner = { role: "foreman" as const, actor: "foreman-a", context: "business-a" };
  let runtime = createMachineRuntimeLifecycle({ id: "runtime-recovery", machineId: "machine-orders", kind: "desktop", owner,
    now: times.now, totalDeadline: times.totalDeadline });
  runtime = transitionMachineRuntimeLifecycle(runtime, { type: "start", actor: owner, expectedGeneration: 0, at: times.claimBy });
  runtime = transitionMachineRuntimeLifecycle(runtime, { type: "timeout", actor: owner, expectedGeneration: 0, reason: "watchdog_deadline", at: times.progressBy });
  expect(runtime.status).toBe("blocked");
  expect(runtime.evidence.at(-1)).toMatchObject({ type: "timeout", reason: "watchdog_deadline" });
  runtime = transitionMachineRuntimeLifecycle(runtime, { type: "failure", actor: owner, expectedGeneration: 0, reason: "late_review", at: "2026-12-26T02:00:00.000Z" });
  expect(runtime.status).toBe("blocked");
  expect(() => transitionMachineRuntimeLifecycle(runtime, { type: "unknown_effect", actor: owner, expectedGeneration: 1, reason: "stale", at: times.progressBy })).toThrow();
});

test("configuration failure and timeout recovery events preserve epoch fencing", () => {
  let task = createConfigurationTask({ id: "config-recovery", machineId: "machine-orders", owner: operator, ...times });
  task = transitionConfigurationTask(task, { type: "start", actor: operator, expectedEpoch: 0, at: times.claimBy });
  const unknown = transitionConfigurationTask(task, { type: "unknown_effect", actor: operator, expectedEpoch: 0, reason: "external_effect_unknown", at: times.progressBy });
  expect(unknown.status).toBe("configuring");
  expect(unknown.pendingRecoveryEvent).toBe("unknown_effect");
  task = transitionConfigurationTask(task, { type: "failure", actor: operator, expectedEpoch: 0, reason: "watchdog_failure", at: times.progressBy });
  expect(task.status).toBe("failed");
  expect(() => transitionConfigurationTask(task, { type: "timeout", actor: operator, expectedEpoch: 1, reason: "stale", at: times.progressBy })).toThrow();
});

