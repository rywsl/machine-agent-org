import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { buildRuleProgram, proveClosedLoop, proveResponsibilityClosure } from "./index";

const designRoot = "output/design/mao-machine-v2";

function designProgram() {
  return buildRuleProgram([
    { name: "mao-machine-v2/lifecycle.mrl", source: readFileSync(`${designRoot}/lifecycle.mrl`, "utf8") },
    { name: "mao-machine-v2/responsibility.mrl", source: readFileSync(`${designRoot}/responsibility.mrl`, "utf8") },
  ]);
}

function prove(facts: Record<string, unknown[][]>) {
  const result = proveClosedLoop(designProgram(), facts as Record<string, any[][]>, {
    responsibilityKeyColumns: [2],
    decisionKeyColumns: [1],
    transitionRelation: "edge",
    transitionSourceColumn: 1,
    transitionTargetColumn: 4,
    transitionDeadlineColumn: 5,
    transitionScopeColumns: [0],
    // waiting_agent is an explicit host handoff boundary. The host owns the
    // repair lifecycle after this state and must provide a fresh policy frame.
    transitionTerminalTargets: ["ready", "waiting_agent"],
  });
  expect(result.ok).toBe(true);
  expect(result.obligations.every(item => item.status === "proved")).toBe(true);
  expect(result.rows.responsibility).toHaveLength(1);
  expect(result.rows.candidate).toHaveLength(1);
  return result;
}

test("mao-machine-v2 default lifecycle and authored script form one closed loop", () => {
  const result = prove({
    binding: [["default", "operator"]],
    step: [["created", "start"]],
    owner: [["supervisor"]],
    effect: [["none"]],
    frame: [["release-1", "main.ts", "origin-1"]],
    authored: [["origin-1", "release-1", "main.ts", "operator", "operator-1", "context-1"]],
    phase: [["initial"]],
    context_state: [["resume"]],
    proposed: [["default", "read", "orders.inspect", "bound_order", 1]],
    assessed: [["retry_script"]],
  });
  expect(result.rows.candidate).toEqual([["start_or_attach", "starting", 60]]);
  expect(result.rows.responsibility).toEqual([["operator", "operator-1", "context-1", "script"]]);
});

test("mao-machine-v2 custom drift exits to the authored context with a finite repair decision", () => {
  const result = prove({
    binding: [["custom", "operator"]],
    step: [["checking_tools", "schema_changed"]],
    owner: [["supervisor"]],
    effect: [["none"]],
    frame: [["release-2", "export.ts", "origin-2"]],
    authored: [["origin-2", "release-2", "export.ts", "operator", "operator-2", "context-2"]],
    phase: [["initial"]],
    context_state: [["resume"]],
    proposed: [["custom", "export", "orders.export", "bound_order", 60]],
    assessed: [["repair"]],
  });
  expect(result.rows.candidate).toEqual([["reconfigure", "waiting_agent", 60]]);
  expect(result.rows.responsibility).toEqual([["operator", "operator-2", "context-2", "resume"]]);
});

test("mao-machine-v2 unknown context states cannot lose ownership", () => {
  const result = prove({
    binding: [["custom", "operator"]],
    step: [["checking_tools", "schema_changed"]],
    owner: [["supervisor"]],
    effect: [["none"]],
    frame: [["release-3", "export.ts", "origin-3"]],
    authored: [["origin-3", "release-3", "export.ts", "operator", "operator-3", "context-3"]],
    business_foreman: [["foreman-1", "context-3"]],
    phase: [["initial"]],
    context_state: [["blocked_by_new_state"]],
    proposed: [["custom", "export", "orders.export", "bound_order", 60]],
    assessed: [["repair"]],
  });
  expect(result.rows.responsibility).toEqual([["foreman", "foreman-1", "context-3", "escalate"]]);
});

