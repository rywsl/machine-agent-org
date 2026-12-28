import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

test("mobile logs switch to a detail page and provide a return path", () => {
  const source = readFileSync(join(import.meta.dir, "../src/styles.css"), "utf8").replaceAll("\r\n", "\n");
  expect(source).toContain(".log-detail-page > .page-heading");
  expect(source).toContain(".log-detail-page .log-list");
  expect(source).toContain(".log-detail-back {");
  expect(source).toContain(".log-list {\n    max-height: none;\n    overflow: visible;");

  const app = readFileSync(join(import.meta.dir, "../src/App.tsx"), "utf8").replaceAll("\r\n", "\n");
  expect(app).toContain("onBack={() => onOpen(null)}");
  expect(app).toContain('className="log-detail-back text-button"');
});
