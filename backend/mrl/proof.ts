import type { RuleProgram } from "./rules";
import type { MrlValue } from "./evaluator";

type Row = MrlValue[];

export type ClosedLoopProofOptions = {
  responsibilityRelation?: string;
  decisionRelation?: string;
  responsibilityKeyColumns?: number[];
  decisionKeyColumns?: number[];
  /**
   * Optional columns that identify the same business case in each output
   * relation. The uniqueness columns above only prove that each relation is
   * internally deterministic and are not assumed to have the same meaning.
   * Supplying one coverage mapping requires the other and proves exact key
   * set equality across responsibility and decision rows.
   */
  responsibilityCoverageKeyColumns?: number[];
  decisionCoverageKeyColumns?: number[];
  /** Require an explicit cross-relation case-key mapping instead of count-only coverage. */
  requireCoverageKeys?: boolean;
  decisionActionColumn?: number;
  decisionStageColumn?: number;
  decisionDeadlineColumn?: number;
  terminalActions?: string[];
  allowUnbalanced?: boolean;
  rejectWarnings?: boolean;
  budget?: number;
  /** Optional lifecycle transition relation to close over all declared states. */
  transitionRelation?: string;
  transitionSourceColumn?: number;
  transitionTargetColumn?: number;
  transitionDeadlineColumn?: number;
  /** Columns that scope a state graph, such as lifecycle mode or tenant. */
  transitionScopeColumns?: number[];
  /** Terminal state names. Every non-terminal target must have an outgoing declaration. */
  transitionTerminalTargets?: string[];
};

export type ProofObligation = {
  code: string;
  status: "proved" | "failed";
  message: string;
  relation?: string;
};

export type ClosedLoopProof = {
  ok: boolean;
  obligations: ProofObligation[];
  rows: Record<string, Row[]>;
};

export type ResponsibilityPrincipal = {
  role: string;
  actor: string;
  /** Optional scoped execution context for this principal. */
  context?: string;
  /** Optional dispatch route selected by the responsibility policy. */
  dispatch?: string;
};

export type ResponsibilityState = {
  name: string;
  terminal?: boolean;
  owner?: ResponsibilityPrincipal;
  backup?: ResponsibilityPrincipal;
};

export type ResponsibilityTransition = {
  from: string;
  to: string;
  event: string;
  owner?: ResponsibilityPrincipal;
  handoffTo?: ResponsibilityPrincipal;
  deadlineSeconds?: number;
};

export type ResponsibilityInvalidation = {
  kind: "lease" | "generation" | "token";
  value: string;
  forbiddenOperations: string[];
  /** Operations the stale credential is still allowed to perform. */
  activeOperations?: string[];
};

export type ResponsibilityClosureSpec = {
  states: ResponsibilityState[];
  transitions: ResponsibilityTransition[];
  /** Events that must have a recovery edge from every listed state. */
  requiredRecoveryEvents?: Array<"failure" | "timeout" | "unknown_effect">;
  invalidations?: ResponsibilityInvalidation[];
};

export type ResponsibilityClosureProof = {
  ok: boolean;
  obligations: ProofObligation[];
};

/**
 * Prove the MAO responsibility state machine without invoking a host or an
 * external solver. This is the domain-level kernel for responsibility closure.
 * It checks ownership, backup ownership, handoff identity, invalidation fences
 * and that every non-terminal state reaches a declared terminal state.
 */
