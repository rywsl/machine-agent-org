import {
  proveResponsibilityClosure,
  type ResponsibilityClosureProof,
  type ResponsibilityClosureSpec,
  type ResponsibilityInvalidation,
  type ResponsibilityPrincipal,
  type ResponsibilityState,
  type ResponsibilityTransition,
} from "../mrl/proof";
import { FactoryError } from "./legacy/errors";
import { canonicalBytes, digestBytes } from "./legacy/foundation";
import { scriptResponsibility, type ResponsibilityFrame, type ResponsibilityDecision } from "./script-responsibility";

/** A lifecycle view accepted by the production responsibility adapter.  Both
 * configuration/runtime records and local-machine records are supported by
 * their common status, owner and generation fields. */
export type MachineResponsibilityLifecycle = {
  status: string;
  accountableOwner?: ResponsibilityPrincipal;
  owner?: ResponsibilityPrincipal;
  generation?: number;
  /** Identifies the MAO lifecycle family so stopped/published states remain
   * recoverable unless the caller explicitly declares another terminal set. */
  kind?: "configuration" | "runtime" | "local";
  /** Optional compiled script frame that owns a script boundary inside this
   * lifecycle. */
  script?: ResponsibilityFrame;
  evidence?: Record<string, unknown>[];
};

export type MachineResponsibilityClosureInput = {
  lifecycle: MachineResponsibilityLifecycle;
  /** Optional script frame. When present, the compiled MRL script policy is
   * the source of the active owner for the current lifecycle state. */
  script?: ResponsibilityFrame;
  backup?: ResponsibilityPrincipal;
  transitions?: ResponsibilityTransition[];
  requiredRecoveryEvents?: Array<"failure" | "timeout" | "unknown_effect">;
  invalidations?: ResponsibilityInvalidation[];
  terminalStatuses?: string[];
};

export type MachineResponsibilityClosure = ResponsibilityClosureProof & {
  spec: ResponsibilityClosureSpec;
  scriptDecision?: ResponsibilityDecision;
  receipt: ResponsibilityProofReceipt;
};

export type ResponsibilityProofReceipt = {
  schema: "mao.mrl.responsibility-closure/1";
  /** Stable revision of the responsibility adapter rules used for this proof. */
  ruleRevision: "mrl-1.0";
  /** Canonical, replayable inputs that were normalized before proving. */
  normalizedInputs: {
    lifecycle: {
      status: string;
      kind?: LifecycleKind;
      owner: ResponsibilityPrincipal;
      generation?: number;
    };
    backup: ResponsibilityPrincipal;
    requiredRecoveryEvents: Array<"failure" | "timeout" | "unknown_effect">;
    terminalStatuses: string[];
    transitions: ResponsibilityTransition[];
    invalidations: ResponsibilityInvalidation[];
  };
  graphDigest: string;
  state: string;
  owner: ResponsibilityPrincipal;
  backup: ResponsibilityPrincipal;
  nextActions: Array<{ event: string; target: string; deadlineSeconds?: number }>;
  obligationCodes: string[];
  diagnostics: ResponsibilityClosureProof["obligations"];
  evidenceRefs: string[];
  ok: boolean;
};

const recoveryEvents: Array<"failure" | "timeout" | "unknown_effect"> = ["failure", "timeout", "unknown_effect"];
const defaultTerminalStatusesByKind: Record<NonNullable<MachineResponsibilityLifecycle["kind"]>, string[]> = {
  // A published/reconfigure-required task and a stopped/removed generation
  // close the current responsibility case. A later publish, restart or
  // reconfigure creates a new epoch and is proved as a new case.
  configuration: ["published", "reconfigure_required", "retired"],
  runtime: ["stopped", "retired"],
  local: ["failed", "stopped", "removed"],
};
const defaultTerminalStatuses = ["retired", "removed"];
type LifecycleKind = NonNullable<MachineResponsibilityLifecycle["kind"]>;
type LifecycleDomain = {
  statuses: string[];
  transitions: Array<[string, string, string]>;
};

/** The runtime contract has one finite graph per lifecycle family. Keeping the
 * graph here makes the production admission proof cover every declared state,
 * instead of proving only the state that happened to be persisted. */
