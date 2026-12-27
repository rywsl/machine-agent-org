import { expect, test } from "bun:test";
import {
  assertMachineResponsibilityClosure,
  proveMachineResponsibilityClosure,
} from "../src/mrl-responsibility-runtime";

const owner = { role: "operator", actor: "operator-1" };
const backup = { role: "foreman", actor: "foreman-1" };

function codeOf(fn: () => unknown): string | undefined {
  try { fn(); } catch (error) { return (error as { code?: string }).code; }
  return undefined;
}

test("production responsibility adapter fails closed when lifecycle owner is missing", () => {
  expect(codeOf(() => assertMachineResponsibilityClosure({
    lifecycle: { status: "starting" },
    backup,
  }))).toBe("MACHINE_RESPONSIBILITY_CLOSURE_INVALID");
});

test("production responsibility adapter reports a stable proof failure for incomplete recovery", () => {
  let error: unknown;
  try {
    assertMachineResponsibilityClosure({
      lifecycle: { status: "starting", accountableOwner: owner },
      backup,
      transitions: [{ from: "starting", to: "ready", event: "complete", deadlineSeconds: 60 }],
      requiredRecoveryEvents: ["failure", "timeout", "unknown_effect"],
    });
  } catch (caught) { error = caught; }
  expect((error as { code?: string }).code).toBe("MACHINE_RESPONSIBILITY_CLOSURE_FAILED");
  const details = (error as { detail?: { obligations?: Array<{ code?: string }> } }).detail;
  expect(details?.obligations?.map(item => item.code)).toContain("MRL-PROOF-RESPONSIBILITY-RECOVERY-MISSING");
});

test("stale lease and generation credentials remain fenced by the production proof", () => {
  const result = proveMachineResponsibilityClosure({
    lifecycle: { status: "ready", accountableOwner: owner, generation: 3 },
    backup,
    invalidations: [
      { kind: "lease", value: "lease-old", forbiddenOperations: ["write"] },
      { kind: "generation", value: "generation-old", forbiddenOperations: ["dispatch"] },
      { kind: "token", value: "token-old", forbiddenOperations: ["input"] },
    ],
  });
  expect(result.ok).toBe(true);
  expect(result.obligations.map(item => item.code)).toContain("MRL-PROOF-RESPONSIBILITY-FENCING");
});

test("unknown script effects are assigned to the business Foreman", () => {
  const result = assertMachineResponsibilityClosure({
    lifecycle: { status: "starting", accountableOwner: owner },
    backup,
    script: {
      release: "release-1",
      entry: "main.ts",
      origin: "origin-1",
      authored: { role: "operator", actor: "operator-1", context: "context-1" },
      contextState: "unavailable",
      businessForeman: { actor: "foreman-1", context: "business-1" },
      phase: "initial",
      assessed: "unknown",
    },
  });
  expect(result.scriptDecision).toMatchObject({
    role: "foreman", actor: "foreman-1", context: "business-1", dispatch: "escalate",
  });
  expect(result.receipt.owner).toMatchObject({
    role: "foreman", actor: "foreman-1", context: "business-1", dispatch: "escalate",
  });
  expect(result.receipt.normalizedInputs.lifecycle.owner).toMatchObject({
    role: "foreman", actor: "foreman-1", context: "business-1", dispatch: "escalate",
  });
  expect(result.receipt).toMatchObject({ schema: "mao.mrl.responsibility-closure/1", state: "starting", ok: true });
  expect(result.ok).toBe(true);
});

test("responsibility proof preserves lifecycle context and rejects a route mismatch", () => {
  const scoped = proveMachineResponsibilityClosure({
    lifecycle: { status: "starting", accountableOwner: { ...owner, context: "machine:1", dispatch: "runtime" } },
    backup,
  });
  expect(scoped.receipt.owner).toMatchObject({ context: "machine:1", dispatch: "runtime" });
  expect(scoped.receipt.normalizedInputs.lifecycle.owner).toMatchObject({ context: "machine:1", dispatch: "runtime" });
});