export function proveResponsibilityClosure(spec: ResponsibilityClosureSpec): ResponsibilityClosureProof {
  const obligations: ProofObligation[] = [];
  const add = (code: string, status: ProofObligation["status"], message: string, relation = "responsibility") => {
    obligations.push({ code, status, message, relation });
  };
  const validPrincipal = (principal: ResponsibilityPrincipal | undefined) => Boolean(
    principal && text(principal.role) && text(principal.actor)
      && (principal.context === undefined || text(principal.context))
      && (principal.dispatch === undefined || text(principal.dispatch)),
  );
  const samePrincipal = (left: ResponsibilityPrincipal | undefined, right: ResponsibilityPrincipal | undefined) => {
    if (!left || !right || left.role !== right.role || left.actor !== right.actor) return false;
    if (left.context !== undefined || right.context !== undefined) {
      if (!text(left.context) || left.context !== right.context) return false;
    }
    if (left.dispatch !== undefined || right.dispatch !== undefined) {
      if (!text(left.dispatch) || left.dispatch !== right.dispatch) return false;
    }
    return true;
  };
  const stateNames = new Set<string>();
  const states = new Map<string, ResponsibilityState>();
  for (const state of spec.states) {
    if (!text(state.name)) {
      add("MRL-PROOF-RESPONSIBILITY-STATE-INVALID", "failed", "every responsibility state needs a name");
      continue;
    }
    if (stateNames.has(state.name)) {
      add("MRL-PROOF-RESPONSIBILITY-STATE-DUPLICATE", "failed", `state ${state.name} is declared more than once`);
      continue;
    }
    stateNames.add(state.name);
    states.set(state.name, state);
    if (!state.terminal && !validPrincipal(state.owner)) add("MRL-PROOF-RESPONSIBILITY-OWNER-MISSING", "failed", `non-terminal state ${state.name} has no current owner`);
    if (!state.terminal && !validPrincipal(state.backup)) add("MRL-PROOF-RESPONSIBILITY-BACKUP-MISSING", "failed", `non-terminal state ${state.name} has no backup owner`);
    if (state.terminal && (state.owner || state.backup) && (!validPrincipal(state.owner) || state.backup && !validPrincipal(state.backup))) {
      add("MRL-PROOF-RESPONSIBILITY-OWNER-INVALID", "failed", `terminal state ${state.name} has an invalid owner declaration`);
    }
  }
  if (!states.size) add("MRL-PROOF-RESPONSIBILITY-STATE-EMPTY", "failed", "at least one responsibility state is required");
  const edges = new Map<string, ResponsibilityTransition[]>();
  const supportedRecoveryEvents: Array<NonNullable<ResponsibilityClosureSpec["requiredRecoveryEvents"]>[number]> = ["failure", "timeout", "unknown_effect"];
  const configuredRecoveryEvents = spec.requiredRecoveryEvents;
  if (configuredRecoveryEvents && configuredRecoveryEvents.length === 0) {
    add("MRL-PROOF-RESPONSIBILITY-RECOVERY-CONFIG", "failed", "requiredRecoveryEvents cannot be empty because it would disable recovery coverage");
  }
  const recoveryEvents = new Set(configuredRecoveryEvents ?? supportedRecoveryEvents);
  if (configuredRecoveryEvents) {
    for (const event of configuredRecoveryEvents) {
      if (!supportedRecoveryEvents.includes(event)) {
        add("MRL-PROOF-RESPONSIBILITY-RECOVERY-CONFIG", "failed", `unsupported recovery event ${String(event)}`);
      }
    }
  }
  for (const transition of spec.transitions) {
    if (!text(transition.from) || !text(transition.to) || !text(transition.event)) {
      add("MRL-PROOF-RESPONSIBILITY-TRANSITION-INVALID", "failed", "transitions need source, target and event");
      continue;
    }
    const from = states.get(transition.from), to = states.get(transition.to);
    if (!from || !to) {
      add("MRL-PROOF-RESPONSIBILITY-TRANSITION-STATE", "failed", `transition ${transition.from} -> ${transition.to} references an undeclared state`);
      continue;
    }
    // Every edge that enters a recoverable state must carry a bounded wake
    // deadline. A missing deadline is as unsafe as a zero or malformed one,
    // because the proof would otherwise close a live responsibility case
    // without an executable wake-up.
    if (!to.terminal && (transition.deadlineSeconds === undefined
      || !Number.isSafeInteger(transition.deadlineSeconds)
      || transition.deadlineSeconds <= 0)) {
      add("MRL-PROOF-RESPONSIBILITY-DEADLINE", "failed", `transition ${transition.event} has an invalid finite deadline`);
    } else if (transition.deadlineSeconds !== undefined && (!Number.isSafeInteger(transition.deadlineSeconds)
      || transition.deadlineSeconds < 0 || transition.deadlineSeconds === 0 && !to.terminal)) {
      add("MRL-PROOF-RESPONSIBILITY-DEADLINE", "failed", `transition ${transition.event} has an invalid finite deadline`);
    }
    if (!to.terminal && !transition.handoffTo) add("MRL-PROOF-RESPONSIBILITY-HANDOFF-MISSING", "failed", `handoff ${transition.event} has no explicit target owner`);
    if (!to.terminal && !validPrincipal(to.owner)) add("MRL-PROOF-RESPONSIBILITY-HANDOFF-OWNER", "failed", `handoff target ${to.name} has no accountable owner`);
    if (transition.handoffTo && !validPrincipal(transition.handoffTo)) {
      add("MRL-PROOF-RESPONSIBILITY-HANDOFF-INVALID", "failed", `handoff ${transition.event} has an invalid target owner`);
    } else if (transition.handoffTo && !to.terminal && validPrincipal(to.owner)
      && !samePrincipal(transition.handoffTo, to.owner)) {
      add("MRL-PROOF-RESPONSIBILITY-HANDOFF-MISMATCH", "failed", `handoff ${transition.event} does not match target owner ${to.name}`);
    }
    if (!from.terminal && !transition.owner) {
      add("MRL-PROOF-RESPONSIBILITY-OWNER-MISSING", "failed", `transition ${transition.event} has no current owner`);
    } else if (transition.owner && !validPrincipal(transition.owner)) {
      add("MRL-PROOF-RESPONSIBILITY-OWNER-INVALID", "failed", `transition ${transition.event} has an invalid current owner`);
    } else if (transition.owner) {
      if (!validPrincipal(from.owner) || !samePrincipal(transition.owner, from.owner)) {
        add("MRL-PROOF-RESPONSIBILITY-OWNER-MISMATCH", "failed", `transition ${transition.event} does not match source owner ${from.name}`);
      }
    }
    const list = edges.get(transition.from) ?? [];
    list.push(transition);
    edges.set(transition.from, list);
  }
  for (const state of states.values()) {
    if (state.terminal) continue;
    const outgoing = edges.get(state.name) ?? [];
    if (!outgoing.length) add("MRL-PROOF-RESPONSIBILITY-DEADEND", "failed", `non-terminal state ${state.name} has no recovery or completion transition`);
    for (const event of recoveryEvents) {
      if (!outgoing.some(edge => edge.event === event || (event === "unknown_effect" && edge.event === "unknown"))) {
        add("MRL-PROOF-RESPONSIBILITY-RECOVERY-MISSING", "failed", `state ${state.name} has no ${event} recovery transition`);
      }
    }
  }
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const reachesTerminal = (name: string): boolean => {
    const state = states.get(name);
    if (!state) return false;
    if (state.terminal) return true;
    if (visiting.has(name)) return false;
    if (visited.has(name)) return true;
    visiting.add(name);
    const result = (edges.get(name) ?? []).every(edge => reachesTerminal(edge.to));
    visiting.delete(name);
    if (result) visited.add(name);
    return result;
  };
  for (const state of states.values()) {
    if (!state.terminal && !reachesTerminal(state.name)) add("MRL-PROOF-RESPONSIBILITY-CLOSURE", "failed", `state ${state.name} cannot reach a terminal outcome`);
  }
  for (const invalidation of spec.invalidations ?? []) {
    if (!text(invalidation.value) || !invalidation.forbiddenOperations.length || invalidation.forbiddenOperations.some(operation => !text(operation))) {
      add("MRL-PROOF-RESPONSIBILITY-INVALIDATION", "failed", `${invalidation.kind} invalidation must deny at least one named operation`);
    }
    const requiredOperation: Record<ResponsibilityInvalidation["kind"], string> = { lease: "write", generation: "dispatch", token: "input" };
    if (!Object.hasOwn(requiredOperation, invalidation.kind)) add("MRL-PROOF-RESPONSIBILITY-INVALIDATION", "failed", "unknown invalidation kind");
    else if (!invalidation.forbiddenOperations.includes(requiredOperation[invalidation.kind])) {
      add("MRL-PROOF-RESPONSIBILITY-INVALIDATION", "failed", `${invalidation.kind} invalidation must forbid ${requiredOperation[invalidation.kind]}`);
    }
    const activeOperations = invalidation.activeOperations ?? [];
    if (activeOperations.some(operation => !text(operation))) add("MRL-PROOF-RESPONSIBILITY-INVALIDATION", "failed", `${invalidation.kind} active operations must be named`);
    const sensitive = new Set(["write", "dispatch", "input"]);
    const activeSensitive = activeOperations.filter(operation => sensitive.has(operation));
    if (activeSensitive.length) add("MRL-PROOF-RESPONSIBILITY-FENCE-ALLOWANCE", "failed", `${invalidation.kind} invalidation leaves forbidden active operation(s): ${activeSensitive.join(", ")}`);
  }
  if (!obligations.some(item => item.status === "failed")) {
    add("MRL-PROOF-RESPONSIBILITY-CLOSED", "proved", `${states.size} states have owners, backups, recovery edges and terminal closure`);
    if ((spec.invalidations ?? []).length) add("MRL-PROOF-RESPONSIBILITY-FENCING", "proved", `${spec.invalidations!.length} lease, generation or token invalidation fence(s) deny writes`);
  }
  return { ok: obligations.every(item => item.status === "proved"), obligations };
}

