import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { LocaleContext } from "../src/locale";
import { bindDesktopEvents } from "../src/components/desktop-events";
import { ApiError } from "../src/api";
import { DesktopZoomControl, desktopFailure, desktopInputStatus, visibleDesktopInputError, workbenchProjectionView, type DesktopInputNotice } from "../src/components/BrowserWorkbench";
import { displayChromeFrame, fitChromeFrame, type DesktopZoom } from "../src/components/chrome-projection";
import { desktopFrameEncoding } from "../../backend/src/desktop-frame";
import { readFileSync } from "node:fs";
import { join } from "node:path";

test("desktop setup errors map the lifecycle code to an actionable retry message", () => {
  const failure = desktopFailure(new ApiError("raw", 409, {
    code: "MACHINE_RUNTIME_LIFECYCLE_REQUIRED",
    error: "internal lifecycle detail",
  }), "zh-CN");
  expect(failure).toEqual({
    code: "MACHINE_RUNTIME_LIFECYCLE_REQUIRED",
    message: "桌面 Machine 生命周期未就绪，请先登记并启用 desktop Machine 后重试",
  });
});

test("desktop setup errors keep the safe server message for unknown codes", () => {
  const failure = desktopFailure(new ApiError("raw", 409, {
    code: "CROSSDESK_UNAVAILABLE",
    error: "桌面组件无法启动，请检查本机授权、组件来源和运行日志后重试",
  }), "zh-CN");
  expect(failure).toEqual({
    code: "CROSSDESK_UNAVAILABLE",
    message: "桌面组件无法启动，请检查本机授权、组件来源和运行日志后重试",
  });
});

test("virtual display failures preserve the Host diagnostic and keep the desktop error actionable", () => {
  const failure = desktopFailure(new ApiError("raw", 409, {
    code: "CROSSDESK_VDD_PACKAGE_MISSING",
    error: "缺少 CrossDesk VDD 驱动包，请重新安装或重新准备桌面组件",
    diagnostic: {operation:"create_virtual_display",hostError:"vdd_package_missing"},
  }), "zh-CN");
  expect(failure).toEqual({
    code: "CROSSDESK_VDD_PACKAGE_MISSING",
    message: "缺少 CrossDesk VDD 驱动包，请重新安装或重新准备桌面组件",
    diagnostic: "Host: vdd_package_missing",
  });
});

test("virtual display failures accept direct Host diagnostics", () => {
  const failure = desktopFailure(new ApiError("raw", 409, {
    code: "CROSSDESK_VIRTUAL_DISPLAY_FAILED",
    error: "虚拟显示器创建失败",
    hostError: "virtual_display_backend_refresh_failed",
  }), "zh-CN");
  expect(failure.diagnostic).toBe("Host: virtual_display_backend_refresh_failed");
});

test("Agent-created browser tabs keep the user close control disabled", () => {
  const source = readFileSync(join(import.meta.dir, "../src/components/BrowserWorkbench.tsx"), "utf8");
  expect(source).toContain('t.createdBy === "agent"');
  expect(source).toContain('disabled={( !controlled && !canCloseBlank(t,path)) || activePath!==path || t.createdBy === "agent"}'.replace("( ","("));
});

test("user-created about:blank tabs can close without takeover", () => {
  const source = readFileSync(join(import.meta.dir, "../src/components/BrowserWorkbench.tsx"), "utf8");
  const socket = readFileSync(join(import.meta.dir, "../../backend/src/browser-socket.ts"), "utf8");
  const workbench = readFileSync(join(import.meta.dir, "../../backend/src/browser-workbench.ts"), "utf8");
  expect(source).toContain('const closeBlank=async(tab:Tab)=>');
  expect(source).toContain('const canCloseBlank=(tab:Tab,path:string) => !authorizationId && !tab.desktop && tab.url === "about:blank"');
  expect(source).toContain('link.command(path+"/close",{},link.displayGeneration)');
  expect(source).toContain('setSelected(current=>current===path ? (neighbor?tabPath(neighbor):"") : current)');
  expect(socket).toContain('const blankClose = operation === "close" && !scope && !!tab && m.body?.token === undefined');
  expect(socket).toContain('if (blankNavigation || blankClose || blankCreate)');
  expect(socket).toContain('item.url === "about:blank" && item.createdBy === "human"');
  expect(workbench).toContain('this.chrome.closeTab(id,tabId,undefined,socketGuard)');
  const browser = readFileSync(join(import.meta.dir, "../../backend/src/managed-browser.ts"), "utf8");
  expect(browser).toContain('slot.url !== "about:blank" || slot.createdBy !== "human"');
  expect(browser).toContain('target && target.url !== "about:blank"');
});

