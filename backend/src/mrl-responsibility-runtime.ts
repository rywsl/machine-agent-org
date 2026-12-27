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
import { isTrustedMachineRuntimeFencing } from "./machine-lifecycle-contract";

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
  /** Non-sensitive runtime fencing evidence. Raw bearer tokens are never
   * accepted here. The proof records the digest and epochs that bound the
   * lifecycle case, when a trusted adapter has supplied them. */
  fencing?: ResponsibilityFencingEvidence;
};

export type ResponsibilityFencingEvidence = {
  source?: string;
  leaseEpoch?: number;
  connectionEpoch?: number;
  generation?: number;
  tokenDigest?: string;
  evidenceRef?: string;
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
      fencing?: ResponsibilityFencingEvidence;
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
  fencingStatus: "bound" | "unverified" | "missing";
  fencing?: ResponsibilityFencingEvidence;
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

function requiredBackupOwner(value: unknown): ResponsibilityPrincipal {
  if (!principal(value)) {
    throw new FactoryError("MACHINE_RESPONSIBILITY_BACKUP_REQUIRED", "Machine 生命周期缺少 Foreman 指定的备用责任人", {
      action: "machine.responsibility.assign_backup",
      reason: "backup_owner_missing",
    });
  }
  if (value.role !== "foreman") {
    throw new FactoryError("MACHINE_RESPONSIBILITY_BACKUP_INVALID", "Machine 备用责任人必须是 Foreman", {
      action: "machine.responsibility.assign_backup",
      reason: "backup_owner_must_be_foreman",
    });
  }
  return value;
}

function validDigest(value: unknown): value is string {
  return typeof value === "string" && /^(?:sha256:)?[0-9a-f]{64}$/i.test(value);
}

function normalizeFencing(value: unknown): ResponsibilityFencingEvidence | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const input = value as Record<string, unknown>;
  const result: ResponsibilityFencingEvidence = {};
  if (typeof input.source === "string" && input.source.trim()) result.source = input.source.trim().slice(0, 192);
  for (const key of ["leaseEpoch", "connectionEpoch", "generation"] as const) {
    if (input[key] !== undefined) {
      if (!Number.isSafeInteger(input[key]) || Number(input[key]) < 0) return undefined;
      result[key] = Number(input[key]);
    }
  }
  if (input.tokenDigest !== undefined) {
    if (!validDigest(input.tokenDigest)) return undefined;
    result.tokenDigest = input.tokenDigest.toLowerCase();
  }
  if (input.evidenceRef !== undefined) {
    if (typeof input.evidenceRef !== "string" || !input.evidenceRef.trim() || input.evidenceRef.length > 512) return undefined;
    result.evidenceRef = input.evidenceRef.trim();
  }
  return Object.keys(result).length ? result : undefined;
}

function fencingFromEvidence(evidence: Record<string, unknown>[] | undefined): ResponsibilityFencingEvidence | undefined {
  for (const item of [...(evidence ?? [])].reverse()) {
    const candidate = normalizeFencing(item.fencing ?? item.fencingEvidence);
    if (candidate && (candidate.tokenDigest || candidate.leaseEpoch !== undefined || candidate.connectionEpoch !== undefined || candidate.evidenceRef)) return candidate;
  }
  return undefined;
}

function fencingMatchesLifecycleEvidence(lifecycle: MachineResponsibilityLifecycle, fencing: ResponsibilityFencingEvidence): boolean {
  if (!fencing.source || !fencing.evidenceRef || !isTrustedMachineRuntimeFencing(fencing)) return false;
  if (fencing.generation !== undefined && lifecycle.generation !== undefined && fencing.generation !== lifecycle.generation) return false;
  return (lifecycle.evidence ?? []).some(item => {
    const candidate = normalizeFencing(item.fencing ?? item.fencingEvidence);
    return candidate !== undefined && JSON.stringify(candidate) === JSON.stringify(fencing);
  });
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
  const fencing = normalizeFencing(lifecycle.fencing) ?? fencingFromEvidence(lifecycle.evidence);
  const backup = requiredBackupOwner(input.backup);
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
      // A concrete lifecycle handoff keeps the same operational status but
      // starts a new authority generation. Close the current proof case at
      // the takeover terminal so the receipt records the owner change and
      // never treats the old owner as responsible for the next generation.
      transitions.push({ from: status, to: "taken_over", event: "handoff", owner: currentOwner, handoffTo: backup, deadlineSeconds: 0 });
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
  const backup = requiredBackupOwner(input.backup);
  const terminalStatuses = [...new Set((input.terminalStatuses
    ?? (input.lifecycle.kind ? defaultTerminalStatusesByKind[input.lifecycle.kind] : defaultTerminalStatuses))
    .filter(status => typeof status === "string"))];
  const fencing = normalizeFencing(input.lifecycle.fencing) ?? fencingFromEvidence(input.lifecycle.evidence);
  const normalizedInputs: ResponsibilityProofReceipt["normalizedInputs"] = {
    lifecycle: {
      status: input.lifecycle.status,
      ...(input.lifecycle.kind && { kind: input.lifecycle.kind }),
      owner,
      ...(typeof input.lifecycle.generation === "number" && { generation: input.lifecycle.generation }),
      ...(fencing && { fencing: { ...fencing } }),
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
    fencingStatus: fencing ? (fencingMatchesLifecycleEvidence(input.lifecycle, fencing) ? "bound" : "unverified") : "missing",
    ...(fencing && { fencing: { ...fencing } }),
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


