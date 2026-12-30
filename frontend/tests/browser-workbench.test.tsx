import { expect, test } from "bun:test";
import { bindDesktopEvents } from "../src/components/desktop-events";
import { ApiError } from "../src/api";
import { desktopFailure, desktopInputStatus, visibleDesktopInputError, type DesktopInputNotice } from "../src/components/BrowserWorkbench";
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

test("desktop canvas forwards local events only inside and releases held input on exit", () => {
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
  key("keydown");
  pointer("pointermove",8,140);
  expect(forwarded).toHaveLength(0);
  pointer("pointerenter");
  pointer("pointermove",310,90);
  pending?.(0);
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
  pending?.(0);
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
  pending?.(0);
  expect(forwarded.slice(9).map(({action,button,buttons})=>[action,button,buttons])).toEqual([
    ["down","left",1],["down","right",3],["up","left",2],["up","right",0],
  ]);
  pointer("pointerenter",110,140,-1,1);
  pending?.(0);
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
  pending?.(0);
  pointer("pointerleave");
  stop();
  pointer("pointerenter");
  pointer("pointerdown");
  expect(forwarded).toHaveLength(19);
});
