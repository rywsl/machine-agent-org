import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

test("the built-in browser is visible by default when enabled", () => {
  const app = readFileSync(join(import.meta.dir, "../src/App.tsx"), "utf8");
  const workbench = readFileSync(join(import.meta.dir, "../src/components/BrowserWorkbench.tsx"), "utf8");
  expect(app).toContain("const showBrowserWorkbench = !!browserPreferences.status?.enabled");
  expect(app).toContain("desktopActive={browserPreferences.status?.desktop !== undefined && browserPreferences.status?.desktop !== \"off\"}");
  expect(app).toContain("{desktopActive ? <DesktopIcon/> : <MonitorIcon />}");
  expect(workbench).not.toContain('tr(locale, "显示 Machine浏览")');
});

test("the application shell can open Machine browse before business bootstrap completes", () => {
  const app = readFileSync(join(import.meta.dir, "../src/App.tsx"), "utf8");
  expect(app).toContain("if (!bootstrap) {");
  expect(app).toContain("const openEarlyBrowser = () => setPage(\"browser\");");
  expect(app).toContain("<ChromeWorkbench onClose={() => setPage(\"dashboard\")} />");
  expect(app).not.toContain("if (!bootstrap)\n    return (\n      <div className=\"boot-screen\">");
});

test("secondary Operator discovery does not block bootstrap publication", () => {
  const app = readFileSync(join(import.meta.dir, "../src/App.tsx"), "utf8");
  const bootstrap = app.indexOf("const next = await getBootstrap(activeWebScope(), request.signal);");
  const secondary = app.indexOf("void getActiveOperators(activeWebScope(), request.signal)", bootstrap);
  expect(bootstrap).toBeGreaterThan(-1);
  expect(secondary).toBeGreaterThan(bootstrap);
  expect(app.slice(bootstrap, secondary)).not.toContain("await getActiveOperators");
});
