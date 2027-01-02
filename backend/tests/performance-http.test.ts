import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/server";
import { createAsyncApp } from "../src/async-server";
import { perfOperations } from "../src/performance-contract";

type Json = Record<string, unknown>;
type Prefix = "/api/v1" | "/api/async";

async function open(prefix: Prefix) {
  const root = mkdtempSync(join(tmpdir(), "mao-perf-http-"));
  const app = prefix === "/api/v1" ? createApp({ storageRoot: root, dbPath: ":memory:", legacyPath: ":memory:", dispatchWork: false })
    : createAsyncApp({ root, env: { MAO_STORAGE_MODE: "local", MAO_SQLITE_DSN: "sqlite://:memory:" } });
  const store = await app.store;
  const system = await store.createBusinessSystem({ name: "Performance projects" });
  const project = async (name: string) => ("createProject" in store
    ? await store.createProject({ businessSystemId: system.id, name })
    : store.createIntake({ name, business_system_id: system.id, skip_default_units: true })).id;
  const projectId = await project("video");
  const other = await project("unrelated");
  const prior = process.env.MAO_AUTH_SCOPES_JSON;
  const csrf = process.env.MAO_CSRF_TOKEN;
  process.env.MAO_CSRF_TOKEN = "perf-http-test";
  const common = { projects: [projectId], principal_kind: "human" };
  process.env.MAO_AUTH_SCOPES_JSON = JSON.stringify({
    admin: { ...common, role: "admin", principal_id: "owner:video" },
    viewer: { ...common, role: "viewer", principal_id: "viewer:video" },
    machine: { ...common, role: "viewer", principal_id: "machine:viewer", principal_kind: "service" },
    foreman: { ...common, role: "foreman", principal_id: "foreman:video", principal_kind: "agent" },
    perf: { ...common, role: "professor", principal_id: "account:perf", principal_kind: "agent", professor_id: "professor.perf" },
    unbound: { ...common, role: "professor", principal_id: "account:perf", principal_kind: "agent" },
    other: { ...common, projects: [other], role: "admin", principal_id: "owner:other" },
    operator: { ...common, role: "operator", principal_id: "operator:video", principal_kind: "agent" },
  });
  const request = (route: string, token = "foreman", data?: Json | string) => app.fetch(new Request(
    "http://localhost" + prefix + "/performance/" + route, {
      method: data === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + token, "x-mao-csrf": "perf-http-test" },
      body: typeof data === "string" ? data : JSON.stringify(data),
    },
  ));
  const ok = async (route: string, token = "foreman", data?: Json) => {
    const response = await request(route, token, data);
    expect(response.headers.get("cache-control")).toContain("no-store");
    const value = await response.json();
    if (!response.ok) throw new Error(`${prefix} ${route} (${token}): ${response.status} ${value.code}`);
    return value;
  };
  return {
    store, projectId, other, request, ok,
    async close() {
      if (prior === undefined) delete process.env.MAO_AUTH_SCOPES_JSON;
      else process.env.MAO_AUTH_SCOPES_JSON = prior;
      if (csrf === undefined) delete process.env.MAO_CSRF_TOKEN;
      else process.env.MAO_CSRF_TOKEN = csrf;
      try { await app.shutdown(); }
      finally { rmSync(root, { recursive: true, force: true, maxRetries: 5 }); }
    },
  };
}

