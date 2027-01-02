import { expect, test } from "bun:test";
import { createRequire } from "node:module";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { DevelopmentPage } from "../src/components/DevelopmentPage";
import { performanceLimits, performanceTrends, loadPerformance, type PerformanceRow } from "../src/performance";

const projectId = "perf-ui";
const reference = "mao.histogram.reference";
const candidate = "mao.histogram.typed";
function record(id: string, kind: string, extra: Partial<PerformanceRow> = {}): PerformanceRow {
  return { id, projectId, kind, requestId: "req:" + id, status: "completed", subjectId: "subject", revision: 1, generation: 1,
    createdAt: "2027-01-01T02:00:00Z", updatedAt: "2027-01-01T02:00:00Z", capabilityId: "mao.histogram", ...extra };
}

test("Performance tab is lazy and trends keep separate workloads, implementations and environments", () => {
  const html = renderToStaticMarkup(<DevelopmentPage data={{ projectId, projectName: "Video" }}/>);
  expect(html).toContain("性能优化");
  expect(html).not.toContain("perf-form");
  const run = record("now", "run", { metrics: { p95Ms: 1 }, implementationId: reference, environmentRevision: "host1", workloadDigest: "video" });
  const groups = performanceTrends([run, { ...run, id: "prior", createdAt: "2026-12-01T00:00:00Z" },
    { ...run, id: "fast", implementationId: candidate }, { ...run, id: "other", environmentRevision: "host2" },
    { ...run, id: "image", workloadDigest: "image" }, { ...run, status: "failed" }, { ...run, metrics: {} }]);
  expect(groups.map(group => group.map(item => item.id))).toEqual([["prior", "now"], ["fast"], ["other"], ["image"]]);
  const form = new FormData();
  form.set("maxErrorRate", "0");
  form.set("maxP95Ms", "1.5");
  form.set("maxCpuMs", "");
  form.set("metrics", '{"p95Ms":0.01}');
  expect(performanceLimits(form)).toEqual({ maxErrorRate: 0, maxP95Ms: 1.5 });
});

test("performance projection refuses another project's records before display", async () => {
  const before = globalThis.fetch;
  globalThis.fetch = (async () => Response.json({ items: [record("A", "study")], capabilities: [], canManage: true })) as typeof fetch;
  try { await expect(loadPerformance("other", new AbortController().signal)).rejects.toThrow("PERF_PROJECT_SCOPE"); }
  finally { globalThis.fetch = before; }
});

const chrome = process.env.MAO_TEST_CHROME ?? process.env.MAO_ACCEPTANCE_CHROME;
const puppeteer = () => createRequire(new URL("../../backend/package.json", import.meta.url))("rebrowser-puppeteer-core").default;
async function serve(handle: (request: Request, url: URL) => Promise<Response> | Response) {
  const bundle = await Bun.build({ entrypoints: [join(import.meta.dir, "fixtures/development-performance.tsx")],
    target: "browser", define: { "import.meta.env": "{}", "process.env.NODE_ENV": '"production"' } });
  const js = bundle.outputs.find(f => f.path.endsWith(".js"))!;
  const css = bundle.outputs.find(f => f.path.endsWith(".css"))!;
  return Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/") return new Response('<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/page.css"><div id="root"></div><script type="module" src="/page.js"></script>', { headers: { "Content-Type": "text/html" } });
    if (url.pathname === "/page.css") return new Response(css);
    if (url.pathname === "/page.js") return new Response(js);
    if (!url.pathname.startsWith("/api/v1/performance/")) return new Response(null, { status: 404 });
    return handle(request, url);
  } });
}

