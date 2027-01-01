import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { RepositoryBindingPanel } from "../src/components/RepositoryBindingPanel";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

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
