import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { DevelopmentPage, type DevelopmentPageData } from "../src/components/DevelopmentPage";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

test("development page renders the complete empty-state shell", () => {
  const html = renderToStaticMarkup(<DevelopmentPage data={{ projectName: "Example" }} />);
  expect(html).toContain("Example");
  expect(html).toContain("项目开发视图已准备就绪");
  expect(html).toContain("项目开发导航");
  expect(html).toContain("工作项");
  expect(html).toContain("代码仓库");
  expect(html).toContain("MAO Action");
});

test("development page projects work items, repositories, environments and audit records", () => {
  const data: DevelopmentPageData = {
    projectName: "Video Studio",
    stage: "ready",
    workItems: [{ id: "epic-1", type: "epic", title: "Export pipeline", status: "todo", labels: ["architecture"] }],
    repositories: [{ id: "repo-1", name: "video-studio", provider: "github", purpose: "main", branch: "main", verification: "verified", private: true }],
    environments: [{ kind: "development", enabled: true, tag: "mao/dev", status: "ready", revision: "abc123" }],
    professors: [{ id: "prof-1", name: "Ada", kind: "developer", status: "active", currentWork: "Export pipeline" }],
    actions: [{ id: "action-1", name: "build", environment: "development", status: "succeeded" }],
    meetings: [{ id: "meeting-1", topic: "Export design", status: "approved", proposer: "Ada", participants: 3 }],
    audit: [{ id: "event-1", label: "Action succeeded", detail: "development build", tone: "success" }],
  };
  const html = renderToStaticMarkup(<DevelopmentPage data={data} readOnly />);
  for (const text of ["Video Studio", "Export pipeline", "video-studio", "mao/dev", "Ada", "Export design", "Action succeeded"]) expect(html).toContain(text);
  expect(html).toContain('data-read-only="true"');
});

test("application exposes the development navigation and project projection endpoint", () => {
  const app = readFileSync(resolve(import.meta.dir, "../src/App.tsx"), "utf8");
  const api = readFileSync(resolve(import.meta.dir, "../src/api.ts"), "utf8");
  expect(app).toContain('id: "development"');
  expect(app).toContain('<DevelopmentPage');
  expect(api).toContain("/api/v1/development/projects/");
});