const lifecycleDomains: Record<LifecycleKind, LifecycleDomain> = {
  configuration: {
    statuses: ["draft", "configuring", "testing", "approved", "published", "failed", "reconfigure_required", "retired"],
    transitions: [
      ["draft", "configuring", "start"], ["draft", "retired", "retire"],
      ["configuring", "testing", "begin_testing"], ["configuring", "failed", "fail"], ["configuring", "reconfigure_required", "reconfigure"], ["configuring", "retired", "retire"],
      ["testing", "approved", "approve"], ["testing", "failed", "fail"], ["testing", "reconfigure_required", "reconfigure"], ["testing", "retired", "retire"],
      ["approved", "published", "publish"], ["approved", "reconfigure_required", "reconfigure"], ["approved", "retired", "retire"],
      // `published` closes the current responsibility case, but the concrete
      // lifecycle still permits an explicit reconfiguration. Keep that reset
      // edge in the proof so the next epoch has a visible accountable owner.
      ["published", "reconfigure_required", "reconfigure"], ["published", "retired", "retire"],
      ["reconfigure_required", "configuring", "start"],
      ["failed", "reconfigure_required", "reconfigure"], ["failed", "retired", "retire"],
    ],
  },
  runtime: {
    statuses: ["declared", "starting", "ready", "degraded", "blocked", "stopping", "stopped", "retired"],
    transitions: [
      ["declared", "starting", "start"], ["declared", "retired", "retire"],
      ["starting", "ready", "ready"], ["starting", "degraded", "degrade"], ["starting", "blocked", "block"], ["starting", "stopping", "stop"], ["starting", "retired", "retire"],
      ["ready", "degraded", "degrade"], ["ready", "blocked", "block"], ["ready", "stopping", "stop"], ["ready", "retired", "retire"],
      ["degraded", "blocked", "block"], ["degraded", "stopping", "stop"], ["degraded", "retired", "retire"],
      ["blocked", "stopping", "stop"], ["blocked", "retired", "retire"],
      ["stopping", "stopped", "stopped"],
      // A stopped generation is terminal for its responsibility case, while
      // the runtime contract can explicitly start a new generation.
      ["stopped", "starting", "start"], ["stopped", "retired", "retire"],
    ],
  },
  local: {
    statuses: ["created", "starting", "running", "stopping", "stopped", "failed", "removed"],
    transitions: [
      ["created", "starting", "start"], ["created", "removed", "remove"],
      ["starting", "running", "started"], ["starting", "failed", "fail"], ["starting", "stopping", "stop"], ["starting", "removed", "remove"],
      ["running", "stopping", "stop"], ["running", "failed", "fail"], ["running", "removed", "remove"],
      ["stopping", "stopped", "stopped"], ["stopping", "failed", "fail"],
      ["stopped", "removed", "remove"],
      ["stopped", "starting", "start"], ["stopped", "starting", "restart"],
      ["failed", "starting", "start"], ["failed", "starting", "restart"], ["failed", "stopping", "stop"], ["failed", "removed", "remove"],
    ],
  },
};

function principal(value: unknown): value is ResponsibilityPrincipal {
  return !!value && typeof value === "object" && !Array.isArray(value)
    && typeof (value as ResponsibilityPrincipal).role === "string"
    && (value as ResponsibilityPrincipal).role.trim().length > 0
    && typeof (value as ResponsibilityPrincipal).actor === "string"
    && (value as ResponsibilityPrincipal).actor.trim().length > 0;
}

function ownerOf(lifecycle: MachineResponsibilityLifecycle): ResponsibilityPrincipal | undefined {
  return principal(lifecycle.accountableOwner) ? lifecycle.accountableOwner
    : principal(lifecycle.owner) ? lifecycle.owner : undefined;
}

function ownerFromScript(decision: ResponsibilityDecision): ResponsibilityPrincipal {
  return {
    role: decision.role,
    actor: decision.actor,
    context: decision.context,
    dispatch: decision.dispatch,
  };
}

function evidenceReferences(evidence: Record<string, unknown>[] | undefined): string[] {
  const refs = new Set<string>();
  for (const item of evidence ?? []) {
    for (const key of ["evidenceRef", "evidenceRefs", "reference", "ref"]) {
      const value = item[key];
      if (typeof value === "string" && value.trim()) refs.add(value.trim());
      if (Array.isArray(value)) {
        for (const ref of value) if (typeof ref === "string" && ref.trim()) refs.add(ref.trim());
      }
    }
  }
  return [...refs].sort();
}

