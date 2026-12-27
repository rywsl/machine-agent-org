import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

test("factory production-unit details expose a mobile-safe entry into the unit", () => {
  const source = readFileSync(join(import.meta.dir, "../src/App.tsx"), "utf8");
  expect(source).toContain('node.type === "workarea" && graph.scope === "factory"');
  expect(source).toContain('tr(locale, "进入生产单元内部")');
  expect(source).toContain('onClick={() => onOpenWorkarea(node.id)}');
});

test("production-unit entry button fills the detail section on narrow screens", () => {
  const source = readFileSync(join(import.meta.dir, "../src/styles.css"), "utf8");
  expect(source).toContain(".workarea-detail-entry .primary-button");
  expect(source).toContain("width: 100%");
});