test("user-created about:blank tabs accept the first address-bar navigation", () => {
  const source = readFileSync(join(import.meta.dir, "../src/components/BrowserWorkbench.tsx"), "utf8");
  const socket = readFileSync(join(import.meta.dir, "../../backend/src/browser-socket.ts"), "utf8");
  const workbench = readFileSync(join(import.meta.dir, "../../backend/src/browser-workbench.ts"), "utf8");
  const browser = readFileSync(join(import.meta.dir, "../../backend/src/managed-browser.ts"), "utf8");
  expect(source).toContain('const canNavigateBlank = !authorizationId && !!active && !active.desktop && active.url === "about:blank"');
  expect(source).toContain('if (canNavigateBlank && activePath) await link.command(activePath+"/navigate"');
  expect(source).toContain('readOnly={!controlled && !canNavigateBlank}');
  expect(socket).toContain('const blankNavigation = operation === "navigate"');
  expect(socket).toContain('this.blank === blank && blank.generation === m.generation');
  expect(workbench).toContain('if (action === "navigate" && typeof b.token !== "string")');
  expect(workbench).toContain('this.chrome.navigateBlank(id,tabId,b.url,socketGuard)');
  expect(browser).toContain('async navigateBlank(accountId: string, tabId: string, url: string, current:');
});

test("Machine browse no longer embeds the global Operator activity panel", () => {
  const source = readFileSync(join(import.meta.dir, "../src/components/BrowserWorkbench.tsx"), "utf8");
  expect(source).not.toContain("OperatorTerminalActivity");
});

test("Machine browse exposes a page-level Foreman reference before the page icon", () => {
  const source = readFileSync(join(import.meta.dir, "../src/components/BrowserWorkbench.tsx"), "utf8");
  const reference = source.indexOf("<AskForemanButton compact reference={pageReference}");
  const icon = source.indexOf("<MonitorIcon/>", reference);
  expect(source).toContain('kind: "machine"');
  expect(source).not.toContain('kind: active.desktop ? "crossdesk" : "browser_page"');
  expect(source).toContain("<DesktopIcon/>");
  expect(reference).toBeGreaterThan(-1);
  expect(icon).toBeGreaterThan(reference);
  expect(source).toContain('tr(locale, "Machine浏览")');
  expect(source).toContain('"接管设备"');
});

test("browser control buttons keep a stable control-bar height across takeover states", () => {
  const styles = readFileSync(join(import.meta.dir, "../src/components/browser-workbench.css"), "utf8");
  expect(styles).toContain(".browser-page .browser-control button { flex:none; width:auto; height:38px; min-width:86px; max-width:65%; margin:0;");
});

test("Machine browse Foreman reference aligns with the title row", () => {
  const styles = readFileSync(join(import.meta.dir, "../src/styles.css"), "utf8");
  const rule = styles.slice(styles.indexOf(".browser-titlebar > .ask-foreman-btn"), styles.indexOf(".runtime-observation"));
  expect(rule).toContain("align-self: center;");
  expect(rule).toContain("margin-top: 0;");
  expect(rule).not.toContain("align-self: flex-start;");
});

test("desktop settings use display permissions instead of window hotkeys", () => {
  const source = readFileSync(join(import.meta.dir, "../src/components/BrowserWorkbench.tsx"), "utf8");
  expect(source).toContain("/api/v1/browser/desktop/displays");
  expect(source).toContain("/api/v1/browser/desktop/exclusions");
  expect(source).toContain("MCU 可用显示器");
  expect(source).not.toContain("Ctrl+Shift+F10");
  expect(source).not.toContain("Ctrl+Shift+F12");
  expect(source).not.toContain("开始选择窗口");
});

test("desktop settings distinguish MAO preview from MCU display availability", () => {
  const source = readFileSync(join(import.meta.dir, "../src/components/BrowserWorkbench.tsx"), "utf8");
  expect(source).toContain("桌面控制已开启。MAO Web 可预览显示器");
  expect(source).toContain("MCU 可用 {0}/{1}");
  expect(source).toContain("MAO Web 仍可预览，当前未允许 MCU 使用");
  expect(source).toContain("允许 MCU 使用");
  expect(source).toContain("停止 MCU 使用");
  expect(source).toContain("创建虚拟显示器");
  expect(source).toContain("frame=${previewTick}");
  expect(source).not.toContain("取消排除并提供能力");
  expect(source).not.toContain("默认排除所有物理显示器。取消排除后");
});

test("desktop display cards render read-only preview URLs with an icon fallback", () => {
  const source = readFileSync(join(import.meta.dir, "../src/components/BrowserWorkbench.tsx"), "utf8");
  expect(source).toContain("function DisplayPreview");
  expect(source).toContain("loading={large ? \"eager\" : \"lazy\"}");
  expect(source).toContain("onError={onError}");
  expect(source).toContain("failedPreviews");
  expect(source).toContain("<DesktopIcon/>");
});

test("virtual display cards expose a Web close action", () => {
  const source = readFileSync(join(import.meta.dir, "../src/components/BrowserWorkbench.tsx"), "utf8");
  expect(source).toContain("destroyVirtualDisplay");
  expect(source).toContain("method:\"DELETE\"");
  expect(source).toContain("关闭虚拟显示器");
  expect(source).toContain("selected?.kind === \"virtual\"");
});

