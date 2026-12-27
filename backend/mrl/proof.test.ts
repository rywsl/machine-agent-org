import { expect, test } from "bun:test";
import { buildRuleProgram, proveClosedLoop, proveResponsibilityClosure } from "./index";

const source = `module policy.
@input rel state(name: string, mode: string).
rel responsibility(role: string, actor: string, context: string, dispatch: string).
rel candidate(action: string, stage: string, seconds: int).
responsibility("operator", "op-1", "ctx-1", "script") :- state("job-1", "open").
candidate("verify", "checking", 30) :- state("job-1", "open").`;

test("MRL closed-loop proof establishes an owner and a finite next step", () => {
  const result = proveClosedLoop(buildRuleProgram([{ name: "policy", source }]), { state: [["job-1", "open"]] });
  expect(result.ok).toBe(true);
  expect(result.obligations.map(item => item.code)).toEqual(["MRL-PROOF-OWNER-COVERAGE", "MRL-PROOF-DECISION-COVERAGE"]);
});

test("MRL responsibility closure proves owners, backups, handoffs, fencing and terminal reachability", () => {
  const result = proveResponsibilityClosure({
    states: [
      { name: "running", owner: { role: "operator", actor: "op-1" }, backup: { role: "foreman", actor: "fm-1" } },
      { name: "repair", owner: { role: "foreman", actor: "fm-1" }, backup: { role: "operator", actor: "op-1" } },
      { name: "succeeded", terminal: true },
      { name: "failed", terminal: true },
    ],
    transitions: [
      { from: "running", to: "succeeded", event: "complete", owner: { role: "operator", actor: "op-1" }, deadlineSeconds: 0 },
      { from: "running", to: "repair", event: "failure", owner: { role: "operator", actor: "op-1" }, handoffTo: { role: "foreman", actor: "fm-1" }, deadlineSeconds: 60 },
      { from: "running", to: "repair", event: "timeout", owner: { role: "operator", actor: "op-1" }, handoffTo: { role: "foreman", actor: "fm-1" }, deadlineSeconds: 60 },
      { from: "running", to: "repair", event: "unknown_effect", owner: { role: "operator", actor: "op-1" }, handoffTo: { role: "foreman", actor: "fm-1" }, deadlineSeconds: 60 },
      { from: "repair", to: "failed", event: "failure", owner: { role: "foreman", actor: "fm-1" }, deadlineSeconds: 0 },
      { from: "repair", to: "failed", event: "timeout", owner: { role: "foreman", actor: "fm-1" }, deadlineSeconds: 0 },
      { from: "repair", to: "failed", event: "unknown_effect", owner: { role: "foreman", actor: "fm-1" }, deadlineSeconds: 0 },
    ],
    requiredRecoveryEvents: ["failure", "timeout", "unknown_effect"],
    invalidations: [
      { kind: "lease", value: "lease-1", forbiddenOperations: ["write", "renew"] },
      { kind: "generation", value: "generation-1", forbiddenOperations: ["dispatch"] },
      { kind: "token", value: "token-1", forbiddenOperations: ["input"] },
    ],
  });
  expect(result.ok).toBe(true);
  expect(result.obligations.map(item => item.code)).toContain("MRL-PROOF-RESPONSIBILITY-CLOSED");
  expect(result.obligations.map(item => item.code)).toContain("MRL-PROOF-RESPONSIBILITY-FENCING");
});

test("MRL responsibility closure rejects an ownerless handoff and a non-terminal cycle", () => {
  const result = proveResponsibilityClosure({
    states: [
      { name: "running", owner: { role: "operator", actor: "op-1" } },
      { name: "repair", owner: { role: "operator", actor: "op-1" } },
    ],
    transitions: [
      { from: "running", to: "repair", event: "failure", deadlineSeconds: 30 },
      { from: "repair", to: "running", event: "timeout", deadlineSeconds: 30 },
    ],
    requiredRecoveryEvents: ["failure", "timeout"],
  });
  expect(result.ok).toBe(false);
  const codes = result.obligations.map(item => item.code);
  expect(codes).toContain("MRL-PROOF-RESPONSIBILITY-BACKUP-MISSING");
  expect(codes).toContain("MRL-PROOF-RESPONSIBILITY-HANDOFF-MISSING");
  expect(codes).toContain("MRL-PROOF-RESPONSIBILITY-CLOSURE");
});

