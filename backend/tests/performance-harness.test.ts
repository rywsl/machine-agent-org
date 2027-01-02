import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { SqliteStore } from "../src/db";
import type { HarnessSessionRequest } from "../src/harness";
import { request } from "../src/legacy/factoryctl";
import { professorPerfEngineeringToolIds, professorPerfToolIds } from "../src/professor-catalog";
import { openProfessorDelegationMailbox } from "../src/professor-delegation-mailbox";
import { professorHarnessExecutor } from "../src/professor-harness";
import { professorMailboxHelper, professorMailboxPermission } from "../src/professor-mailbox-permission";
import { ProfessorRuntime } from "../src/professor-runtime";
import { replayCodexInbox } from "./professor-mailbox-codex.fixture";
import { professorSupportToolIds } from "../src/professor-support-tools";
import { professorSupportCommand } from "../src/professor-support-tools";
import { saveLearningRecord } from "../src/learning-store";

const projectId = "perf-session";
const assignment = { projectId, professorId: "professor.perf", task: "performance-trial", taskId: "perf-session-task",
  permissionDigest: "perf-test", effort: "high", executionSource: "foreman" as const };

test("Perf Harness creates a study and measures a host implementation through the scoped command mailbox", { timeout: 60_000 }, async () => {
  const store = new SqliteStore(":memory:", ":memory:");
  const repo = store.professorDevelopment;
  const runtime = new ProfessorRuntime(store.db);
  try {
    await repo.saveEnvironment({ id: "prod", status: "ready", revision: 7,
      payload: { projectId, kind: "production", enabled: true, config: { private: "hidden-runtime-value" } } });
    const run = await runtime.start(assignment);
    const sessions: { root: string; prompt: string }[] = [];
    const executor = professorHarnessExecutor({
      profile: { runtime: "codex", interfaceType: "official-cli", model: "fixture" },
      spawn(argv, options) {
        const prompt = argv.at(-1)!;
        sessions.push({ prompt, root: options.operatorMailbox! });
        const child = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "professor-delegation-mailbox.fixture.ts")], {
          env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...options.env }, windowsHide: true,
          stdin: new TextEncoder().encode(prompt), stdout: "pipe", stderr: "inherit",
        });
        return { stdout: child.stdout, exited: child.exited, kill: () => child.kill() };
      },
    });
    const completed = await runtime.execute(run.id!, executor);
    expect(completed.error).toBeUndefined();
    expect(completed.status).toBe("completed");
    expect(sessions).toHaveLength(1);
    const { prompt, root } = sessions[0]!;
    expect(existsSync(root)).toBe(false);
    for (const op of [...professorPerfToolIds, ...professorPerfEngineeringToolIds, "delegation.lineage"]) {
      expect(prompt).toContain(op + "(");
    }
    for (const text of ["perf.activate(", "perf.rollback(", "perf.revoke(", "prlease-", "hidden-runtime-value"]) {
      expect(prompt).not.toContain(text);
    }
    const result = completed.output as Record<string, any>;
    expect(result.operations).toEqual(["perf.study", "perf.study", "perf.benchmark", "perf.profile", "perf.overview", "production.read"]);
    expect(result.repeatedId).toBe(result.studyId);
    expect(result.found).toBe(true);
    expect(result.status).toBe("completed");
    expect(result.sampleCount).toBe(5);
    expect(result.phases.length).toBeGreaterThan(0);
    expect(result.elapsedMs).toBeGreaterThan(0);
    expect(result.production).toEqual({ projectId, environments: [{ id: "prod", status: "ready", revision: 7, enabled: true }] });
    const stored = await repo.get("performance_records", result.measurementId);
    expect(stored?.payload.projectId).toBe(projectId);
    expect(stored?.payload.metrics).toMatchObject({ elapsedMs: result.elapsedMs });
    expect(stored?.payload.digest).toBeTruthy();
    expect(result.runId).not.toBe(run.id);
  } finally { store.db.close(); }
});