test("virtual display creation refreshes the inventory after a failed request", () => {
  const source = readFileSync(join(import.meta.dir, "../src/components/BrowserWorkbench.tsx"), "utf8");
  expect(source).toContain("Creation can reach the VDD broker");
  expect(source).toContain("setFailure(desktopFailure(error,locale));");
  expect(source).toContain("void loadDisplays();");
  expect(source).toContain('t(locale,"traceErrorCode")');
});

test("desktop display discovery reuses a shared inventory request and paints cached displays first", () => {
  const source = readFileSync(join(import.meta.dir, "../src/components/BrowserWorkbench.tsx"), "utf8");
  expect(source).toContain("type DisplayInventoryCache");
  expect(source).toContain("let displayInventoryCache: DisplayInventoryCache | undefined;");
  expect(source).toContain("if (displayInventoryCache && Date.now() - displayInventoryCache.at <= DISPLAY_INVENTORY_CACHE_TTL_MS)");
  expect(source).toContain("if (displayLoad.current) return displayLoad.current;");
  expect(source).toContain("displayLoad.current = pending;");
});

test("desktop display inventory invalidates cache and aborts obsolete discovery", () => {
  const source = readFileSync(join(import.meta.dir, "../src/components/BrowserWorkbench.tsx"), "utf8");
  expect(source).toContain("function invalidateDisplayInventoryCache()");
  expect(source).toContain("displayLoadAbort.current?.abort()");
  expect(source).toContain("generation !== displayInventoryGeneration || controller.signal.aborted");
  expect(source).toContain("generation: displayInventoryGeneration");
});

test("desktop display previews cancel old image requests without blinking between frames", () => {
  const source = readFileSync(join(import.meta.dir, "../src/components/BrowserWorkbench.tsx"), "utf8");
  expect(source).toContain("const controller = new AbortController()");
  expect(source).toContain("controller.abort()");
  expect(source).toContain("const currentUrl = useRef<string | undefined>(undefined)");
  expect(source).toContain("URL.revokeObjectURL(previous)");
  expect(source).toContain("Keep the last successfully decoded frame visible");
  expect(source).not.toContain("setSrc(undefined);\n    void fetch(display.previewUrl");
  expect(source).toContain("revision=${encodeURIComponent(displayRevision ?? \"\")}&frame=${previewTick}");
  expect(source).toContain("setFailedPreviews(current =>");
});

test("desktop display permissions hide physical displays until explicitly revealed", () => {
  const source = readFileSync(join(import.meta.dir, "../src/components/BrowserWorkbench.tsx"), "utf8");
  const styles = readFileSync(join(import.meta.dir, "../src/components/browser-workbench.css"), "utf8");
  expect(source).toContain("const [showPhysicalDisplays,setShowPhysicalDisplays] = useState(false);");
  expect(source).toContain('displays.filter(item => item.kind !== "physical")');
  expect(source).toContain('tr(locale,showPhysicalDisplays ? "隐藏物理显示器" : "显示物理显示器")');
  expect(source).toContain('aria-pressed={showPhysicalDisplays}');
  expect(source).toContain('tr(locale,"物理显示器默认隐藏，点击显示物理显示器后查看")');
  expect(styles).toContain(".desktop-display-physical-toggle");
});

test("desktop display authorization refreshes once after a stale revision", () => {
  const source = readFileSync(join(import.meta.dir, "../src/components/BrowserWorkbench.tsx"), "utf8");
  expect(source).toContain('payload?.code !== "CROSSDESK_DISPLAY_REVISION_STALE"');
  expect(source).toContain("const nextRevision = typeof payload?.revision === \"string\"");
  expect(source).toContain("for (let attempt = 0; attempt < 2; attempt++)");
});

test("desktop display authorization paints an inventory returned with a failed request", () => {
  const source = readFileSync(join(import.meta.dir, "../src/components/BrowserWorkbench.tsx"), "utf8");
  expect(source).toContain("if (nextRevision && nextDisplays)");
  expect(source).toContain("applyDisplayInventory({revision:nextRevision,displays:nextDisplays})");
  expect(source).toContain("let revision = failed.displayRevision");
});

test("desktop display authorization keeps retry scoped to the clicked display", () => {
  const source = readFileSync(join(import.meta.dir, "../src/components/BrowserWorkbench.tsx"), "utf8");
  expect(source).toContain("displayKey: failure.displayKey ?? display.key");
  expect(source).toContain("desiredExcluded: failure.desiredExcluded ?? desiredExcluded");
});

test("Machine browse keeps display management out of the desktop preview", () => {
  const source = readFileSync(join(import.meta.dir, "../src/components/BrowserWorkbench.tsx"), "utf8");
  expect(source).not.toContain('const showDesktopManager = !authorizationId && !!status?.desktop;');
  expect(source).not.toContain('className="panel browser-desktop-manager"');
  expect(source).toContain('<BrowserSettingControl connection={connection}/><DesktopSetting connection={connection}/>');
});

test("Machine browse shows a local loading state while its socket is connecting", () => {
  const source = readFileSync(join(import.meta.dir, "../src/components/BrowserWorkbench.tsx"), "utf8");
  expect(source).toContain('{!status && !network && !error && <div className="browser-empty" role="status"><LoadingIndicator');
  expect(source).toContain('tr(locale, "正在连接 MAO Machine浏览…")');
});