test("MRL responsibility closure rejects missing live deadlines and owner mismatches", () => {
  const owner = { role: "operator", actor: "op-1" };
  const foreman = { role: "foreman", actor: "fm-1" };
  const result = proveResponsibilityClosure({
    states: [
      { name: "running", owner, backup: foreman },
      { name: "repair", owner: foreman, backup: owner },
      { name: "done", terminal: true },
    ],
    transitions: [
      { from: "running", to: "repair", event: "failure", owner: foreman, handoffTo: owner },
      { from: "running", to: "done", event: "complete", owner: foreman, deadlineSeconds: 0 },
    ],
  });
  expect(result.ok).toBe(false);
  const codes = result.obligations.map(item => item.code);
  expect(codes).toContain("MRL-PROOF-RESPONSIBILITY-DEADLINE");
  expect(codes).toContain("MRL-PROOF-RESPONSIBILITY-HANDOFF-MISMATCH");
  expect(codes).toContain("MRL-PROOF-RESPONSIBILITY-OWNER-MISMATCH");
});

test("MRL responsibility closure requires handoff to match the recoverable target owner", () => {
  const result = proveResponsibilityClosure({
    states: [
      { name: "running", owner: { role: "operator", actor: "op-1" }, backup: { role: "foreman", actor: "fm-1" } },
      { name: "repair", owner: { role: "foreman", actor: "fm-1" }, backup: { role: "operator", actor: "op-1" } },
      { name: "done", terminal: true },
    ],
    transitions: [
      { from: "running", to: "repair", event: "failure", handoffTo: { role: "operator", actor: "op-1" }, deadlineSeconds: 30 },
      { from: "repair", to: "done", event: "complete", owner: { role: "foreman", actor: "fm-1" }, deadlineSeconds: 0 },
    ],
  });
  expect(result.ok).toBe(false);
  expect(result.obligations.map(item => item.code)).toContain("MRL-PROOF-RESPONSIBILITY-HANDOFF-MISMATCH");
});

test("MRL responsibility closure matches principal context and dispatch", () => {
  const result = proveResponsibilityClosure({
    states: [
      { name: "running", owner: { role: "operator", actor: "op-1", context: "ctx-1", dispatch: "runtime" }, backup: { role: "foreman", actor: "fm-1", context: "biz-1", dispatch: "foreman" } },
      { name: "done", terminal: true },
    ],
    transitions: [
      { from: "running", to: "done", event: "complete", owner: { role: "operator", actor: "op-1", context: "ctx-2", dispatch: "runtime" }, deadlineSeconds: 0 },
    ],
    requiredRecoveryEvents: ["failure", "timeout", "unknown_effect"],
  });
  expect(result.ok).toBe(false);
  expect(result.obligations.map(item => item.code)).toContain("MRL-PROOF-RESPONSIBILITY-OWNER-MISMATCH");
});

test("MRL responsibility closure rejects active writes under invalidated fences", () => {
  const result = proveResponsibilityClosure({
    states: [
      { name: "running", owner: { role: "operator", actor: "op-1" }, backup: { role: "foreman", actor: "fm-1" } },
      { name: "done", terminal: true },
    ],
    transitions: [{ from: "running", to: "done", event: "complete", deadlineSeconds: 0 }],
    invalidations: [
      { kind: "lease", value: "lease-old", forbiddenOperations: ["write"], activeOperations: ["write"] },
      { kind: "generation", value: "generation-old", forbiddenOperations: ["dispatch"], activeOperations: ["dispatch"] },
      { kind: "token", value: "token-old", forbiddenOperations: ["input"], activeOperations: ["input"] },
    ],
  });
  expect(result.ok).toBe(false);
  expect(result.obligations.filter(item => item.code === "MRL-PROOF-RESPONSIBILITY-FENCE-ALLOWANCE")).toHaveLength(3);
});