/** Convert a concrete lifecycle snapshot into the finite MRL responsibility
 * graph checked by the executable proof kernel. The generated graph has
 * explicit success, failure and takeover exits, so no non-terminal state can
 * disappear without a responsible recovery owner. */
export function buildMachineResponsibilityClosureSpec(input: MachineResponsibilityClosureInput): {
  spec: ResponsibilityClosureSpec;
  scriptDecision?: ResponsibilityDecision;
} {
  const lifecycle = input?.lifecycle;
  if (!lifecycle || typeof lifecycle.status !== "string" || !lifecycle.status.trim()) {
    throw new FactoryError("MACHINE_RESPONSIBILITY_CLOSURE_INVALID", "Machine 责任闭环输入缺少生命周期状态");
  }
  let currentOwner = ownerOf(lifecycle);
  let scriptDecision: ResponsibilityDecision | undefined;
  const script = input.script ?? lifecycle.script;
  if (script) {
    try {
      scriptDecision = scriptResponsibility.decide(script);
      currentOwner = ownerFromScript(scriptDecision);
    } catch (error) {
      throw new FactoryError("MACHINE_RESPONSIBILITY_CLOSURE_INVALID", "脚本责任 MRL 无法求值", {
        cause: error instanceof Error ? error.message : String(error),
      });
    }
  }
  if (!currentOwner) {
    throw new FactoryError("MACHINE_RESPONSIBILITY_CLOSURE_INVALID", "Machine 生命周期没有当前责任人");
  }
  const backup = principal(input.backup) ? input.backup : { role: "foreman", actor: "machine-supervisor" };
  const kind = lifecycle.kind;
  const terminal = new Set((input.terminalStatuses
    ?? (lifecycle.kind ? defaultTerminalStatusesByKind[lifecycle.kind] : defaultTerminalStatuses))
    .filter(status => typeof status === "string"));
  const currentTerminal = terminal.has(lifecycle.status);
  const explicitTransitions = input.transitions !== undefined;
  const domain = kind ? lifecycleDomains[kind] : undefined;
  const stateNames = domain && !explicitTransitions
    ? [...new Set([...domain.statuses, lifecycle.status, "succeeded", "failed_terminal", "taken_over"])]
    : [lifecycle.status];
  const states: ResponsibilityState[] = stateNames.map(name => ({
    name,
    ...((terminal.has(name) || ["succeeded", "failed_terminal", "taken_over"].includes(name))
      ? { terminal: true }
      : { owner: currentOwner, backup }),
  }));
  const transitions: ResponsibilityTransition[] = input.transitions ? [...input.transitions] : [];
  if (!explicitTransitions && domain) {
    for (const [from, to, event] of domain.transitions) {
      transitions.push({
        from,
        to,
        event,
        ...(terminal.has(from) ? {} : { owner: currentOwner }),
        ...(terminal.has(to) ? {} : { handoffTo: currentOwner }),
        deadlineSeconds: terminal.has(to) ? 0 : 60,
      });
    }
    for (const status of domain.statuses.filter(name => !terminal.has(name))) {
      transitions.push({ from: status, to: "failed_terminal", event: "failure", owner: currentOwner, handoffTo: backup, deadlineSeconds: 0 });
      transitions.push({ from: status, to: "failed_terminal", event: "timeout", owner: currentOwner, handoffTo: backup, deadlineSeconds: 0 });
      transitions.push({ from: status, to: "taken_over", event: "unknown_effect", owner: currentOwner, handoffTo: backup, deadlineSeconds: 0 });
    }
  } else if (!currentTerminal && !explicitTransitions) {
    states.push({ name: "succeeded", terminal: true }, { name: "failed_terminal", terminal: true }, { name: "taken_over", terminal: true });
    transitions.push(
      { from: lifecycle.status, to: "succeeded", event: "complete", owner: currentOwner, deadlineSeconds: 0 },
      { from: lifecycle.status, to: "failed_terminal", event: "failure", owner: currentOwner, handoffTo: backup, deadlineSeconds: 0 },
      { from: lifecycle.status, to: "failed_terminal", event: "timeout", owner: currentOwner, handoffTo: backup, deadlineSeconds: 0 },
      { from: lifecycle.status, to: "taken_over", event: "unknown_effect", owner: currentOwner, handoffTo: backup, deadlineSeconds: 0 },
    );
  }
  const invalidations = [...(input.invalidations ?? [])];
  const generation = lifecycle.generation;
  if (typeof generation === "number" && Number.isSafeInteger(generation) && generation > 0
    && !invalidations.some(item => item.kind === "generation")) {
    invalidations.push({
      kind: "generation",
      value: `generation-${generation - 1}`,
      forbiddenOperations: ["dispatch"],
    });
  }
  return {
    spec: {
      states,
      transitions,
      requiredRecoveryEvents: input.requiredRecoveryEvents ?? recoveryEvents,
      invalidations,
    },
    ...(scriptDecision && { scriptDecision }),
  };
}