for (const prefix of ["/api/v1", "/api/async"] as const) {
  test(prefix + " performance catalog enforces method, project and authenticated authority before execution", { timeout: 30_000 }, async () => {
    const { store, projectId, other, request, close } = await open(prefix);
    try {
      const overview = "overview?projectId=" + projectId;
      expect((await request(overview, "unknown")).status).toBe(401);
      for (const role of ["machine", "operator", "unbound", "other"]) expect((await request(overview, role)).status).toBe(403);
      for (const route of ["overview", "profile", "compatibility", overview + "&limit=1.5", overview + "&projectId=" + other])
        expect((await request(route)).status).toBe(400);
      expect((await request("private-tool")).status).toBe(404);
      for (const [op, contract] of Object.entries(perfOperations)) {
        const route = op.slice("perf.".length);
        expect((await request(route, "foreman", contract.write ? undefined : {})).status).toBe(405);
        if (contract.write) expect((await request(route, "foreman", { projectId })).status).toBe(400);
      }
      const input = { projectId, title: "Investigate queues", requestId: "req-1" };
      for (const role of ["viewer", "operator", "unbound", "other"]) expect((await request("study", role, input)).status).toBe(403);
      for (const field of ["principalId", "principalKind", "actor", "projects", "role", "professorId", "leaseToken", "grant",
        "humanApproved", "qaReceipt", "approved", "metrics", "hardware", "sourceDigest", "runSnapshotDigest"]) {
        expect((await request("study", "perf", { ...input, [field]: "forged" })).status).toBe(403);
      }
      for (const payload of ["{", "[]", "null", { ...input, requestId: " " }, { ...input, projectId: " " + projectId },
        { ...input, title: " " }, { ...input, workItemId: { projectId: other } }])
        expect((await request("study", "foreman", payload)).status).toBe(400);
      expect((await request("study?projectId=" + projectId, "foreman", input)).status).toBe(400);
      expect((await request("study", "foreman", { ...input, projectId: other })).status).toBe(403);
      const secret = await request("study", "foreman", { ...input, description: "vault://private/perf" });
      expect(secret.status).toBe(400);
      expect(await secret.text()).not.toContain("private/perf");
      expect((await request("benchmark", "perf", { projectId, requestId: "fake", implementationId: "impl", metrics: { p95Ms: 1 } })).status).toBe(403);
      expect((await request("verify", "perf", { projectId, requestId: "fake", referenceId: "a", implementationId: "b", environment: "production" })).status).toBe(403);
      expect((await request("cancel", "foreman", { projectId, requestId: "fake", operationId: "op", generation: "1" })).status).toBe(400);
      expect((await request("activate", "perf", { projectId, requestId: "fake", humanApproved: true })).status).toBe(403);
      expect(await store.professorDevelopment.list("performance_records")).toHaveLength(0);
    } finally { await close(); }
  });

  test(prefix + " performance studies persist, retries use one record, and project and Professor grants are rechecked", { timeout: 30_000 }, async () => {
    const { store, projectId, other, request, ok, close } = await open(prefix);
    try {
      const overview = "overview?projectId=" + projectId;
      const study = { projectId, title: "Trace the workload", description: "Reproduce the original input", requestId: "study:video" };
      const created = await ok("study", "perf", study);
      expect(created).toMatchObject({ projectId, title: study.title, principalId: "professor.perf" });
      expect(created.digest).toBeTruthy();
      expect(created.receiptId).toBeTruthy();
      expect(await ok("study", "perf", study)).toMatchObject({ id: created.id, receiptId: created.receiptId, digest: created.digest });
      expect((await request("study", "perf", { ...study, title: "Changed intent" })).status).toBe(409);
      const stored = await store.professorDevelopment.get("performance_records", created.id);
      expect(stored?.payload.digest).toBe(created.digest);
      const receipt = await store.professorDevelopment.get("performance_records", created.receiptId);
      expect(receipt?.payload).toMatchObject({ projectId, kind: "receipt", resultId: created.id, resultDigest: created.digest });
      const audit = await store.professorDevelopment.list("professor_audit_events", "project_id=?", [projectId]);
      expect(audit.filter(event => event.payload.receiptId === created.receiptId && event.payload.actorId === "professor.perf")).toHaveLength(1);
      const view = await ok(overview, "viewer");
      expect(view.canManage).toBe(false);
      expect(view.items.filter((item: Json) => item.id === created.id)).toHaveLength(1);
      expect((await ok(overview, "admin")).canManage).toBe(true);
      expect((await ok(overview, "foreman")).canManage).toBe(true);
      expect((await ok(overview, "perf")).items.some((item: Json) => item.id === created.id)).toBe(true);
      expect(JSON.stringify(await ok("overview?projectId=" + other, "other"))).not.toContain(study.title);
      await ok("study", "admin", { ...study, requestId: "admin:1" });
      await ok("study", "foreman", { ...study, requestId: "foreman:1" });
      await store.db.query("UPDATE professor_tool_bindings SET status='disabled' WHERE professor_id=? AND tool_id=?").run("professor.perf", "perf.study");
      expect((await request("study", "perf", { ...study, requestId: "disabled" })).status).toBe(403);
      const grant = (await store.professorDevelopment.list("professor_grants", "professor_id=?", ["professor.perf"]))[0]!;
      await store.db.query("UPDATE professor_grants SET payload=? WHERE id=?")
        .run(JSON.stringify({ ...grant.payload, projectIds: [other] }), grant.id);
      expect((await request("study", "perf", { ...study, requestId: "denied" })).status).toBe(403);
      expect((await request(overview, "perf")).status).toBe(403);
    } finally { await close(); }
  });

  test(prefix + " host measures a development implementation, protects profiles and fences budget updates", { timeout: 30_000 }, async () => {
    const { projectId, other, request, ok, close } = await open(prefix);
    try {
      const capabilityId = "mao.histogram";
      const implementationId = "mao.histogram.reference";
      expect((await request("policy", "perf", { projectId, requestId: "invalid", capabilityId, expectedRevision: 0, autoSwitch: true })).status).toBe(403);
      const compatibility = await ok(`compatibility?projectId=${projectId}&capabilityId=${capabilityId}`, "viewer");
      expect(JSON.stringify(compatibility)).toContain(implementationId);
      const budget = { projectId, requestId: "budget:v1", expectedRevision: 0, capabilityId, mandatory: false, limits: { maxP95Ms: 50 } };
      const original = await ok("budget", "admin", budget);
      expect(original.revision).toBe(1);
      expect((await ok("budget", "admin", budget)).digest).toBe(original.digest);
      const revision = { ...budget, requestId: "budget:v2", limits: { maxP95Ms: 20 } };
      expect((await request("budget", "admin", revision)).status).toBe(409);
      const updated = await ok("budget", "admin", { ...revision, expectedRevision: 1 });
      expect(updated.revision).toBe(2);
      const benchmark = { projectId, implementationId, requestId: "run:1", inputSize: 1024, samples: 7 };
      expect((await request("benchmark", "perf", { ...benchmark, environment: "production" })).status).toBe(403);
      const measured = await ok("benchmark", "perf", benchmark);
      expect(measured.status).toBe("completed");
      expect(measured.metrics.elapsedMs).toBeGreaterThan(0);
      expect(measured.metrics.throughput).toBeGreaterThan(0);
      expect((await ok("benchmark", "perf", benchmark)).runId).toBe(measured.runId);
      const profilePath = "profile?runId=" + encodeURIComponent(measured.runId) + "&projectId=";
      const profile = await ok(profilePath + projectId, "viewer");
      expect(profile.profile.stages.length).toBeGreaterThan(0);
      expect(profile.profile.samples).toHaveLength(7);
      const crossProject = await request(profilePath + other, "other");
      expect([403, 404]).toContain(crossProject.status);
      expect(await crossProject.text()).not.toContain("elapsedMs");
      const baseline = await ok("baseline", "foreman", { projectId, requestId: "baseline", runId: measured.runId, expectedRevision: 0 });
      expect(baseline.revision).toBe(1);
      expect(baseline.digest).toBeTruthy();
      const candidateId = "mao.histogram.typed";
      const candidate = await ok("benchmark", "perf", { ...benchmark, requestId: "run:2", implementationId: candidateId });
      const proof = await ok("verify", "perf", { ...benchmark, referenceId: implementationId, implementationId: candidateId, requestId: "verify:2" });
      expect(proof.passed).toBe(true);
      const comparison = await ok("compare", "perf", { projectId, requestId: "compare:2", baselineId: baseline.id,
        runId: candidate.runId, verificationId: proof.id });
      expect(comparison).toMatchObject({ baselineId: baseline.id, runId: candidate.runId, verificationId: proof.id });
      // Wall-clock variance is real. Require a valid comparison without prescribing a speedup.
      expect(["confirmed_improvement", "no_significant_change", "regression", "inconclusive"]).toContain(comparison.status);
      const inspect = await ok("patrol", "foreman", { projectId, capabilityId, runId: candidate.runId, requestId: "patrol:2" });
      expect(inspect.assignedDelegationId).toBeUndefined();
      expect(inspect.receiptId).toBeTruthy();
    } finally { await close(); }
  });
}