test("MRL responsibility closure cannot disable recovery coverage or omit a live transition owner", () => {
  const owner = { role: "operator", actor: "op-1" };
  const backup = { role: "foreman", actor: "fm-1" };
  const emptyRecovery = proveResponsibilityClosure({
    states: [{ name: "running", owner, backup }, { name: "done", terminal: true }],
    transitions: [{ from: "running", to: "done", event: "complete", owner, deadlineSeconds: 0 }],
    requiredRecoveryEvents: [],
  });
  expect(emptyRecovery.ok).toBe(false);
  expect(emptyRecovery.obligations.map(item => item.code)).toContain("MRL-PROOF-RESPONSIBILITY-RECOVERY-CONFIG");

  const missingOwner = proveResponsibilityClosure({
    states: [{ name: "running", owner, backup }, { name: "done", terminal: true }],
    transitions: [{ from: "running", to: "done", event: "complete", deadlineSeconds: 0 }],
    requiredRecoveryEvents: ["failure", "timeout", "unknown_effect"],
  });
  expect(missingOwner.ok).toBe(false);
  expect(missingOwner.obligations.map(item => item.code)).toContain("MRL-PROOF-RESPONSIBILITY-OWNER-MISSING");
});

test("MRL closed-loop proof rejects missing responsibility and non-positive deadlines", () => {
  const broken = `module broken.
@input rel state(name: string).
rel responsibility(role: string, actor: string, context: string, dispatch: string).
rel candidate(action: string, stage: string, seconds: int).
candidate("wait", "waiting", 0) :- state("job-1").`;
  const result = proveClosedLoop(buildRuleProgram([{ name: "broken", source: broken }]), { state: [["job-1"]] });
  expect(result.ok).toBe(false);
  const codes = result.obligations.map(item => item.code);
  expect(codes.includes("MRL-PROOF-OWNER-MISSING")).toBe(true);
  expect(codes.includes("MRL-PROOF-TERMINATION")).toBe(true);
});

test("MRL closed-loop proof rejects ambiguous decisions and unreachable outputs", () => {
  const broken = `module broken.
    @input rel state(name: string).
    rel responsibility(role: string, actor: string, context: string, dispatch: string).
    rel candidate(action: string, stage: string, seconds: int).
    responsibility("operator", "op-1", "ctx-1", "script") :- state("job-1").
    candidate("verify", "checking", 30) :- state("job-1").
    candidate("wait", "checking", 30) :- state("job-1").`;
  const result = proveClosedLoop(buildRuleProgram([{ name: "broken", source: broken }]), { state: [["job-1"]] });
  expect(result.ok).toBe(false);
  expect(result.obligations.some(item => item.code === "MRL-PROOF-DECISION-AMBIGUOUS")).toBe(true);
});

test("MRL closed-loop proof allows zero deadlines only for declared terminal actions", () => {
  const source = `module terminal.
    @input rel state(name: string).
    rel responsibility(role: string, actor: string, context: string, dispatch: string).
    rel candidate(action: string, stage: string, seconds: int).
    responsibility("operator", "op-1", "ctx-1", "script") :- state("job-1").
    candidate("admit", "ready", 0) :- state("job-1").`;
  const result = proveClosedLoop(buildRuleProgram([{ name: "terminal", source }]), { state: [["job-1"]] }, { terminalActions: ["admit"] });
  expect(result.ok).toBe(true);
});

test("MRL closed-loop proof requires an explicit responsibility dispatch", () => {
  const source = `module missing_dispatch.
    @input rel state(name: string).
    rel responsibility(role: string, actor: string, context: string, dispatch: string).
    rel candidate(action: string, stage: string, seconds: int).
    responsibility("operator", "op-1", "ctx-1", "") :- state("job-1").
    candidate("verify", "checking", 30) :- state("job-1").`;
  const result = proveClosedLoop(buildRuleProgram([{ name: "missing_dispatch", source }]), { state: [["job-1"]] });
  expect(result.ok).toBe(false);
  expect(result.obligations.some(item => item.code === "MRL-PROOF-OWNER-INVALID")).toBe(true);
});