if (chrome) test("performance desktop and mobile drill into observed metrics, stages, runtime fallback, PR reviews and read-only scope", async () => {
  const requests: string[] = [];
  const row = record("run-a", "run", { implementationId: reference, commit: "commit-a", workload: "video", metrics: {
    p95Ms: 3, p99Ms: 6, cpuMs: 12, gpuMs: 4, memoryBytes: 4096, throughput: 15,
  }, profile: { stages: [{ name: "parse", elapsedMs: 3.5, calls: 1 }] }, receiptId: "R1", auditEventId: "A1" });
  const server = await serve((request, url) => {
    requests.push(request.method + " " + url.pathname);
    if (url.searchParams.get("projectId") !== projectId) return Response.json({ code: "PERF_FORBIDDEN", error: "sensitive detail" }, { status: 403 });
    return Response.json({ capabilities: [{ capabilityId: "mao.histogram", implementationId: reference, revision: 2, compatible: true }],
      items: [
        record("study", "study", { workItemId: "work-perf", title: "Video latency" }),
        row, { ...row, id: "run-b", commit: "commit-b" }, record("def", "definition"),
        record("selection", "selection", { reason: "lower latency", implementationId: candidate }),
        record("execution", "execution", { attempts: [
          { status: "failed", selection: { implementationId: candidate, reason: "offline" } },
          { status: "completed", selection: { implementationId: reference, reason: "fallback" } },
        ] }),
        record("comparison", "comparison", { improvementPct: -4, outcome: "regression" }),
        record("proposal", "proposal"), record("review", "review", { prId: "PR42", decision: "changes_requested" }),
        record("regression", "regression"), record("profile", "profile"),
      ], canManage: false });
  });
  try {
    const browser = await puppeteer().launch({ executablePath: chrome, headless: true });
    try {
      for (const width of [1280, 390]) {
        requests.length = 0;
        const page = await browser.newPage();
        await page.setViewport({ width, height: 840 });
        await page.goto(String(server.url));
        await page.waitForSelector(".development-tabs");
        expect(requests).toEqual([]);
        await page.evaluate(() => Array.from(document.querySelectorAll("button")).find(b => b.textContent === "性能优化")!.click());
        await page.waitForSelector('[data-kind="study"]');
        const visible = () => page.evaluate(() => document.body.innerText);
        expect(await visible()).toContain("性能优化教授");
        expect(await visible()).toContain("Improve video latency");
        expect(await page.$(".perf-form")).toBeNull();
        await page.click('[data-section="run"]');
        await page.waitForSelector(".perf-bar");
        for (const v of ["commit-a", "commit-b", "P95", "CPU", "GPU", "吞吐量", "内存", "基准测试定义"]) expect(await visible()).toContain(v);
        await page.click(".perf-bar");
        await page.waitForSelector(".perf-details");
        expect(await visible()).toContain("parse");
        expect(await visible()).toContain("R1");
        expect(await visible()).toContain("A1");
        await page.click(".perf-toolbar button");
        await page.click('[data-section="selection"]');
        expect(await visible()).toContain("lower latency");
        expect(await visible()).toContain("自动降级");
        await page.click('[data-section="comparison"]');
        expect(await visible()).toContain("-4.00%");
        await page.click('[data-section="review"]');
        expect(await visible()).toContain("PR42");
        expect(await visible()).toContain("changes_requested");
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
        expect(requests).toEqual(["GET /api/v1/performance/overview"]);
        await page.evaluate(() => window.dispatchEvent(new Event("switch-project")));
        await page.waitForSelector(".performance-panel [role=alert]");
        expect(await visible()).not.toContain("PR42");
        expect(await visible()).not.toContain("sensitive detail");
        await page.close();
      }
    } finally { await browser.close(); }
  } finally { server.stop(true); }
}, 60_000);

