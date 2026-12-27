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

test("hover-open sidebar offers pinning and delayed hover preserves fast button selection", () => {
  expect(appSource).toContain("fixed: boolean;");
  expect(appSource).toContain('data-sidebar-action={fixed ? "close" : "pin"}');
  expect(appSource).toContain('tr(locale, fixed ? "关闭侧边栏" : "固定侧边栏")');
  expect(appSource).toContain("onClick={fixed ? onClose : onPin}");
  expect(appSource).toContain("onPin={() => { setSidebarHoverOpen(false); setSidebarOpen(true); }}");
  expect(appSource).toContain("const MAO_HOVER_OPEN_DELAY_MS = 320;");
  expect(appSource).toContain("const MAO_HOVER_OPENING_MS = 300;");
  expect(appSource).toContain("window.setTimeout(() => {");
  expect(appSource).toContain("const hoverOpenPending = useRef(false);");
  expect(appSource).toContain("window.requestAnimationFrame(() => {");
  expect(appSource).toContain("onPointerDown={handlePointerDown}");
  expect(appSource).toContain("cancelHoverOpen();");
  expect(appSource).toContain("suppressClick.current = false;");
  expect(appSource).toContain("onHoverCancel?.();");
  expect(appSource).toContain("onPointerLeave={cancelHoverOpen}");
  expect(styleSource).toContain(".mao-float.is-hover-open.is-hover-opening");
  expect(styleSource).toContain("pointer-events: auto");
});