test("Operator workbench uses terminal tabs and page-level Foreman reference", () => {
  const source = readFileSync(join(import.meta.dir, "../src/components/OperatorWorkbench.tsx"), "utf8");
  expect(source).toContain("operator-terminal-shell");
  expect(source).toContain("operator-tabs");
  expect(source).toContain("<AskForemanButton compact reference={selectedReference}");
  expect(source).toContain("operator.status");
});


test("Machine browse keeps the new-tab action available with a desktop tab active", () => {
  const source = readFileSync(join(import.meta.dir, "../src/components/BrowserWorkbench.tsx"), "utf8");
  expect(source).not.toContain('{!active?.desktop && !authorizationId && <button className="browser-tab-add"');
  expect(source).toContain('{!authorizationId && <button className="browser-tab-add"');
});

test("desktop and browser tabs use the same viewport surface", () => {
  const source = readFileSync(join(import.meta.dir, "../src/components/BrowserWorkbench.tsx"), "utf8");
  expect(source).toContain("{active && activePath ? <BrowserViewport");
  expect(source).toContain("tab={active}");
  expect(source).toContain("active?.desktop ? desktopTabUrl(active)");
  expect(source).toContain('className="browser-omnibox desktop-origin"');
  expect(source).toContain('const blank = !tab.desktop && tab.url === "about:blank";');
  expect(source).toContain('data-blank={blank ? "true" : undefined}');
  expect(source).toContain('hidden={!connected || blank}');
  expect(source).toContain('data-blank={active && !active.desktop && active.url === "about:blank" ? "true" : undefined}');
});

test("Machine browse retains a newly created browser tab across a stale workspace snapshot", () => {
  const source = readFileSync(join(import.meta.dir, "../src/components/BrowserWorkbench.tsx"), "utf8");
  expect(source).toContain("const pendingTabs=useRef(new Map<string,number>());");
  expect(source).toContain("pendingTabs.current.set(tabPath(tab),Date.now())");
  expect(source).toContain("now-createdAt < 10_000");
});

test("Machine browse keeps the selected surface when workspace tab order changes", () => {
  const source = readFileSync(join(import.meta.dir, "../src/components/BrowserWorkbench.tsx"), "utf8");
  expect(source).toContain("if (selected && workspace.tabs.some(tab => tabPath(tab) === selected)) return;");
  expect(source).toContain("setSelected(tabPath(workspace.tabs[0]!));");
});

test("Machine browse keeps desktop tabs during a pending Host topology mutation", () => {
  const source = readFileSync(join(import.meta.dir, "../src/components/BrowserWorkbench.tsx"), "utf8");
  const connection = readFileSync(join(import.meta.dir, "../src/components/workbench-connection.ts"), "utf8");
  expect(connection).toContain("desktopPending?:boolean");
  expect(source).toContain("const desktopPending = !authorizationId && snapshot?.desktopPending === true;");
  expect(source).toContain("snapshot.workspacePending === true || snapshot.desktopPending === true");
  expect(source).toContain("(workspacePending || desktopPending) && <LoadingIndicator");
});

test("Machine browse drops a stale desktop surface after the Host goes offline", () => {
  const source = readFileSync(join(import.meta.dir, "../src/components/BrowserWorkbench.tsx"), "utf8");
  expect(source).toContain('if (!snapshot?.workspace)');
  expect(source).toContain('snapshot?.status.desktop === "off" || snapshot?.status.desktop === "failed"');
  expect(source).toContain('previous.tabs.filter(tab => !tab.desktop)');
  expect(source).toContain('::mao-desktop');
});

test("Machine browse keeps the desktop takeover lease available for new browser tabs", () => {
  const source = readFileSync(join(import.meta.dir, "../src/components/BrowserWorkbench.tsx"), "utf8");
  expect(source).toContain('const desktopLeasePrefix = tabsPath("::mao-desktop") + "/";');
  expect(source).toContain('link.preserveControlOnViewChange = () => lease.current?.path.startsWith(desktopLeasePrefix) === true;');
  expect(source).toContain('const canCreate = phase === "control"');
  expect(source).toContain('const canCreate = canCreateWithLease || !!nextBlank;');
  expect(source).toContain('canNavigateBlank && createOffer?.path === tabsPath(account)');
  expect(source).toContain('link.command<Tab>(blank.path+"/create",{url,challenge:blank.challenge},blank.generation)');
  expect(source).toContain('lease.current.path.startsWith(desktopLeasePrefix)');
  expect(source).toContain('act(held.path,"heartbeat"');
  expect(source).toContain('disabled={!canCreate || !browserWorkspaceReady}');
  expect(source).not.toContain('window.addEventListener("blur", clear);');
});

test("Machine browse only clears control when a view change is not covered by the desktop lease", () => {
  const source = readFileSync(join(import.meta.dir, "../src/components/workbench-connection.ts"), "utf8");
  expect(source).toContain("preserveControlOnViewChange?: () => boolean;");
  expect(source).toContain("if (!this.preserveControlOnViewChange?.()) this.onControl?.();");
  expect(source).toContain('preserveDesktopLease:this.preserveControlOnViewChange?.() === true');
});