test("Perf mailbox rechecks lease and binding and rejects forged actors, measurements and releases", { timeout: 30_000 }, async () => {
  const store = new SqliteStore(":memory:", ":memory:");
  const repo = store.professorDevelopment;
  const runtime = new ProfessorRuntime(store.db);
  try {
    const run = await runtime.start(assignment);
    const completed = await runtime.execute(run.id!, async context => {
      const mailbox = await openProfessorDelegationMailbox(context);
      const invoke = (op: string, args: Record<string, unknown> = {}) => request(op, args, {
        ctl: mailbox.root!, timeoutMs: 5_000, pollIntervalMs: 10,
      });
      try {
        expect((await invoke("perf.overview")).ok).toBe(true);
        for (const args of [{ projectId: "elsewhere" }, { principalId: "admin" }, { runId: run.id }, { generation: 1 }, { humanApproved: true }]) {
          expect((await invoke("perf.overview", args)).ok).toBe(false);
        }
        expect((await invoke("perf.benchmark", { requestId: "spoof", implementationId: "mao.histogram.typed", metrics: { elapsedMs: 1 } })).ok).toBe(false);
        expect((await invoke("perf.study", { title: "vault://do-not-store", requestId: "secret" })).ok).toBe(false);
        expect((await invoke("perf.activate")).ok).toBe(false);
        expect((await invoke("perf.rollback")).ok).toBe(false);
        const binding = (await repo.list("professor_tool_bindings", "professor_id=? AND tool_id=?", [assignment.professorId, "perf.study"]))[0]!;
        await repo.saveProfessorToolBinding({ ...binding, status: "disabled", revision: 2, payload: { ...binding.payload, enabled: false, revision: 2 } });
        expect((await invoke("perf.study", { title: "Not authorized", requestId: "blocked" })).ok).toBe(false);
        const claim = (await repo.get("professor_run_claims", context.runId + ":" + context.generation))!;
        try {
          await repo.saveProfessorRunClaim({ ...claim, payload: { ...claim.payload, leaseToken: "rotated" } });
          expect((await invoke("perf.overview")).ok).toBe(false);
        } finally { await repo.saveProfessorRunClaim(claim); }
        expect(await repo.list("performance_records", "kind=?", ["study"])).toHaveLength(0);
        return { output: { fenced: true } };
      } finally { await mailbox.close(); }
    });
    expect(completed.error).toBeUndefined();
    expect(completed.output).toEqual({ fenced: true });
  } finally { store.db.close(); }
});

test("Perf command discovery intersects the frozen run bindings with kind and current tool status", async () => {
  const store = new SqliteStore(":memory:", ":memory:");
  const repo = store.professorDevelopment;
  const runtime = new ProfessorRuntime(store.db);
  try {
    const tool = (await repo.list("professor_tool_bindings", "professor_id=? AND tool_id=?", [assignment.professorId, "perf.benchmark"]))[0]!;
    await repo.saveProfessorToolBinding({ ...tool, status: "disabled", revision: 2, payload: { ...tool.payload, enabled: false, revision: 2 } });
    const run = await runtime.start(assignment);
    await repo.saveProfessorToolBinding({ ...tool, status: "active", revision: 3, payload: { ...tool.payload, enabled: true, revision: 3 } });
    const research = await runtime.start({ ...assignment, professorId: "professor.research", taskId: "research-session" });
    for (const entry of [run, research]) {
      const completed = await runtime.execute(entry.id!, async context => {
        const mailbox = await openProfessorDelegationMailbox(context);
        try {
          expect(mailbox.operations).toContain("delegation.get");
          expect(mailbox.operations).not.toContain("perf.benchmark");
          expect(mailbox.operations?.includes("perf.study")).toBe(entry.professorId === assignment.professorId);
          expect(mailbox.operations?.includes("git.push")).toBe(entry.professorId === assignment.professorId);
          return { output: "verified" };
        } finally { await mailbox.close(); }
      });
      expect(completed.error).toBeUndefined();
      expect(completed.output).toBe("verified");
    }
  } finally { store.db.close(); }
});

test("ACP grants a literal bound Perf operation once without exposing other commands", () => {
  const root = "/private";
  const permit = professorMailboxPermission({ professorMailbox: true, operatorMailbox: root, containerImage: "fixture",
    professorMailboxOperations: ["perf.benchmark", "ssh.machine.call"] } as unknown as HarnessSessionRequest);
  const check = (toolCallId: string, op: string) => permit({ sessionId: "s", options: [{ kind: "allow_once", optionId: "one" }],
    toolCall: { kind: "execute", toolCallId, rawInput: { command: `bun "${professorMailboxHelper(root, true)}" ${op} '{}'` } } }, "s");
  expect(check("one", "perf.benchmark")).toBe("one");
  expect(check("one", "perf.benchmark")).toBeUndefined();
  expect(check("two", "ssh.machine.call")).toBe("one");
  expect(check("denied", "perf.activate")).toBeUndefined();
  expect(check("other", "git.push")).toBeUndefined();
  expect(check("bad", "perf.benchmark && whoami")).toBeUndefined();
});