if (chrome) test("Chrome creates a project study, benchmarks host implementations, verifies, compares and revises a budget through HTTP and SQLite", async () => {
  const { SqliteStore } = await import("../../backend/src/db");
  const { createDevelopmentWorkItem } = await import("../../backend/src/development-work-items");
  const { professorDevelopmentRepository } = await import("../../backend/src/professor-development-store");
  const { handleProfessorDevelopmentHttp } = await import("../../backend/src/professor-development-http");
  const { db } = new SqliteStore(":memory:", ":memory:");
  const repo = professorDevelopmentRepository(db);
  const principal = { role: "admin", principalId: "human-1", principalKind: "human", scoped: true, projects: new Set([projectId]) };
  const item = createDevelopmentWorkItem({ id: "work-perf", projectId, title: "Improve video latency", type: "task",
    createdBy: principal.principalId, at: new Date().toISOString() });
  await repo.saveWorkItem({ id: item.id, payload: { ...item }, status: item.status, revision: item.revision,
    createdAt: item.createdAt, updatedAt: item.updatedAt });
  const submitted: Record<string, unknown>[] = [];
  const server = await serve(async (req, url) => {
    if (req.method === "POST") submitted.push(await req.clone().json());
    return await handleProfessorDevelopmentHttp(req, url.pathname, principal, repo,
      (value, status = 200) => Response.json(value, { status }), "/api/v1") ?? new Response(null, { status: 404 });
  });
  try {
    const browser = await puppeteer().launch({ executablePath: chrome, headless: true });
    try {
      const page = await browser.newPage();
      page.setDefaultTimeout(10_000);
      await page.setViewport({ width: 1280, height: 840 });
      await page.goto(String(server.url));
      const enter = async () => {
        await page.waitForSelector(".development-tabs");
        await page.evaluate(() => Array.from(document.querySelectorAll("button")).find(b => b.textContent === "性能优化")!.click());
        await page.waitForSelector('[data-action="study"],.performance-panel [role="alert"]');
        expect(await page.$eval(".performance-panel", (node: HTMLElement) => node.innerText)).not.toContain("PERF_");
      };
      const save = async (action: string) => {
        const n = submitted.length;
        await page.click('[data-action="' + action + '"] button[type="submit"]');
        await page.waitForSelector('.performance-panel[aria-busy="false"] [role="status"] button,.performance-panel [role="alert"]');
        expect(await page.$eval(".performance-panel", (node: HTMLElement) => node.innerText)).not.toContain("PERF_");
        expect(submitted).toHaveLength(n + 1);
        return page.$eval('.performance-panel [role="status"] button', (node: HTMLElement) => node.textContent!);
      };
      await enter();
      await page.type('[name="title"]', "Latency");
      await page.type('[name="description"]', "Compare histograms");
      await page.select('[name="workItemId"]', item.id);
      const studyId = await save("study");
      await page.click('[data-section="run"]');
      await page.select('[name="studyId"]', studyId);
      await page.select('[name="implementationId"]', reference);
      const referenceRun = await save("benchmark");
      await page.select('[name="implementationId"]', candidate);
      const candidateRun = await save("benchmark");
      expect(candidateRun).not.toBe(referenceRun);
      await page.click('[data-section="comparison"]');
      await page.select('[data-action="baseline"] [name="runId"]', referenceRun);
      const baselineId = await save("baseline");
      await page.select('[name="referenceId"]', reference);
      await page.select('[name="implementationId"]', candidate);
      const verificationId = await save("verify");
      await page.select('[name="baselineId"]', baselineId);
      await page.select('[data-action="compare"] [name="runId"]', candidateRun);
      await page.select('[name="verificationId"]', verificationId);
      const comparisonId = await save("compare");
      await page.click('[data-kind="comparison"]');
      await page.waitForSelector(".perf-details");
      expect(await page.$eval(".perf-details", (node: HTMLElement) => node.innerText)).toContain(comparisonId);
      await page.click(".perf-toolbar button");
      await page.setViewport({ width: 390, height: 844 });
      await page.click('[data-section="budget"]');
      await page.type('[name="maxP95Ms"]', "50");
      await page.click('[name="mandatory"]');
      await save("budget");
      await page.type('[name="maxCpuMs"]', "25");
      await save("budget");
      expect(submitted.at(-1)).toMatchObject({ projectId, capabilityId: "mao.histogram", expectedRevision: 1,
        mandatory: true, limits: { maxP95Ms: 50, maxCpuMs: 25 } });
      expect(submitted.every(input => !("metrics" in input) && !("principalId" in input))).toBe(true);
      expect(new Set(submitted.map(body => body.requestId)).size).toBe(8);
      const runs = await repo.list("performance_records", "project_id=? AND kind=?", [projectId, "run"]);
      expect(runs).toHaveLength(2);
      expect(runs.every(row => row.status === "completed" && row.payload.metrics && row.payload.digest)).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      await page.reload();
      await enter();
      await page.click('[data-section="budget"]');
      await page.waitForSelector('[name="maxP95Ms"]');
      expect(await page.$eval('[name="maxP95Ms"]', (node: HTMLInputElement) => node.value)).toBe("50");
      expect(submitted).toHaveLength(8);
    } finally { await browser.close(); }
  } finally { server.stop(true); db.close(); }
}, 90_000);