test("Machine browse owns an independent page lifecycle", () => {
  const source = readFileSync(join(import.meta.dir, "../src/App.tsx"), "utf8");
  expect(source).toContain('// Machine browse owns an independent socket and viewport lifecycle.');
  expect(source).toContain('{page === "browser" && <ChromeWorkbench');
  expect(source).not.toContain('if (bootstrap && page === "browser" && browserPreferences.status');
  expect(source).not.toContain('!(browserAuthorization ? browserPreferences.status.enabled : showBrowserWorkbench)');
});

test("desktop projections request source pixels independently of viewport size and DPR", () => {
  const desktop={accountId:"::mao-desktop",id:"screen",desktop:true};
  const expected={account:desktop.accountId,tab:desktop.id,width:1920,height:1080,scale:1,
    desktopNative:true,desktopEncoding:desktopFrameEncoding};
  expect(workbenchProjectionView(desktop,993,559,1.25)).toEqual(expected);
  expect(workbenchProjectionView(desktop,420,880,2)).toEqual(expected);
  expect(workbenchProjectionView({accountId:"browser",id:"page"},993,559,1.25))
    .toEqual({account:"browser",tab:"page",width:993,height:559,scale:1.25});
});

test("desktop viewport keeps the last frame through transient layout and page-cache states", () => {
  const source=readFileSync(join(import.meta.dir,"../src/components/BrowserWorkbench.tsx"),"utf8");
  expect(source).toContain("if (!width || !height || document.hidden) return;");
  expect(source).toContain("painter?.close(); painter=undefined;");
  expect(source).not.toContain('const next=width && height && !document.hidden ? [width,height,scale].join("/") : "";');
  expect(source).not.toContain('const suspend=()=>{ key=""; painter?.close(); link.hide(); };');
});

test("desktop zoom fits and resizes without changing source pixels", () => {
  const canvas={width:1920,height:1080,style:{}} as HTMLCanvasElement;
  fitChromeFrame(canvas,993,559);
  expect(parseFloat(canvas.style.width)).toBeCloseTo(993);
  expect(parseFloat(canvas.style.height)).toBeCloseTo(558.5625);
  for (const zoom of [100,125,150] as const) {
    for (const width of [993,480]) {
      fitChromeFrame(canvas,width,559,zoom);
      expect(canvas.style.width).toBe(`${1920*zoom/100}px`);
      expect(canvas.style.height).toBe(`${1080*zoom/100}px`);
    }
  }
  fitChromeFrame(canvas,1280,540,"fit");
  expect(canvas.style).toEqual({width:"960px",height:"540px"});
  expect([canvas.width,canvas.height]).toEqual([1920,1080]);
});

test("desktop painter preserves incoming pixels and uses the current zoom across source resizes", async () => {
  const original=Object.getOwnPropertyDescriptor(globalThis,"createImageBitmap");
  let source={width:1920,height:1080}, zoom:DesktopZoom="fit";
  const draws:unknown[][]=[];
  const canvas={width:300,height:150,style:{},parentElement:{clientWidth:993,clientHeight:559},
    getContext:()=>({drawImage(...args:unknown[]){draws.push(args);}})} as unknown as HTMLCanvasElement;
  const bitmap=()=>Promise.resolve({...source,close(){}});
  Object.defineProperty(globalThis,"createImageBitmap",{configurable:true,value:bitmap});
  const painter=displayChromeFrame(canvas,993,559,()=>{},()=>{throw Error("decode failed");},()=>zoom);
  const frame=()=>new Promise<void>(painted=>painter.receive(new Uint8Array(1),()=>{},painted));
  try {
    await frame();
    expect([canvas.width,canvas.height]).toEqual([1920,1080]);
    expect(parseFloat(canvas.style.width)).toBeCloseTo(993);
    source={width:2560,height:1440};
    zoom=125;
    await frame();
    expect([canvas.width,canvas.height]).toEqual([2560,1440]);
    expect(canvas.style).toEqual({width:"3200px",height:"1800px"});
    expect(draws).toEqual([[expect.objectContaining({width:1920,height:1080}),0,0],
      [expect.objectContaining({width:2560,height:1440}),0,0]]);
  } finally {
    painter.close();
    if (original) Object.defineProperty(globalThis,"createImageBitmap",original);
    else Reflect.deleteProperty(globalThis,"createImageBitmap");
  }
});