test("mao-machine-v2 responsibility proof closes handoff, recovery and fencing", () => {
  const result = prove({
    binding: [["custom", "operator"]],
    step: [["checking_tools", "schema_changed"]],
    owner: [["supervisor"]],
    effect: [["none"]],
    frame: [["release-4", "export.ts", "origin-4"]],
    authored: [["origin-4", "release-4", "export.ts", "operator", "operator-4", "context-4"]],
    phase: [["initial"]],
    context_state: [["resume"]],
    proposed: [["custom", "export", "orders.export", "bound_order", 60]],
    assessed: [["repair"]],
  });
  expect(result.ok).toBe(true);
  const closure = proveResponsibilityClosure({
    states: [
      { name: "created", owner: { role: "supervisor", actor: "foreman-1" }, backup: { role: "foreman", actor: "foreman-1" } },
      { name: "checking_tools", owner: { role: "operator", actor: "operator-4" }, backup: { role: "foreman", actor: "foreman-1" } },
      { name: "waiting_agent", owner: { role: "operator", actor: "operator-4" }, backup: { role: "foreman", actor: "foreman-1" } },
      { name: "ready", terminal: true },
      { name: "failed", terminal: true },
    ],
    transitions: [
      { from: "created", to: "checking_tools", event: "start", owner: { role: "supervisor", actor: "foreman-1" }, handoffTo: { role: "operator", actor: "operator-4" }, deadlineSeconds: 60 },
      { from: "created", to: "failed", event: "failure", owner: { role: "supervisor", actor: "foreman-1" }, handoffTo: { role: "foreman", actor: "foreman-1" }, deadlineSeconds: 0 },
      { from: "created", to: "failed", event: "timeout", owner: { role: "supervisor", actor: "foreman-1" }, handoffTo: { role: "foreman", actor: "foreman-1" }, deadlineSeconds: 0 },
      { from: "created", to: "failed", event: "unknown_effect", owner: { role: "supervisor", actor: "foreman-1" }, handoffTo: { role: "foreman", actor: "foreman-1" }, deadlineSeconds: 0 },
      { from: "checking_tools", to: "ready", event: "passed", owner: { role: "operator", actor: "operator-4" }, deadlineSeconds: 0 },
      { from: "checking_tools", to: "waiting_agent", event: "failure", owner: { role: "operator", actor: "operator-4" }, handoffTo: { role: "operator", actor: "operator-4" }, deadlineSeconds: 60 },
      { from: "checking_tools", to: "waiting_agent", event: "timeout", owner: { role: "operator", actor: "operator-4" }, handoffTo: { role: "operator", actor: "operator-4" }, deadlineSeconds: 60 },
      { from: "checking_tools", to: "waiting_agent", event: "unknown_effect", owner: { role: "operator", actor: "operator-4" }, handoffTo: { role: "operator", actor: "operator-4" }, deadlineSeconds: 60 },
      { from: "waiting_agent", to: "ready", event: "repair_complete", owner: { role: "operator", actor: "operator-4" }, deadlineSeconds: 0 },
      { from: "waiting_agent", to: "failed", event: "repair_failed", owner: { role: "operator", actor: "operator-4" }, deadlineSeconds: 0 },
      { from: "waiting_agent", to: "failed", event: "failure", owner: { role: "operator", actor: "operator-4" }, deadlineSeconds: 0 },
      { from: "waiting_agent", to: "failed", event: "timeout", owner: { role: "operator", actor: "operator-4" }, deadlineSeconds: 0 },
      { from: "waiting_agent", to: "failed", event: "unknown_effect", owner: { role: "operator", actor: "operator-4" }, deadlineSeconds: 0 },
    ],
    requiredRecoveryEvents: ["failure", "timeout", "unknown_effect"],
    invalidations: [
      { kind: "lease", value: "lease-old", forbiddenOperations: ["write"] },
      { kind: "generation", value: "generation-old", forbiddenOperations: ["dispatch"] },
      { kind: "token", value: "token-old", forbiddenOperations: ["input"] },
    ],
  });
  expect(closure.ok).toBe(true);
  expect(closure.obligations.map(item => item.code)).toContain("MRL-PROOF-RESPONSIBILITY-CLOSED");
  expect(closure.obligations.map(item => item.code)).toContain("MRL-PROOF-RESPONSIBILITY-FENCING");
});
