import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

test("mobile logs put the selected context before the long list and release inner scrolling", () => {
  const source = readFileSync(join(import.meta.dir, "../src/styles.css"), "utf8").replaceAll("\r\n", "\n");
  expect(source).toContain(".log-layout:has(> .log-context) > .log-context");
  expect(source).toContain("order: -1;");
  expect(source).toContain(".log-list {\n    max-height: none;\n    overflow: visible;");
});