test("desktop draws raw BGRX without detaching its baseline and falls back on unsupported browsers", async () => {
  const globals = ["VideoFrame","createImageBitmap"] as const;
  const initial = globals.map(name=>Object.getOwnPropertyDescriptor(globalThis,name));
  const packed = new Uint8Array(4+54+8);
  const bytes = packed.subarray(4);
  const header = new DataView(bytes.buffer,bytes.byteOffset);
  bytes.set([66,77]);
  for (const [offset,value] of [[2,62],[10,54],[14,40],[18,2],[22,-1],[34,8]]) header.setInt32(offset,value,true);
  header.setUint16(26,1,true);
  header.setUint16(28,32,true);
  bytes.set([3,2,1,0,7,6,5,255],54);
  const bitmap = bytes.slice();
  const calls:string[]=[];
  let reject=false;
  class FakeVideoFrame {
    displayWidth = 2;
    displayHeight = 1;
    constructor(data:Uint8Array,meta:VideoFrameBufferInit) {
      calls.push(meta.format);
      expect(data).toEqual(bitmap.subarray(54));
      expect([meta.codedWidth,meta.codedHeight,meta.transfer]).toEqual([2,1,undefined]);
      if (reject) throw Error("unsupported");
    }
    close() { calls.push("close"); }
  }
  const canvas={width:1,height:1,style:{},getContext:()=>({drawImage(){calls.push("draw");}})} as unknown as HTMLCanvasElement;
  Object.defineProperty(globalThis,"VideoFrame",{configurable:true,value:FakeVideoFrame});
  Object.defineProperty(globalThis,"createImageBitmap",{configurable:true,value:async()=>{
    calls.push("decode");
    return {width:2,height:1,close(){calls.push("close");}};
  }});
  try {
    for (const desktop of [true,false,true]) {
      const painter=displayChromeFrame(canvas,800,400,()=>{},()=>{throw Error("paint failed");},desktop?()=>"fit":undefined);
      await new Promise<void>(painted=>painter.receive(bytes,()=>calls.push("ack"),painted));
      painter.close();
      expect(bytes).toEqual(bitmap);
      expect([canvas.width,canvas.height]).toEqual([2,1]);
      reject=true;
    }
    expect(calls).toEqual(["ack","BGRX","draw","close","ack","decode","draw","close",
      "ack","BGRX","decode","draw","close"]);
  } finally {
    globals.forEach((name,i)=>{ const old=initial[i]; if (old) Object.defineProperty(globalThis,name,old); else Reflect.deleteProperty(globalThis,name); });
  }
});

test("only the desktop toolbar offers localized fit and fixed zoom levels", () => {
  const render=(locale:"en-US"|"zh-CN",zoom:"fit"|125)=>renderToStaticMarkup(
    <LocaleContext.Provider value={locale}><DesktopZoomControl zoom={zoom} onZoom={()=>{}}/></LocaleContext.Provider>);
  const zh=render("zh-CN","fit"), en=render("en-US",125);
  expect(zh).toContain('aria-label="桌面缩放"');
  expect(zh).toMatch(/<option[^>]*selected[^>]*>适应窗口<\/option>/);
  expect(en).toContain('aria-label="Desktop zoom"');
  expect(en).toContain("Fit to window");
  expect(en).toMatch(/<option[^>]*selected[^>]*>125%<\/option>/);
  for (const value of [100,125,150]) expect(en).toContain(`>${value}%</option>`);
  const source=readFileSync(join(import.meta.dir,"../src/components/BrowserWorkbench.tsx"),"utf8");
  const control=source.indexOf("<DesktopZoomControl ");
  expect(control).toBeGreaterThan(source.indexOf('className="browser-omnibox desktop-origin"'));
  expect(control).toBeLessThan(source.indexOf('<form className="browser-toolbar"'));
  expect(source).toContain('active?.desktop ? desktopZooms[activePath] ?? "fit" : "fit"');
});

test("scrolled desktop input uses the zoomed canvas bounds and keeps focus from scrolling", () => {
  const page=Object.assign(new EventTarget(),{defaultView:new EventTarget(),hidden:false});
  const offsets={left:1450,top:710};
  const canvas=Object.assign(new EventTarget(),{
    ownerDocument:page,width:1920,height:1080,style:{} as CSSStyleDeclaration,
    getBoundingClientRect:()=>({left:100-offsets.left,top:50-offsets.top,
      width:parseFloat(canvas.style.width),height:parseFloat(canvas.style.height)}),
  });
  const keyboard=Object.assign(new EventTarget(),{value:"",focus(options?:FocusOptions) {
    if (!options?.preventScroll) offsets.left=offsets.top=0;
  }});
  const events:unknown[]=[];
  const image=canvas as unknown as HTMLCanvasElement;
  fitChromeFrame(image,950,640,125);
  const stop=bindDesktopEvents(image,keyboard as unknown as HTMLTextAreaElement,event=>events.push(event));
  try {
    // 2400 x 1350 image scrolled to its bottom right. Click the last visible pixel.
    canvas.dispatchEvent(Object.assign(new Event("pointerdown"),{
      clientX:1049,clientY:689,button:0,buttons:1,isPrimary:true}));
    expect(events[0]).toMatchObject({action:"down",normalized:true,x:2399/2400,y:1349/1350});
    expect(offsets).toEqual({left:1450,top:710});
  } finally { stop(); }
  const css=readFileSync(join(import.meta.dir,"../src/components/browser-workbench.css"),"utf8");
  expect(css).toMatch(/\.browser-desktop-scroll\s*\{[^}]*overflow: auto/);
  expect(css).toMatch(/\.browser-desktop-scroll canvas\s*\{[^}]*position: static; flex: none/);
});

