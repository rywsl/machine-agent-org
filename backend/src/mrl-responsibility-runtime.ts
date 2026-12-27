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
};

const recoveryEvents: Array<"failure" | "timeout" | "unknown_effect"> = ["failure", "timeout", "unknown_effect"];
const defaultTerminalStatusesByKind: Record<NonNullable<MachineResponsibilityLifecycle["kind"]>, string[]> = {
  configuration: ["retired"],
  runtime: ["retired"],
  local: ["removed"],
};
const defaultTerminalStatuses = ["retired", "removed"];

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
  return { role: decision.role, actor: decision.actor };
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
  const terminal = new Set((input.terminalStatuses
    ?? (lifecycle.kind ? defaultTerminalStatusesByKind[lifecycle.kind] : defaultTerminalStatuses))
    .filter(status => typeof status === "string"));
  const currentTerminal = terminal.has(lifecycle.status);
  const states: ResponsibilityState[] = [{
    name: lifecycle.status,
    ...(currentTerminal ? { terminal: true } : { owner: currentOwner, backup }),
  }];
  const transitions: ResponsibilityTransition[] = input.transitions ? [...input.transitions] : [];
  if (!currentTerminal && !transitions.length) {
    states.push({ name: "succeeded", terminal: true }, { name: "failed", terminal: true }, { name: "taken_over", terminal: true });
    transitions.push(
      { from: lifecycle.status, to: "succeeded", event: "complete", deadlineSeconds: 0 },
      { from: lifecycle.status, to: "failed", event: "failure", handoffTo: backup, deadlineSeconds: 0 },
      { from: lifecycle.status, to: "failed", event: "timeout", handoffTo: backup, deadlineSeconds: 0 },
      { from: lifecycle.status, to: "taken_over", event: "unknown_effect", handoffTo: backup, deadlineSeconds: 0 },
    );
  }
  const invalidations = [...(input.invalidations ?? [])];
  if (Number.isSafeInteger(lifecycle.generation) && lifecycle.generation > 0
    && !invalidations.some(item => item.kind === "generation")) {
    invalidations.push({
      kind: "generation",
      value: `generation-${lifecycle.generation - 1}`,
      forbiddenOperations: ["dispatch"],
    });
  }
  return {
    spec: {
      states,
      transitions,
      requiredRecoveryEvents: input.requiredRecoveryEvents ?? (currentTerminal ? [] : recoveryEvents),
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
  return { ...proof, spec: built.spec, ...(built.scriptDecision && { scriptDecision: built.scriptDecision }) };
}

/** Production fail-closed boundary. A failed proof is converted to one stable
 * FactoryError code and carries the individual MRL obligations for an audit
 * receipt. */
export function assertMachineResponsibilityClosure(input: MachineResponsibilityClosureInput): MachineResponsibilityClosure {
  const result = proveMachineResponsibilityClosure(input);
  if (!result.ok) {
    throw new FactoryError("MACHINE_RESPONSIBILITY_CLOSURE_FAILED", "Machine 责任闭环证明失败", {
      obligations: result.obligations.filter(item => item.status === "failed"),
    });
  }
  return result;
}