/** Run the domain proof without throwing. This is useful for diagnostics and
 * audit receipts while admission paths should call assertMachine... below. */
export function proveMachineResponsibilityClosure(input: MachineResponsibilityClosureInput): MachineResponsibilityClosure {
  const built = buildMachineResponsibilityClosureSpec(input);
  const proof = proveResponsibilityClosure(built.spec);
  const owner = built.scriptDecision ? ownerFromScript(built.scriptDecision) : ownerOf(input.lifecycle)!;
  const backup = principal(input.backup) ? input.backup : { role: "foreman", actor: "machine-supervisor" };
  const terminalStatuses = [...new Set((input.terminalStatuses
    ?? (input.lifecycle.kind ? defaultTerminalStatusesByKind[input.lifecycle.kind] : defaultTerminalStatuses))
    .filter(status => typeof status === "string"))];
  const normalizedInputs: ResponsibilityProofReceipt["normalizedInputs"] = {
    lifecycle: {
      status: input.lifecycle.status,
      ...(input.lifecycle.kind && { kind: input.lifecycle.kind }),
      owner,
      ...(typeof input.lifecycle.generation === "number" && { generation: input.lifecycle.generation }),
    },
    backup,
    requiredRecoveryEvents: [...(built.spec.requiredRecoveryEvents ?? recoveryEvents)],
    terminalStatuses,
    transitions: built.spec.transitions.map(item => ({ ...item })),
    invalidations: (built.spec.invalidations ?? []).map(item => ({ ...item, forbiddenOperations: [...item.forbiddenOperations], ...(item.activeOperations && { activeOperations: [...item.activeOperations] }) })),
  };
  const receipt: ResponsibilityProofReceipt = {
    schema: "mao.mrl.responsibility-closure/1",
    ruleRevision: "mrl-1.0",
    normalizedInputs,
    graphDigest: digestBytes(canonicalBytes(["mao.mrl.responsibility-closure/1", built.spec])),
    state: input.lifecycle.status,
    owner,
    backup,
    nextActions: built.spec.transitions.filter(item => item.from === input.lifecycle.status)
      .map(item => ({ event: item.event, target: item.to, ...(item.deadlineSeconds !== undefined && { deadlineSeconds: item.deadlineSeconds }) })),
    obligationCodes: proof.obligations.map(item => item.code),
    diagnostics: proof.obligations.map(item => ({ ...item })),
    evidenceRefs: evidenceReferences(input.lifecycle.evidence),
    ok: proof.ok,
  };
  return { ...proof, spec: built.spec, receipt, ...(built.scriptDecision && { scriptDecision: built.scriptDecision }) };
}

/** Production fail-closed boundary. A failed proof is converted to one stable
 * FactoryError code and carries the individual MRL obligations for an audit
 * receipt. */
export function assertMachineResponsibilityClosure(input: MachineResponsibilityClosureInput): MachineResponsibilityClosure {
  const result = proveMachineResponsibilityClosure(input);
  if (!result.ok) {
    throw new FactoryError("MACHINE_RESPONSIBILITY_CLOSURE_FAILED", "Machine 责任闭环证明失败", {
      obligations: result.obligations.filter(item => item.status === "failed"),
      obligationCodes: result.obligations.filter(item => item.status === "failed").map(item => item.code),
      proofReceipt: result.receipt,
    });
  }
  return result;
}