test("desktop input clears only the target warning on a successful press or text", async () => {
  const link={epoch:1,displayGeneration:4};
  const target="请点击虚拟显示器内支持输入的窗口后重试";
  let notice:DesktopInputNotice|undefined;
  let failure="";
  const input=desktopInputStatus("display",link,async () => {
    if (failure) throw Error(failure);
  }, value=>{notice=value;});
  const shown=()=>visibleDesktopInputError(notice,"display",link);
  for (const event of [{type:"mouse",action:"down"},{type:"key",action:"down"},{type:"text"},{type:"clipboard",action:"paste"}]) {
    failure=target;
    await input.send({type:"mouse",action:"down"});
    expect(shown()).toBe(target);
    failure="";
    for(const other of [{type:"mouse",action:"move"},{type:"mouse",action:"up"},{type:"mouse",action:"wheel"},{type:"key",action:"up"}]) {
      await input.send(other);
      expect(shown()).toBe(target);
    }
    await input.send(event);
    expect(shown()).toBe("");
  }
  failure="浏览器操作未完成";
  await input.send({type:"key",action:"down"});
  failure=target;
  await input.send({type:"mouse",action:"down"});
  failure="";
  await input.send({type:"mouse",action:"down"});
  expect(shown()).toBe("浏览器操作未完成");
  input.close();
});

test("desktop input drops late replies after leaving a view or changing connection generation", async () => {
  const link={epoch:1,displayGeneration:4};
  let notice:DesktopInputNotice|undefined;
  const publish=(value:DesktopInputNotice|undefined)=>{notice=value;};
  const shown=()=>visibleDesktopInputError(notice,"display",link);
  const target="请点击虚拟显示器内支持输入的窗口后重试";
  const click={type:"mouse",action:"down"};
  const queue:Array<ReturnType<typeof Promise.withResolvers<void>>>=[];
  const input=desktopInputStatus("display",link,()=>{
    const request=Promise.withResolvers<void>();
    queue.push(request);
    return request.promise;
  },publish);
  const stale=input.send(click);
  const recovered=input.send(click);
  queue[1]!.resolve();
  queue[0]!.reject(Error(target));
  await Promise.all([stale,recovered]);
  expect(shown()).toBe("");
  const oldSuccess=input.send(click);
  const failed=input.send(click);
  queue[3]!.reject(Error(target));
  queue[2]!.resolve();
  await Promise.all([failed,oldSuccess]);
  expect(shown()).toBe(target);
  expect(visibleDesktopInputError(notice,"other",link)).toBe("");
  expect(visibleDesktopInputError(notice,"display",{...link})).toBe("");
  const oldView=input.send(click);
  const prior=notice;
  link.displayGeneration++;
  expect(shown()).toBe("");
  queue[4]!.reject(Error("old view"));
  await oldView;
  expect(notice).toBe(prior);
  const oldSocket=input.send(click);
  link.epoch++;
  queue[5]!.reject(Error("old connection"));
  await oldSocket;
  expect(notice).toBe(prior);
  expect(shown()).toBe("");
  const unmounted=input.send(click);
  input.close();
  const next=desktopInputStatus("other",link,async()=>{throw Error("other error");},publish);
  await next.send(click);
  queue[6]!.reject(Error("unmounted"));
  await unmounted;
  expect(visibleDesktopInputError(notice,"other",link)).toBe("other error");
  next.close();
  expect(notice).toBeUndefined();
});

function desktopEventFixture() {
  let pending:FrameRequestCallback|undefined;
  const win = Object.assign(new EventTarget(),{
    requestAnimationFrame(callback:FrameRequestCallback){pending=callback;return 1;},
    cancelAnimationFrame(){pending=undefined;},
  });
  const page = Object.assign(new EventTarget(), {defaultView:win,hidden:false,activeElement:null as EventTarget|null});
  const canvas = Object.assign(new EventTarget(), {
    ownerDocument:page, getBoundingClientRect:()=>({left:10,top:40,width:400,height:200}),
  });
  const keyboard = Object.assign(new EventTarget(), {value:"",
    focus(){page.activeElement=this;},blur(){page.activeElement=null;}});
  const forwarded:any[]=[];
  const stop = bindDesktopEvents(canvas as unknown as HTMLCanvasElement,keyboard as unknown as HTMLTextAreaElement,
    value=>forwarded.push(value));
  const pointer=(type:string,x=110,y=140,button=type==="pointermove"?-1:0,buttons=type==="pointerdown"?1:0) =>
    canvas.dispatchEvent(Object.assign(new Event(type),{
      clientX:x,clientY:y,isPrimary:true,button,buttons,deltaX:0,deltaY:1}));
  const key=(type:string) => keyboard.dispatchEvent(Object.assign(new Event(type),{key:"Shift",code:"ShiftLeft",keyCode:16}));
  const paint=()=>{const callback=pending;pending=undefined;callback?.(0);};
  return {win,page,keyboard,forwarded,stop,pointer,key,paint};
}