test("MRL closed-loop proof rejects invalid or out-of-range identity columns", () => {
  const valid = buildRuleProgram([{ name: "policy", source }]);
  expect(proveClosedLoop(valid, { state: [["job-1", "open"]] }, { responsibilityKeyColumns: [], decisionKeyColumns: [99] }).ok).toBe(false);
  const shortRows = proveClosedLoop(valid, { state: [["job-1", "open"]] }, { responsibilityKeyColumns: [99] });
  expect(shortRows.obligations.some(item => item.code === "MRL-PROOF-KEY-INVALID")).toBe(true);
});

test("MRL closed-loop proof can require exact semantic case-key coverage", () => {
  const mapped = `module mapped.
    @input rel state(name: string).
    rel responsibility(role: string, actor: string, case_id: string, dispatch: string).
    rel candidate(action: string, case_id: string, seconds: int).
    responsibility("operator", "op-1", N, "script") :- state(N).
    candidate("verify", N, 30) :- state(N).`;
  const result = proveClosedLoop(buildRuleProgram([{ name: "mapped", source: mapped }]), { state: [["job-1"]] }, {
    responsibilityCoverageKeyColumns: [2],
    decisionCoverageKeyColumns: [1],
    requireCoverageKeys: true,
  });
  expect(result.ok).toBe(true);
  expect(result.obligations.some(item => item.code === "MRL-PROOF-COVERAGE-KEYS")).toBe(true);
});

test("MRL closed-loop proof rejects equal row counts with different semantic case keys", () => {
  const mismatched = `module mismatched.
    @input rel responsibility_fact(case_id: string).
    @input rel decision_fact(case_id: string).
    rel responsibility(role: string, actor: string, case_id: string, dispatch: string).
    rel candidate(action: string, case_id: string, seconds: int).
    responsibility("operator", "op-1", N, "script") :- responsibility_fact(N).
    candidate("verify", N, 30) :- decision_fact(N).`;
  const result = proveClosedLoop(buildRuleProgram([{ name: "mismatched", source: mismatched }]), {
    responsibility_fact: [["job-1"]],
    decision_fact: [["job-2"]],
  }, {
    responsibilityCoverageKeyColumns: [2],
    decisionCoverageKeyColumns: [1],
    requireCoverageKeys: true,
  });
  expect(result.ok).toBe(false);
  expect(result.obligations.some(item => item.code === "MRL-PROOF-COVERAGE-KEY-MISMATCH")).toBe(true);
});

test("MRL closed-loop proof rejects a partial semantic case-key configuration", () => {
  const result = proveClosedLoop(buildRuleProgram([{ name: "policy", source }]), { state: [["job-1", "open"]] }, {
    responsibilityCoverageKeyColumns: [2],
    requireCoverageKeys: true,
  });
  expect(result.ok).toBe(false);
  expect(result.obligations.some(item => item.code === "MRL-PROOF-COVERAGE-KEY-INVALID")).toBe(true);
});

test("MRL closed-loop proof rejects duplicate explicit case keys", () => {
  const duplicate = `module duplicate_cases.
    @input rel state(name: string).
    rel responsibility(role: string, actor: string, case_id: string, dispatch: string).
    rel candidate(action: string, case_id: string, seconds: int).
    responsibility("operator", "op-1", N, "script") :- state(N).
    responsibility("operator", "op-2", N, "script") :- state(N).
    candidate("verify", N, 30) :- state(N).`;
  const result = proveClosedLoop(buildRuleProgram([{ name: "duplicate_cases", source: duplicate }]), { state: [["job-1"]] }, {
    responsibilityCoverageKeyColumns: [2],
    decisionCoverageKeyColumns: [1],
    requireCoverageKeys: true,
  });
  expect(result.ok).toBe(false);
  expect(result.obligations.some(item => item.code === "MRL-PROOF-COVERAGE-KEY-DUPLICATE")).toBe(true);
});