test("Professor Harness discovers and calls learning, knowledge, scheduling and adversarial query tools", { timeout: 45_000 }, async () => {
  const store = new SqliteStore(":memory:", ":memory:");
  const repo = store.professorDevelopment;
  const runtime = new ProfessorRuntime(store.db);
  try {
    const now = new Date().toISOString();
    await repo.saveProfessorPromptRevision({ id: "support-prompt", revision: 1, payload: { body: "support" }, createdAt: now, updatedAt: now });
    for (const toolId of professorSupportToolIds) {
      await repo.saveProfessorToolBinding({ id: "professor.research:" + toolId, status: "active", revision: 1,
        payload: { professorId: "professor.research", toolId, enabled: true, permission: toolId.startsWith("learning.") && toolId !== "learning.list" || toolId === "creative_advisory" ? "execute" : "read", revision: 1, updatedBy: "test", updatedAt: now },
        createdAt: now, updatedAt: now });
    }
    await saveLearningRecord(repo, {
      id: "learning:reflect", projectId, kind: "reflect", subjectType: "run", subjectId: "support", requestId: "support",
      status: "active", revision: 1, generation: 0, content: { note: "trace evidence" }, tags: ["trace"],
      createdAt: now, updatedAt: now,
    });
    await saveLearningRecord(repo, {
      id: "learning:knowledge", projectId, kind: "knowledge", subjectType: "run", subjectId: "support", requestId: "support-knowledge",
      status: "active", revision: 1, generation: 0, content: { note: "trace knowledge" }, tags: ["trace"],
      createdAt: now, updatedAt: now,
    });
    const run = await runtime.start({ professorId: "professor.research", projectId, task: "support-tools", taskId: "support-tools",
      permissionDigest: "support", effort: "high", executionSource: "foreman" });
    const executor = professorHarnessExecutor({
      profile: { runtime: "codex", interfaceType: "official-cli", model: "fixture" },
      spawn(argv, options) {
        const prompt = argv.at(-1)!;
        const child = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "professor-delegation-mailbox.fixture.ts")], {
          env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...options.env }, windowsHide: true,
          stdin: new TextEncoder().encode(prompt), stdout: "pipe", stderr: "inherit",
        });
        return { stdout: child.stdout, exited: child.exited, kill: () => child.kill() };
      },
    });
    const completed = await runtime.execute(run.id!, executor);
    expect(completed.error).toBeUndefined();
    expect(completed.output).toMatchObject({ reflect: 1, ruminate: 1, meditate: 1, learning: 2, knowledge: 1, schedules: 0, adversarial: 0,
      creative: { advisoryOnly: true, creativePerspective: true, executionAllowed: false, verificationRequired: true, epistemicStatus: "unverified_hypothesis" } });
    expect((completed.output as any).operations).toEqual(["learning.reflect", "learning.ruminate", "learning.meditate", "learning.list", "knowledge.query", "skill.schedule.get", "adversarial.query", "creative_advisory"]);
    const advisory = (await repo.list("creative_advisories", "project_id=?", [projectId]))[0];
    expect(advisory?.payload.originalBody).toContain("Creative advisory request");
    expect(advisory?.payload.result).toMatchObject({ advisoryOnly: true, executionAllowed: false, epistemicStatus: "unverified_hypothesis" });
    expect((await repo.list("professor_audit_events", "action=?", ["creative.advisory"]))).toHaveLength(1);
    const creativeDelegation = (await repo.list("delegations", "project_id=? AND recipient_id=?", [projectId, "professor.creative_vision"]))[0];
    expect(creativeDelegation).toBeTruthy();
    expect((await repo.list("delegation_replies", "project_id=? AND delegation_id=?", [projectId, creativeDelegation!.id]))).toHaveLength(1);
  } finally { store.db.close(); }
});