test("desktop fast drags deliver the final queued move before button release", () => {
  const {pointer,forwarded,paint,stop}=desktopEventFixture();
  try {
    pointer("pointerdown");
    pointer("pointermove",210,80,-1,1);
    pointer("pointermove",310,90,-1,1);
    pointer("pointerup",310,90);
    paint();
    expect(forwarded.map(({action,x,y,buttons})=>[action,x,y,buttons])).toEqual([
      ["down",0.25,0.5,1],["move",0.75,0.25,1],["up",0.75,0.25,0],
    ]);
    // Returning to the press point before the animation frame must not
    // overwrite the last real movement with the button-up coordinates.
    pointer("pointerdown");
    pointer("pointermove",210,80,-1,1);
    pointer("pointerup");
    expect(forwarded.slice(3).map(({action,x,y})=>[action,x,y])).toEqual([
      ["down",0.25,0.5],["move",0.5,0.2],["up",0.25,0.5],
    ]);
    pointer("pointerdown");
    pointer("pointermove",110,140,2,3);
    pointer("pointermove",210,80,-1,3);
    pointer("pointermove",310,90,0,2);
    pointer("pointerup",310,90,2);
    paint();
    expect(forwarded.slice(6).map(({action,buttons})=>[action,buttons])).toEqual([
      ["down",1],["down",3],["move",3],["up",2],["up",0],
    ]);
  } finally { stop(); }
});

test("desktop drag exit flushes only the last in-bounds move and releases once", () => {
  for (const exit of ["pointerleave","pointermove","pointerup","pointercancel"]) {
    const {pointer,forwarded,paint,stop}=desktopEventFixture();
    try {
      pointer("pointerdown");
      pointer("pointermove",310,90,-1,1);
      pointer(exit,610,350);
      pointer("pointerleave",610,350);
      pointer("pointerup",610,350);
      paint();
      expect(forwarded.map(({action,x,y,buttons})=>[action,x,y,buttons])).toEqual([
        ["down",0.25,0.5,1],["move",0.75,0.25,1],["up",0.75,0.25,0],
      ]);
      pointer("pointerenter");
      pointer("pointerleave",610,350);
      paint();
      expect(forwarded).toHaveLength(3);
    } finally { stop(); }
  }
});

test("desktop canvas forwards local events only inside and releases held input on exit", () => {
  const {win,page,keyboard,forwarded,stop,pointer,key,paint}=desktopEventFixture();
  key("keydown");
  pointer("pointermove",8,140);
  expect(forwarded).toHaveLength(0);
  pointer("pointerenter");
  pointer("pointermove",310,90);
  paint();
  expect(forwarded[0]).toMatchObject({type:"mouse",action:"move",normalized:true,x:0.75,y:0.25});
  expect(page.activeElement).toBe(keyboard);
  pointer("wheel");
  pointer("pointerdown");
  key("keydown");
  keyboard.value = "text";
  keyboard.dispatchEvent(new Event("input"));
  expect(forwarded.slice(1).map(event=>event.action??event.text)).toEqual(["wheel","down","down","text"]);
  pointer("pointermove");
  pointer("pointerleave");
  paint();
  expect(forwarded.slice(5)).toMatchObject([{type:"mouse",action:"up",buttons:0},{type:"key",action:"up",keyCode:16}]);
  expect(page.activeElement).toBeNull();
  key("keyup");
  key("keydown");
  pointer("pointerup");
  keyboard.value = "outside";
  keyboard.dispatchEvent(new Event("input"));
  expect(forwarded).toHaveLength(7);
  pointer("pointerenter");
  pointer("pointerdown");
  win.dispatchEvent(new Event("blur"));
  expect(forwarded.slice(-2).map(event=>event.action)).toEqual(["down","up"]);
  // For a chord, only the first press and final release use down/up.
  // Intermediate button changes arrive on pointermove.
  pointer("pointerenter");
  pointer("pointerdown");
  pointer("pointermove",120,135,2,3);
  pointer("pointermove",135,145,0,2);
  pointer("pointerleave");
  paint();
  expect(forwarded.slice(9).map(({action,button,buttons})=>[action,button,buttons])).toEqual([
    ["down","left",1],["down","right",3],["up","left",2],["up","right",0],
  ]);
  pointer("pointerenter",110,140,-1,1);
  paint();
  expect(forwarded.at(-1)).toMatchObject({action:"move",buttons:0});
  // Some desktop WebViews report button=0 even on a plain mouse move.
  // The destination must be known before a key arrives in the same frame.
  pointer("pointermove",210,80,0,0);
  key("keydown");
  expect(forwarded.slice(14)).toMatchObject([
    {action:"move",x:0.5,y:0.2,buttons:0},{type:"key",action:"down"},
  ]);
  key("keyup");
  pointer("pointermove",310,90);
  keyboard.value="x";
  keyboard.dispatchEvent(new Event("input"));
  expect(forwarded.slice(-2)).toMatchObject([{action:"move",x:0.75,y:0.25},{type:"text",text:"x"}]);
  paint();
  pointer("pointerleave");
  stop();
  pointer("pointerenter");
  pointer("pointerdown");
  expect(forwarded).toHaveLength(19);
});
