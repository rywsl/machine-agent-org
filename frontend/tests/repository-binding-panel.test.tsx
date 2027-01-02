import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { RepositoryBindingPanel } from "../src/components/RepositoryBindingPanel";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createRequire } from "node:module";

test("repository binding panel exposes the project-internal VS Code style flow", () => {
  const html = renderToStaticMarkup(<RepositoryBindingPanel projectId="project-1" />);
  expect(html).toContain("代码仓库");
  expect(html).toContain("添加仓库");
  const source = readFileSync(resolve(import.meta.dir, "../src/components/RepositoryBindingPanel.tsx"), "utf8");
  expect(source).toContain("OAuth 登录");
  expect(source).toContain("执行对账");
  expect(source).toContain("默认 private");
  expect(source).toContain("filteredRepositories");
  expect(source).toContain("selectedId");
  expect(source).toContain("sessionStorage.setItem(\"mao.repository.oauth.returnTo\"");
});

test("repository binding panel keeps production-style read-only mode", () => {
  const html = renderToStaticMarkup(<RepositoryBindingPanel projectId="project-1" readOnly />);
  expect(html).not.toContain("添加仓库");
  expect(html).not.toContain("OAuth 登录");
  expect(html).toContain("项目代码仓库");
});

test("repository API helpers keep all project actions under the scoped development routes", () => {
  const source = readFileSync(resolve(import.meta.dir, "../src/api.ts"), "utf8");
  expect(source).toContain("/api/v1/development/projects/");
  expect(source).toContain("/oauth/start");
  expect(source).toContain("/create-remote/reconcile");
});

test("App routes the scoped repository projection through DevelopmentPage and restores OAuth returns", () => {
  const app = readFileSync(resolve(import.meta.dir, "../src/App.tsx"), "utf8");
  expect(app).toContain("onRepositoriesChanged={handleRepositoriesChanged}");
  expect(app).toContain("activeDevelopmentProject.current !== developmentProjectId");
  expect(app).toContain('repositoryReturn ? "development" : "dashboard"');
  expect(app).toContain("repositories: rows.map(repositorySummary)");
});

const chrome = process.env.MAO_ACCEPTANCE_CHROME ?? process.env.MAO_TEST_CHROME;
if (chrome) test("development repositories bind and verify through HTTP, restore a pending remote and reconcile without a second creation", async () => {
  const { SqliteStore } = await import("../../backend/src/db");
  const { professorDevelopmentRepository } = await import("../../backend/src/professor-development-store");
  const { handleProfessorDevelopmentHttp } = await import("../../backend/src/professor-development-http");
  const puppeteer = createRequire(new URL("../../backend/package.json", import.meta.url))("rebrowser-puppeteer-core").default;
  const assets = await Bun.build({
    entrypoints: [resolve(import.meta.dir, "fixtures/development-repositories.tsx")],
    target: "browser", define: { "import.meta.env": "{}", "process.env.NODE_ENV": '"production"' },
  });
  const js = assets.outputs.find(output => output.path.endsWith(".js"))!;
  const css = assets.outputs.find(output => output.path.endsWith(".css"))!;
  const { db } = new SqliteStore(":memory:", ":memory:");
  const repo = professorDevelopmentRepository(db);
  const projectId = "project:video";
  const principal = { role: "admin", principalId: "admin:video", principalKind: "human", scoped: true, projects: new Set([projectId]) };
  const creates: string[] = [];
  const reconciles: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/") return new Response('<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/page.css"><div id="root"></div><script type="module" src="/page.js"></script>', { headers: { "Content-Type": "text/html" } });
      if (path === "/page.js") return new Response(js);
      if (path === "/page.css") return new Response(css);
      const result = await handleProfessorDevelopmentHttp(request, path, principal, repo,
        (body, status = 200) => Response.json(body, { status }), "/api/v1", undefined, {
          verifyRepository: async () => ({ verified: true }),
          foremanGrant: async () => ({ id: "grant", projectId, provider: "github", host: "github.com", owner: "acme", repository: "video",
            actions: ["create"], revision: "1", grantedBy: "foreman" }),
          createRemote: async ({ requestId }) => {
            creates.push(requestId);
            throw Object.assign(new Error("lost response"), { uncertain: true });
          },
          reconcileCreateRemote: async ({ requestId, repository }) => {
            reconciles.push(requestId);
            return { remoteId: "github:123", remoteUrl: repository.remoteUrl, private: true, providerReceiptId: "provider:1" };
          },
        });
      return result ?? new Response(null, { status: 404 });
    },
  });
  try {
    const browser = await puppeteer.launch({ executablePath: chrome, headless: true });
    try {
      const page = await browser.newPage();
      page.setDefaultTimeout(6000);
      const press = async (label: string) => {
        await page.waitForFunction((value: string) => [...document.querySelectorAll("button")].some(node =>
          !node.disabled && node.textContent === value), {}, label);
        await page.evaluate((value: string) => [...document.querySelectorAll("button")].find(node => node.textContent === value)!.click(), label);
      };
      await page.goto(String(server.url));
      await page.waitForSelector(".development-tabs");
      await page.evaluate(() => Array.from(document.querySelectorAll("button")).find(node => node.textContent?.startsWith("代码仓库"))!.click());
      await press("添加仓库");
      await page.waitForSelector(".repository-binding-form");
      const inputs = await page.$$(".repository-binding-form input");
      await inputs[0].type("acme");
      await inputs[1].type("video");
      await page.select(".repository-binding-form label:nth-child(4) select", "main");
      await press("绑定仓库");
      await press("验证");
      await page.waitForFunction(() => document.body.innerText.includes("git-verify:"));
      const [row] = await repo.list("project_repositories");
      expect(row.payload).toMatchObject({ projectId, provider: "github", name: "video", purpose: "main", defaultBranch: "main", private: true, verificationStatus: "verified" });
      await press("创建远程");
      await page.waitForSelector(".repository-binding-card .development-status-needs-reconcile");
      expect(await page.$eval(".repository-binding-card .development-status", (node: HTMLElement) => node.textContent)).toBe("needs_reconcile");
      await page.evaluate(() => {
        sessionStorage.setItem("mao.repository.oauth.returnTo", "/");
        sessionStorage.setItem("mao.repository.oauth.project", "project:video");
      });
      await page.setViewport({ width: 390, height: 844 });
      await page.reload();
      await press("执行对账");
      await page.waitForSelector(".repository-binding-card .development-status-verified");
      expect(creates).toHaveLength(1);
      expect(reconciles).toEqual(creates);
      expect(await page.evaluate(() => sessionStorage.getItem("mao.repository.oauth.returnTo"))).toBeNull();
      await press("返回概览");
      await page.waitForSelector(".development-repository-card");
      const summary = await page.$eval(".development-repository-card", (node: HTMLElement) => node.innerText);
      expect(summary).toContain("video");
      expect(summary).toContain("main");
      expect(summary).toContain("git-verify:");
    } finally { await browser.close(); }
  } finally { server.stop(true); db.close(); }
}, 60_000);