const text = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const keyOf = (row: Row, columns: number[]) => JSON.stringify(columns.map(index => row[index]));
const validColumns = (columns: number[]) => Array.isArray(columns) && columns.length > 0
  && columns.every(index => Number.isSafeInteger(index) && index >= 0);

function coverageKeys(rows: Row[], columns: number[], relation: string, add: (code: string, status: ProofObligation["status"], message: string, relation?: string) => void): Set<string> | undefined {
  if (!validColumns(columns)) {
    add("MRL-PROOF-COVERAGE-KEY-INVALID", "failed", "coverage key columns must be non-empty non-negative integers", relation);
    return undefined;
  }
  const keys = new Set<string>();
  for (const row of rows) {
    if (columns.some(index => index >= row.length)) {
      add("MRL-PROOF-COVERAGE-KEY-INVALID", "failed", "coverage key column is outside the derived row", relation);
      return undefined;
    }
    const key = keyOf(row, columns);
    if (keys.has(key)) {
      add("MRL-PROOF-COVERAGE-KEY-DUPLICATE", "failed", `multiple rows share coverage case key ${key}`, relation);
    }
    keys.add(key);
  }
  return keys;
}

/**
 * Run the small, executable proof kernel used for responsibility policies.
 * RuleProgram already proves parsing, typing, ownership and stratification.
 * This layer adds the business closure obligations that cannot be expressed by
 * a relation declaration alone: every evaluated case needs one accountable
 * owner, one next decision, and a finite positive wake deadline.
 */