test("Creative advisory runs through a real subprocess mailbox without execution tools", { timeout: 45_000 }, async () => {
  const store = new SqliteStore(":memory:", ":memory:");
  const repo = store.professorDevelopment;
  const runtime = new ProfessorRuntime(store.db);
  try {
    const now = new Date().toISOString();
    const bindings = await repo.list("professor_tool_bindings", "professor_id=?", ["professor.research"]);
    for (const binding of bindings) {
      await repo.saveProfessorToolBinding({ ...binding, status: binding.payload.toolId === "creative_advisory" ? "active" : "disabled", revision: Number(binding.revision ?? 1) + 1,
        payload: { ...binding.payload, enabled: binding.payload.toolId === "creative_advisory", revision: Number(binding.payload.revision ?? 1) + 1 }, updatedAt: now });
    }
    const creative = (await repo.list("professor_tool_bindings", "professor_id=? AND tool_id=?", ["professor.research", "creative_advisory"]))[0];
    if (!creative) await repo.saveProfessorToolBinding({ id: "professor.research:creative_advisory", status: "active", revision: 1,
      payload: { professorId: "professor.research", toolId: "creative_advisory", enabled: true, permission: "execute", revision: 1, updatedBy: "test", updatedAt: now }, createdAt: now, updatedAt: now });
    const run = await runtime.start({ professorId: "professor.research", projectId, task: "creative-advisory", taskId: "creative-advisory", permissionDigest: "creative", effort: "high", executionSource: "foreman" });
    let prompt = "";
    const executor = professorHarnessExecutor({
      profile: { runtime: "codex", interfaceType: "official-cli", model: "fixture" },
      spawn(argv, options) {
        prompt = argv.at(-1)!;
        const child = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "professor-delegation-mailbox.fixture.ts")], {
          env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...options.env }, windowsHide: true,
          stdin: new TextEncoder().encode(prompt), stdout: "pipe", stderr: "inherit",
        });
        return { stdout: child.stdout, exited: child.exited, kill: () => child.kill() };
      },
    });
    const completed = await runtime.execute(run.id!, executor);
    expect(completed.error).toBeUndefined();
    expect(prompt).toContain("creative_advisory(");
    expect(prompt).not.toContain("code.edit(");
    expect(prompt).not.toContain("git.push(");
    expect(prompt).not.toContain("production.read(");
    expect(completed.output).toMatchObject({ creative: { advisoryOnly: true, executionAllowed: false, verificationRequired: true, epistemicStatus: "unverified_hypothesis" }, rejected: true });
    expect((await repo.list("creative_advisories", "project_id=?", [projectId]))).toHaveLength(1);
  } finally { store.db.close(); }
});

test("Foreman can directly request the advisory-only creative perspective", async () => {
  const store = new SqliteStore(":memory:");
  try {
    const result = await professorSupportCommand(store.professorDevelopment,
      { role: "foreman", principalId: "foreman", principalKind: "agent", projectId },
      "creative_advisory", { projectId, requestId: "foreman-creative-1", question: "What should be explored before implementation?" });
    expect(result).toMatchObject({ advisoryOnly: true, creativePerspective: true, executionAllowed: false,
      verificationRequired: true, epistemicStatus: "unverified_hypothesis", replay: false });
    expect(result.originalBody).toContain("Creative advisory request");
    const replay = await professorSupportCommand(store.professorDevelopment,
      { role: "foreman", principalId: "foreman", principalKind: "agent", projectId },
      "creative_advisory", { projectId, requestId: "foreman-creative-1", question: "What should be explored before implementation?" });
    expect(replay.replay).toBe(true);
    let conflict = false;
    try {
      await professorSupportCommand(store.professorDevelopment,
        { role: "foreman", principalId: "foreman", principalKind: "agent", projectId },
        "creative_advisory", { projectId, requestId: "foreman-creative-1", question: "Changed question" });
    } catch (error) { conflict = error instanceof Error && error.message === "CREATIVE_ADVISORY_REQUEST_CONFLICT"; }
    expect(conflict).toBe(true);
    expect((await store.professorDevelopment.list("professor_audit_events", "action=?", ["creative.advisory"]))).toHaveLength(1);
  } finally { store.db.close(); }
});

if (process.env.MAO_TEST_CODEX_MAILBOX === "1") test("Installed Codex invokes Perf study, host benchmark and profile in one session", { timeout: 90_000 }, async () => {
  const store = new SqliteStore(":memory:", ":memory:");
  const runtime = new ProfessorRuntime(store.db);
  try {
    const run = await runtime.start({ ...assignment, task: "consult" });
    let requests: string[] = [];
    const completed = await runtime.execute(run.id!, async context => {
      const replay = await replayCodexInbox(context, "performance");
      requests = replay.requests;
      return replay.result;
    });
    expect(completed.error).toBeUndefined();
    expect(completed.status).toBe("completed");
    expect(requests).toHaveLength(4);
    expect(requests.join("")).not.toContain("prlease-");
    const output = completed.output as Record<string, any>;
    const measurement = (await store.professorDevelopment.get("performance_records", output.measurementId))!.payload;
    expect(measurement).toMatchObject({ projectId, studyId: output.studyId, runId: output.benchmarkId,
      implementationId: "mao.histogram.typed", principalId: "professor.perf", metrics: { elapsedMs: output.elapsedMs } });
    expect(output.elapsedMs).toBeGreaterThan(0);
    expect(output.samples).toBe(5);
  } finally { store.db.close(); }
});
