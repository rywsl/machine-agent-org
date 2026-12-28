import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

test("the built-in browser is visible by default when enabled", () => {
  const app = readFileSync(join(import.meta.dir, "../src/App.tsx"), "utf8");
  const workbench = readFileSync(join(import.meta.dir, "../src/components/BrowserWorkbench.tsx"), "utf8");
  expect(app).toContain("const showBrowserWorkbench = !!browserPreferences.status?.enabled");
  expect(app).toContain("desktopActive={browserPreferences.status?.desktop === \"watch\" || browserPreferences.status?.desktop === \"paused\"}");
  expect(app).toContain("{desktopActive ? <DesktopIcon/> : <MonitorIcon />}");
  expect(workbench).not.toContain('tr(locale, "显示 Machine浏览")');
});