export function proveClosedLoop(program: RuleProgram, facts: Record<string, Row[]> = {}, options: ClosedLoopProofOptions = {}): ClosedLoopProof {
  const responsibilityRelation = options.responsibilityRelation ?? "responsibility";
  const decisionRelation = options.decisionRelation ?? "candidate";
  const keyColumns = options.responsibilityKeyColumns ?? [2];
  const decisionKeyColumns = options.decisionKeyColumns ?? [1];
  const responsibilityCoverageKeyColumns = options.responsibilityCoverageKeyColumns;
  const decisionCoverageKeyColumns = options.decisionCoverageKeyColumns;
  const actionColumn = options.decisionActionColumn ?? 0;
  const stageColumn = options.decisionStageColumn ?? 1;
  const deadlineColumn = options.decisionDeadlineColumn ?? 2;
  const obligations: ProofObligation[] = [];
  const rows: Record<string, Row[]> = {};
  const add = (code: string, status: ProofObligation["status"], message: string, relation?: string) => {
    obligations.push({ code, status, message, ...(relation ? { relation } : {}) });
  };

  // A closure proof must identify the rows it is proving with real columns.
  // Previously an out-of-range or empty key silently collapsed every row to
  // the same JSON key, allowing an ambiguous policy to appear unique.
  if (!validColumns(keyColumns)) add("MRL-PROOF-KEY-INVALID", "failed", "responsibility key columns must be non-empty non-negative integers", responsibilityRelation);
  if (!validColumns(decisionKeyColumns)) add("MRL-PROOF-KEY-INVALID", "failed", "decision key columns must be non-empty non-negative integers", decisionRelation);
  const hasResponsibilityCoverageKeys = responsibilityCoverageKeyColumns !== undefined;
  const hasDecisionCoverageKeys = decisionCoverageKeyColumns !== undefined;
  if (hasResponsibilityCoverageKeys !== hasDecisionCoverageKeys) {
    add("MRL-PROOF-COVERAGE-KEY-INVALID", "failed", "responsibility and decision coverage key columns must be supplied together", "coverage");
  }
  if (options.requireCoverageKeys && !hasResponsibilityCoverageKeys) {
    add("MRL-PROOF-COVERAGE-KEY-UNVERIFIED", "failed", "an explicit cross-relation coverage key mapping is required", "coverage");
  }
  for (const [name, index] of [[decisionRelation, actionColumn], [decisionRelation, stageColumn], [decisionRelation, deadlineColumn]] as const) {
    if (!Number.isSafeInteger(index) || index < 0) add("MRL-PROOF-KEY-INVALID", "failed", `${name} decision columns must be non-negative integers`, name);
  }

  if (options.rejectWarnings !== false && program.warnings.length) {
    add("MRL-PROOF-WARNINGS", "failed", `${program.warnings.length} static warning(s) remain before proof`, "program");
  }

  const outputRelations = [responsibilityRelation, decisionRelation];
  for (const name of outputRelations) {
    const declaration = program.relations.get(name);
    const definitions = program.rules.filter(rule => rule.relation === name);
    if (declaration && (declaration.input || declaration.open)) {
      add("MRL-PROOF-OUTPUT-MUTABLE", "failed", `proof output relation ${name} must be closed and derived`, name);
    }
    if (declaration && !definitions.length) {
      add("MRL-PROOF-UNREACHABLE", "failed", `proof output relation ${name} has no defining rule`, name);
    }
  }

  let model;
  try {
    model = program.evaluate(facts, options.budget ?? 100_000);
  } catch (error) {
    add("MRL-PROOF-EVALUATION", "failed", error instanceof Error ? error.message : String(error));
    return { ok: false, obligations, rows };
  }
  for (const name of [responsibilityRelation, decisionRelation]) {
    if (!program.relations.has(name)) {
      add("MRL-PROOF-RELATION-MISSING", "failed", `required relation ${name} is not declared`, name);
      continue;
    }
    rows[name] = model.rowsOf(name);
  }
  if (options.transitionRelation !== undefined && program.relations.has(options.transitionRelation)) {
    rows[options.transitionRelation] = model.rowsOf(options.transitionRelation);
  }

  const responsibilities = rows[responsibilityRelation] ?? [];
  if (!responsibilities.length && program.relations.has(responsibilityRelation)) {
    add("MRL-PROOF-OWNER-MISSING", "failed", "no accountable owner was derived", responsibilityRelation);
  } else {
    const seen = new Set<string>();
    for (const row of responsibilities) {
    if (keyColumns.some(index => index >= row.length)) {
        add("MRL-PROOF-KEY-INVALID", "failed", "responsibility key column is outside the derived row", responsibilityRelation);
        continue;
      }
      const key = keyOf(row, keyColumns);
      if (seen.has(key)) add("MRL-PROOF-OWNER-AMBIGUOUS", "failed", `multiple owners were derived for ${key}`, responsibilityRelation);
      seen.add(key);
      if (!text(row[0]) || !text(row[1]) || !text(row[2]) || !text(row[3])) {
        add("MRL-PROOF-OWNER-INVALID", "failed", "each responsibility row needs role, actor, context and dispatch", responsibilityRelation);
      }
    }
    if (responsibilities.length && !obligations.some(item => item.status === "failed" && item.relation === responsibilityRelation)) {
      add("MRL-PROOF-OWNER-COVERAGE", "proved", `${responsibilities.length} responsibility row(s) have a unique accountable owner`, responsibilityRelation);
    }
  }

  const decisions = rows[decisionRelation] ?? [];
  if (!decisions.length && program.relations.has(decisionRelation)) {
    add("MRL-PROOF-DECISION-MISSING", "failed", "no next decision was derived", decisionRelation);
  } else {
    const seenDecisions = new Set<string>();
    for (const row of decisions) {
      if (decisionKeyColumns.some(index => index >= row.length) || [actionColumn, stageColumn, deadlineColumn].some(index => index >= row.length)) {
        add("MRL-PROOF-KEY-INVALID", "failed", "decision key or action column is outside the derived row", decisionRelation);
        continue;
      }
      const key = keyOf(row, decisionKeyColumns);
      if (seenDecisions.has(key)) add("MRL-PROOF-DECISION-AMBIGUOUS", "failed", `multiple decisions were derived for ${key}`, decisionRelation);
      seenDecisions.add(key);
      const action = row[actionColumn];
      const stage = row[stageColumn];
      const deadline = row[deadlineColumn];
      if (!text(action) || !text(stage)) add("MRL-PROOF-DECISION-INVALID", "failed", "each decision needs an action and next stage", decisionRelation);
      const zeroAllowed = typeof action === "string" && (options.terminalActions ?? []).includes(action);
      if (typeof deadline !== "number" || !Number.isSafeInteger(deadline) || deadline < 0 || deadline === 0 && !zeroAllowed) {
        add("MRL-PROOF-TERMINATION", "failed", "each decision needs a finite non-negative wake deadline, with zero reserved for terminal actions", decisionRelation);
      }
    }
    if (!options.allowUnbalanced && responsibilities.length !== decisions.length) {
      add("MRL-PROOF-COVERAGE", "failed", `responsibility rows (${responsibilities.length}) and decision rows (${decisions.length}) are not balanced`);
    }
    if (hasResponsibilityCoverageKeys && hasDecisionCoverageKeys && responsibilityCoverageKeyColumns && decisionCoverageKeyColumns) {
      const responsibilityCoverage = coverageKeys(responsibilities, responsibilityCoverageKeyColumns, responsibilityRelation, add);
      const decisionCoverage = coverageKeys(decisions, decisionCoverageKeyColumns, decisionRelation, add);
      if (responsibilityCoverage && decisionCoverage) {
        const missingDecisions = [...responsibilityCoverage].filter(key => !decisionCoverage.has(key));
        const missingResponsibilities = [...decisionCoverage].filter(key => !responsibilityCoverage.has(key));
        if (missingDecisions.length || missingResponsibilities.length) {
          add(
            "MRL-PROOF-COVERAGE-KEY-MISMATCH",
            "failed",
            `responsibility and decision case keys differ (missing decisions: ${missingDecisions.length}, missing responsibilities: ${missingResponsibilities.length})`,
            "coverage",
          );
        } else {
          add("MRL-PROOF-COVERAGE-KEYS", "proved", `${responsibilityCoverage.size} case key(s) match across responsibility and decision relations`, "coverage");
        }
      }
    }
    if (decisions.length && !obligations.some(item => item.status === "failed" && item.relation === decisionRelation)) {
      add("MRL-PROOF-DECISION-COVERAGE", "proved", `${decisions.length} decision row(s) have finite next steps`, decisionRelation);
    }
  }

  if (options.transitionRelation !== undefined) {
    const relation = options.transitionRelation;
    const declaration = program.relations.get(relation);
    const transitions = rows[relation] ?? [];
    const sourceColumn = options.transitionSourceColumn ?? 0;
    const targetColumn = options.transitionTargetColumn ?? 1;
    const deadlineColumn = options.transitionDeadlineColumn ?? 2;
    const scopeColumns = options.transitionScopeColumns ?? [];
    const terminals = new Set(options.transitionTerminalTargets ?? []);
    const transitionRelationErrors = (code: string, message: string) => add(code, "failed", message, relation);
    if (!declaration) {
      transitionRelationErrors("MRL-PROOF-TRANSITION-MISSING", `required transition relation ${relation} is not declared`);
    } else if (declaration.input || declaration.open) {
      transitionRelationErrors("MRL-PROOF-TRANSITION-MUTABLE", "transition relation must be closed and derived");
    } else if (!transitions.length) {
      transitionRelationErrors("MRL-PROOF-TRANSITION-EMPTY", "transition relation has no declared edges");
    } else if (!terminals.size) {
      transitionRelationErrors("MRL-PROOF-TERMINAL-UNDECLARED", "at least one terminal transition target must be declared");
    } else if (![sourceColumn, targetColumn, deadlineColumn, ...scopeColumns].every(index => Number.isSafeInteger(index) && index >= 0)) {
      transitionRelationErrors("MRL-PROOF-TRANSITION-COLUMNS", "transition columns must be non-negative integers");
    } else {
      const sourceKey = (row: Row) => JSON.stringify([...scopeColumns.map(index => row[index]), row[sourceColumn]]);
      const targetKey = (row: Row) => JSON.stringify([...scopeColumns.map(index => row[index]), row[targetColumn]]);
      const sourceName = (row: Row) => String(row[sourceColumn]);
      const targetName = (row: Row) => String(row[targetColumn]);
      const edges = new Map<string, Set<string>>();
      const sourceNames = new Map<string, string>();
      const targetNames = new Map<string, string>();
      let valid = true;
      for (const row of transitions) {
        if ([sourceColumn, targetColumn, deadlineColumn, ...scopeColumns].some(index => index >= row.length)) {
          transitionRelationErrors("MRL-PROOF-TRANSITION-COLUMNS", "transition column is outside the derived row");
          valid = false;
          continue;
        }
        const source = sourceKey(row);
        const target = targetKey(row);
        const from = sourceName(row), to = targetName(row);
        sourceNames.set(source, from); targetNames.set(target, to);
        const deadline = row[deadlineColumn];
        if (typeof deadline !== "number" || !Number.isSafeInteger(deadline) || deadline < 0
          || deadline === 0 && !terminals.has(to)) {
          transitionRelationErrors("MRL-PROOF-TRANSITION-DEADLINE", `transition ${from} -> ${to} needs a finite positive deadline unless the target is terminal`);
          valid = false;
        }
        const targets = edges.get(source) ?? new Set<string>();
        targets.add(target); edges.set(source, targets);
      }
      if (valid) {
        const sources = new Set(edges.keys());
        for (const [source, targets] of edges) {
          for (const target of targets) {
            const targetNameValue = targetNames.get(target) ?? "";
            if (!terminals.has(targetNameValue) && !sources.has(target)) {
              transitionRelationErrors("MRL-PROOF-TRANSITION-DEADEND", `transition target ${targetNameValue} has no outgoing declaration`);
              valid = false;
            }
          }
        }
        const visiting = new Set<string>(), visited = new Set<string>();
        const visit = (node: string): boolean => {
          if (terminals.has(targetNames.get(node) ?? sourceNames.get(node) ?? "")) return true;
          if (visiting.has(node)) return false;
          if (visited.has(node)) return true;
          visiting.add(node);
          for (const next of edges.get(node) ?? []) if (!visit(next)) return false;
          visiting.delete(node); visited.add(node); return true;
        };
        for (const source of sources) {
          if (!visit(source)) {
            transitionRelationErrors("MRL-PROOF-TRANSITION-CYCLE", `transition graph does not reach a terminal state from ${sourceNames.get(source) ?? source}`);
            valid = false;
            break;
          }
        }
        if (valid) add("MRL-PROOF-TRANSITION-CLOSURE", "proved", `${transitions.length} transition edge(s) reach declared terminal states`, relation);
      }
    }
  }
  return { ok: obligations.every(item => item.status === "proved"), obligations, rows };
}
