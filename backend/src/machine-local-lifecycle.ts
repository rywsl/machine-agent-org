import { FactoryError } from "./legacy/errors";
import { canonicalBytes, digestBytes } from "./legacy/foundation";

export type LocalLifecycleOwner = {
  role: "operator" | "foreman";
  actor: string;
  context: string;
};

export type LocalMachineStatus = "created" | "starting" | "running" | "stopping" | "stopped" | "failed" | "removed";
export type LocalMachineDesired = "running" | "stopped";

export type LocalMachineScriptBoundary = {
  id: string;
  author: LocalLifecycleOwner;
  context: string;
  commandDigest: string;
};

export type LocalMachineLifecycle = {
  id: string;
  machineId: string;
  status: LocalMachineStatus;
  desired: LocalMachineDesired;
  owner: LocalLifecycleOwner;
  script?: LocalMachineScriptBoundary;
  generation: number;
  revision: number;
  nextWakeAt: string;
  totalDeadline: string;
  incidentId?: string;
  evidence: Record<string, unknown>[];
};

export type LocalMachineLifecycleEvent =
  | { type: "start"; actor: LocalLifecycleOwner; expectedGeneration: number; at?: string }
  | { type: "started"; actor: LocalLifecycleOwner; expectedGeneration: number; at?: string }
  | { type: "stop"; actor: LocalLifecycleOwner; expectedGeneration: number; at?: string }
  | { type: "stopped"; actor: LocalLifecycleOwner; expectedGeneration: number; at?: string }
  | { type: "restart"; actor: LocalLifecycleOwner; expectedGeneration: number; at?: string }
  | { type: "fail"; actor: LocalLifecycleOwner; expectedGeneration: number; incidentId: string; reason: string; at?: string }
  | { type: "failure" | "timeout" | "unknown_effect"; actor: LocalLifecycleOwner; expectedGeneration: number; reason: string; at?: string }
  | { type: "remove"; actor: LocalLifecycleOwner; expectedGeneration: number; reason?: string; at?: string }
  | { type: "handoff"; actor: LocalLifecycleOwner; expectedGeneration: number; target: LocalLifecycleOwner; reason: string; at?: string };

const statuses = new Set<LocalMachineStatus>(["created", "starting", "running", "stopping", "stopped", "failed", "removed"]);
const transitions: Record<LocalMachineStatus, Partial<Record<LocalMachineLifecycleEvent["type"], LocalMachineStatus>>> = {
  created: { start: "starting", remove: "removed", handoff: "created" },
  starting: { started: "running", fail: "failed", failure: "failed", timeout: "failed", unknown_effect: "failed", stop: "stopping", handoff: "starting", remove: "removed" },
  running: { stop: "stopping", restart: "starting", fail: "failed", failure: "failed", timeout: "failed", unknown_effect: "failed", handoff: "running", remove: "removed" },
  stopping: { stopped: "stopped", fail: "failed", failure: "failed", timeout: "failed", unknown_effect: "failed", handoff: "stopping" },
  stopped: { start: "starting", restart: "starting", failure: "failed", timeout: "failed", unknown_effect: "failed", remove: "removed", handoff: "stopped" },
  failed: { start: "starting", stop: "stopping", restart: "starting", failure: "failed", timeout: "failed", unknown_effect: "failed", remove: "removed", handoff: "failed" },
  removed: {},
};

function invalid(reason: string): never {
  throw new FactoryError("MACHINE_LOCAL_LIFECYCLE_INVALID", "本机 Machine 生命周期无效", { reason });
}
function identifier(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,191}$/.test(value);
}
function owner(value: unknown): value is LocalLifecycleOwner {
  return !!value && typeof value === "object" && !Array.isArray(value)
    && ["operator", "foreman"].includes((value as LocalLifecycleOwner).role)
    && identifier((value as LocalLifecycleOwner).actor) && identifier((value as LocalLifecycleOwner).context);
}
function instant(value: unknown): value is string { return typeof value === "string" && Number.isFinite(Date.parse(value)); }
function sameOwner(left: LocalLifecycleOwner, right: LocalLifecycleOwner): boolean {
  return left.role === right.role && left.actor === right.actor && left.context === right.context;
}
function checkWindow(nextWakeAt: string, totalDeadline: string, at: string): void {
  if (Date.parse(at) < Date.parse(nextWakeAt)) invalid("event_before_next_wake");
  if (Date.parse(at) > Date.parse(totalDeadline)) invalid("deadline_exceeded");
}

