import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const appSource = readFileSync(join(import.meta.dir, "../src/App.tsx"), "utf8");
const styleSource = readFileSync(join(import.meta.dir, "../src/styles.css"), "utf8");

test("collapsed sidebar opens only for mouse hover and closes on pointer leave", () => {
  expect(appSource).toContain("const [sidebarHoverOpen, setSidebarHoverOpen] = useState(false)");
  expect(appSource).toContain("const sidebarVisible = sidebarOpen || sidebarHoverOpen");
  expect(appSource).toContain('event.pointerType === "mouse"');
  expect(appSource).toContain("onPointerLeave={event => { if (event.pointerType === \"mouse\") onHoverLeave?.(); }}");
  expect(appSource).toContain("onHoverLeave={sidebarHoverOpen ? () => setSidebarHoverOpen(false) : undefined}");
});

test("the transient hover button cannot cover the expanded sidebar", () => {
  expect(styleSource).toContain(".mao-float.is-hover-open");
  expect(styleSource).toContain("visibility: hidden");
  expect(styleSource).toContain("pointer-events: none");
});