test("MRL closed-loop proof closes a scoped lifecycle graph to declared terminals", () => {
  const lifecycle = `module lifecycle.
    @input rel state(flow: string, current: string).
    rel edge(flow: string, current: string, next: string, seconds: int).
    rel responsibility(role: string, actor: string, case_id: string, dispatch: string).
    rel candidate(action: string, case_id: string, seconds: int).
    responsibility("operator", "op", F, "script") :- state(F, "created").
    candidate("start", F, 10) :- state(F, "created").
    edge(F, "created", "starting", 10) :- state(F, "created").
    edge(F, "starting", "ready", 10) :- state(F, "starting").
    edge(F, "ready", "ready", 0) :- state(F, "ready").`;
  const result = proveClosedLoop(buildRuleProgram([{ name: "lifecycle", source: lifecycle }]), {
    state: [["default", "created"], ["default", "starting"], ["default", "ready"]],
  }, {
    transitionRelation: "edge",
    transitionSourceColumn: 1,
    transitionTargetColumn: 2,
    transitionDeadlineColumn: 3,
    transitionScopeColumns: [0],
    transitionTerminalTargets: ["ready"],
  });
  expect(result.ok).toBe(true);
  expect(result.obligations.some(item => item.code === "MRL-PROOF-TRANSITION-CLOSURE")).toBe(true);
});

test("MRL closed-loop proof rejects lifecycle dead ends and cycles", () => {
  const lifecycle = `module lifecycle_bad.
    @input rel state(flow: string, current: string).
    rel edge(flow: string, current: string, next: string, seconds: int).
    rel responsibility(role: string, actor: string, case_id: string, dispatch: string).
    rel candidate(action: string, case_id: string, seconds: int).
    responsibility("operator", "op", F, "script") :- state(F, "created").
    candidate("start", F, 10) :- state(F, "created").
    edge(F, "created", "missing", 10) :- state(F, "created").
    edge(F, "loop", "loop", 10) :- state(F, "loop").`;
  const result = proveClosedLoop(buildRuleProgram([{ name: "lifecycle_bad", source: lifecycle }]), {
    state: [["default", "created"], ["default", "loop"]],
  }, {
    transitionRelation: "edge",
    transitionSourceColumn: 1,
    transitionTargetColumn: 2,
    transitionDeadlineColumn: 3,
    transitionScopeColumns: [0],
    transitionTerminalTargets: ["ready"],
  });
  expect(result.ok).toBe(false);
  expect(result.obligations.some(item => item.code === "MRL-PROOF-TRANSITION-DEADEND")).toBe(true);
  const cycle = `module lifecycle_cycle.
    @input rel state(flow: string, current: string).
    rel edge(flow: string, current: string, next: string, seconds: int).
    rel responsibility(role: string, actor: string, case_id: string, dispatch: string).
    rel candidate(action: string, case_id: string, seconds: int).
    responsibility("operator", "op", F, "script") :- state(F, "loop").
    candidate("loop", F, 10) :- state(F, "loop").
    edge(F, "loop", "loop", 10) :- state(F, "loop").`;
  const cycleResult = proveClosedLoop(buildRuleProgram([{ name: "lifecycle_cycle", source: cycle }]), {
    state: [["default", "loop"]],
  }, {
    transitionRelation: "edge",
    transitionSourceColumn: 1,
    transitionTargetColumn: 2,
    transitionDeadlineColumn: 3,
    transitionScopeColumns: [0],
    transitionTerminalTargets: ["ready"],
  });
  expect(cycleResult.obligations.some(item => item.code === "MRL-PROOF-TRANSITION-CYCLE")).toBe(true);
});

test("MRL closed-loop proof rejects caller-controlled transition facts", () => {
  const source = `module mutable_lifecycle.
    @input rel state(flow: string, current: string).
    @input rel edge(flow: string, current: string, next: string, seconds: int).
    rel responsibility(role: string, actor: string, case_id: string, dispatch: string).
    rel candidate(action: string, case_id: string, seconds: int).
    responsibility("operator", "op", F, "script") :- state(F, "created").
    candidate("start", F, 10) :- state(F, "created").`;
  const result = proveClosedLoop(buildRuleProgram([{ name: "mutable_lifecycle", source }]), {
    state: [["default", "created"]],
    edge: [["default", "created", "ready", 0]],
  }, {
    transitionRelation: "edge",
    transitionSourceColumn: 1,
    transitionTargetColumn: 2,
    transitionDeadlineColumn: 3,
    transitionScopeColumns: [0],
    transitionTerminalTargets: ["ready"],
  });
  expect(result.ok).toBe(false);
  expect(result.obligations.some(item => item.code === "MRL-PROOF-TRANSITION-MUTABLE")).toBe(true);
});