export function localMachineLifecycleRef(record: Pick<LocalMachineLifecycle, "id" | "machineId">): string {
  if (!identifier(record.id) || !identifier(record.machineId)) invalid("lifecycle_ref");
  return digestBytes(canonicalBytes(["mao.local-machine-lifecycle/1", record.machineId, record.id]));
}

export function createLocalMachineLifecycle(input: {
  id: string;
  machineId: string;
  owner: LocalLifecycleOwner;
  now: string;
  totalDeadline: string;
  script?: LocalMachineScriptBoundary;
  desired?: LocalMachineDesired;
}): LocalMachineLifecycle {
  if (!identifier(input.id) || !identifier(input.machineId) || !owner(input.owner) || !instant(input.now)
    || !instant(input.totalDeadline) || Date.parse(input.totalDeadline) < Date.parse(input.now)
    || (input.desired !== undefined && !["running", "stopped"].includes(input.desired))) invalid("create_fields");
  if (input.script && (!identifier(input.script.id) || !owner(input.script.author) || !identifier(input.script.context)
    || !/^sha256:[0-9a-f]{64}$/.test(input.script.commandDigest))) invalid("script_boundary");
  return { id: input.id, machineId: input.machineId, status: "created", desired: input.desired ?? "stopped",
    owner: { ...input.owner }, ...(input.script && { script: { ...input.script, author: { ...input.script.author } } }),
    generation: 0, revision: 0, nextWakeAt: input.now, totalDeadline: input.totalDeadline, evidence: [] };
}

export function localMachineScriptAccountability(record: Pick<LocalMachineLifecycle, "owner" | "script">): LocalLifecycleOwner {
  return record.script?.author ? { ...record.script.author } : { ...record.owner };
}

export function transitionLocalMachineLifecycle(record: LocalMachineLifecycle, event: LocalMachineLifecycleEvent): LocalMachineLifecycle {
  if (!statuses.has(record.status) || !identifier(record.id) || !identifier(record.machineId) || !owner(record.owner)
    || !Number.isSafeInteger(record.generation) || record.generation < 0 || !Number.isSafeInteger(record.revision) || record.revision < 0
    || !instant(record.nextWakeAt) || !instant(record.totalDeadline)) invalid("state");
  if (!owner(event.actor) || !Number.isSafeInteger(event.expectedGeneration) || event.expectedGeneration !== record.generation
    || !instant(event.at ?? record.nextWakeAt)) invalid("event_fields");
  if (!sameOwner(record.owner, event.actor)) invalid("actor_not_accountable");
  const at = event.at ?? record.nextWakeAt;
  if (Date.parse(at) < Date.parse(record.nextWakeAt)) invalid("event_before_next_wake");
  if (Date.parse(at) > Date.parse(record.totalDeadline)
    && !["failure", "timeout", "unknown_effect"].includes(event.type)) invalid("deadline_exceeded");
  const next = transitions[record.status][event.type];
  if (!next) invalid("transition");
  if (event.type === "handoff") {
    if (!owner(event.target) || event.target.role !== "foreman" || !event.reason) invalid("handoff_target");
    if (record.status === "removed") invalid("terminal_handoff");
    return { ...record, owner: { ...event.target }, generation: record.generation + 1, revision: record.revision + 1,
      nextWakeAt: at, evidence: [...record.evidence, { type: event.type, at, from: { ...event.actor }, to: { ...event.target }, reason: event.reason }] };
  }
  if (event.type === "fail" && (!identifier(event.incidentId) || !event.reason)) invalid("failure_evidence");
  if ((event.type === "failure" || event.type === "timeout" || event.type === "unknown_effect") && !event.reason) invalid("failure_evidence");
  const generation = event.type === "start" || event.type === "restart" ? record.generation + 1 : record.generation;
  const desired = event.type === "start" || event.type === "started" || event.type === "restart" ? "running"
    : event.type === "stop" || event.type === "stopped" ? "stopped" : record.desired;
  return { ...record, status: next, desired, generation, revision: record.revision + 1, nextWakeAt: at,
    ...(event.type === "fail" && { incidentId: event.incidentId }),
    evidence: [...record.evidence, { type: event.type, at, actor: { ...event.actor }, ...(("reason" in event && event.reason) && { reason: event.reason }), ...(("incidentId" in event) && { incidentId: event.incidentId }) }] };
}

export function localMachineCanAcceptWork(record: LocalMachineLifecycle): boolean {
  return record.status === "running" && record.desired === "running";
}
export function localMachineIsTerminal(record: LocalMachineLifecycle): boolean { return record.status === "removed"; }