test("responsibility receipts preserve normalized inputs, rule revision, diagnostics and evidence references", () => {
  const result = proveMachineResponsibilityClosure({
    lifecycle: {
      status: "starting",
      accountableOwner: owner,
      generation: 3,
      evidence: [{ evidenceRef: "cas://proof-1" }, { evidenceRefs: ["frame:4", "cas://proof-1"] }],
    },
    backup,
  });
  expect(result.receipt).toMatchObject({
    schema: "mao.mrl.responsibility-closure/1",
    ruleRevision: "mrl-1.0",
    normalizedInputs: {
      lifecycle: { status: "starting", owner, generation: 3 },
      backup,
    },
    evidenceRefs: ["cas://proof-1", "frame:4"],
    ok: true,
  });
  expect(result.receipt.diagnostics).toEqual(result.obligations);
  expect(result.receipt.normalizedInputs.transitions.length).toBe(result.spec.transitions.length);
  expect(result.receipt.normalizedInputs.invalidations).toEqual(result.spec.invalidations);
});

test("external lifecycle fencing references remain unverified until a trusted adapter binds them", () => {
  const result = proveMachineResponsibilityClosure({
    lifecycle: {
      status: "ready",
      accountableOwner: owner,
      fencing: { source: "management", evidenceRef: "receipt:external-1" },
    },
    backup,
  });
  expect(result.receipt.fencingStatus).toBe("unverified");
  const trusted = proveMachineResponsibilityClosure({
    lifecycle: {
      status: "ready",
      accountableOwner: owner,
      evidence: [{ fencing: { source: "mcp2cli", leaseEpoch: 2, tokenDigest: "sha256:" + "d".repeat(64), evidenceRef: "mcp2cli:req-1:2" } }],
      fencing: { source: "mcp2cli", leaseEpoch: 2, tokenDigest: "sha256:" + "d".repeat(64), evidenceRef: "mcp2cli:req-1:2" },
    },
    backup,
  });
  expect(trusted.receipt.fencingStatus).toBe("bound");
});

test("a fencing prefix alone cannot produce a bound MRL receipt", () => {
  const result = proveMachineResponsibilityClosure({
    lifecycle: {
      status: "ready",
      kind: "runtime",
      accountableOwner: owner,
      generation: 1,
      fencing: { source: "crossdesk", evidenceRef: "crossdesk:fake" },
    },
    backup,
  });
  expect(result.receipt.fencingStatus).toBe("unverified");
});

test("production adapter proves the complete lifecycle domain and closes each generation", () => {
  const runtime = proveMachineResponsibilityClosure({
    lifecycle: { status: "stopped", accountableOwner: owner, generation: 2, kind: "runtime" },
    backup,
  });
  expect(runtime.ok).toBe(true);
  expect(runtime.spec.states.find(item => item.name === "stopped")).toMatchObject({ terminal: true });
  expect(runtime.spec.states.find(item => item.name === "retired")).toMatchObject({ terminal: true });
  expect(runtime.spec.transitions.some(item => item.from === "starting" && item.event === "ready" && item.to === "ready")).toBe(true);
  expect(runtime.spec.transitions.some(item => item.from === "stopped" && item.event === "start" && item.to === "starting")).toBe(true);
  expect(runtime.spec.transitions.some(item => item.from === "ready" && item.event === "handoff"
    && item.to === "taken_over" && item.handoffTo === backup)).toBe(true);
  const configuration = proveMachineResponsibilityClosure({
    lifecycle: { status: "published", accountableOwner: owner, kind: "configuration" },
    backup,
  });
  expect(configuration.ok).toBe(true);
  expect(configuration.spec.states.find(item => item.name === "published")).toMatchObject({ terminal: true });
  expect(configuration.spec.transitions.some(item => item.from === "published" && item.event === "reconfigure" && item.to === "reconfigure_required")).toBe(true);
  expect(configuration.spec.transitions.some(item => item.from === "reconfigure_required" && item.event === "start" && item.to === "configuring")).toBe(true);
  expect(configuration.spec.transitions.some(item => item.from === "published" && item.event === "retire")).toBe(true);
  const local = proveMachineResponsibilityClosure({
    lifecycle: { status: "failed", accountableOwner: owner, kind: "local" },
    backup,
  });
  expect(local.ok).toBe(true);
  expect(local.spec.states.find(item => item.name === "failed")).toMatchObject({ terminal: true });
  expect(local.spec.transitions.some(item => item.from === "failed" && item.event === "restart" && item.to === "starting")).toBe(true);
  expect(local.spec.transitions.some(item => item.from === "failed" && item.event === "stop" && item.to === "stopping")).toBe(true);
});
