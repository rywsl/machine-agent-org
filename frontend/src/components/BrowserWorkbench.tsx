import { tr } from "../translations";
import { t } from "../i18n";
import { documentLocale, useLocale } from "../locale";
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { WorkbenchConnection, browserTabTitle, verificationLabel, workbenchError, type ControlOffer, type BrowserDialog, type Snapshot, type Tab, type Status, type DesktopDisplay } from "./workbench-connection";
import { api, ApiError } from "../api";
import { bindDesktopEvents } from "./desktop-events";
import { desktopFrameEncoding } from "../../../backend/src/desktop-frame";
import { chromeFramePoint, desktopZoomOptions, displayChromeFrame, fitChromeFrame, type DesktopZoom } from "./chrome-projection";
import { AskForemanButton } from "./ReferenceChipBar";
import type { ContextReference } from "../types";
import { LoadingIndicator } from "./LoadingIndicator";
import "./browser-workbench.css";

const message = (reason: unknown) => reason instanceof Error ? reason.message : tr(documentLocale(), "操作未完成");
export type DesktopFailure = {code?: string; message: string; diagnostic?: string; displayKey?: string; displayRevision?: string; desiredExcluded?: boolean};
export function desktopFailure(reason: unknown, locale: ReturnType<typeof useLocale>): DesktopFailure {
  const payload = reason instanceof ApiError && reason.payload && typeof reason.payload === "object" && !Array.isArray(reason.payload)
    ? reason.payload as Record<string, unknown> : undefined;
  const code = typeof payload?.code === "string" ? payload.code : undefined;
  const diagnosticValue = payload?.diagnostic;
  const diagnosticHostError = diagnosticValue && typeof diagnosticValue === "object" && !Array.isArray(diagnosticValue)
    && typeof (diagnosticValue as Record<string, unknown>).hostError === "string"
    ? (diagnosticValue as Record<string, unknown>).hostError
    : typeof payload?.hostError === "string" ? payload.hostError
      : typeof diagnosticValue === "string" ? diagnosticValue : undefined;
  const diagnostic = diagnosticHostError
    ? `Host: ${String(diagnosticHostError).slice(0, 256)}` : undefined;
  const displayKey = typeof payload?.displayKey === "string" ? payload.displayKey : undefined;
  const displayRevision = typeof payload?.displayRevision === "string" ? payload.displayRevision : undefined;
  const desiredExcluded = typeof payload?.desiredExcluded === "boolean" ? payload.desiredExcluded : undefined;
  const displayScope = {
    ...(displayKey ? {displayKey} : {}),
    ...(displayRevision ? {displayRevision} : {}),
    ...(desiredExcluded !== undefined ? {desiredExcluded} : {}),
  };
  if (code === "MACHINE_RUNTIME_LIFECYCLE_REQUIRED") return {code, message: tr(locale, "桌面 Machine 生命周期未就绪，请先登记并启用 desktop Machine 后重试"), ...displayScope};
  if (code === "CROSSDESK_RELEASE_INVALID") return {code, message: tr(locale, "桌面组件发行清单或签名无效，请检查受信发行配置后重试"), ...displayScope};
  if (code === "CROSSDESK_DEVICE_INVALID" || code === "CROSSDESK_DEVICE_REGISTRATION_FAILED" || code === "CROSSDESK_DEVICE_NOT_FOUND"
    || code === "CROSSDESK_DEVICE_HEARTBEAT_FAILED" || code === "CROSSDESK_MACHINE_BINDING_CONFLICT") {
    return {code, message: tr(locale, "桌面设备登记或 Machine 绑定失败，请检查设备配置后重试"), ...displayScope};
  }
  return {code, message: payload && typeof payload.error === "string" ? payload.error : message(reason), diagnostic, ...displayScope};
}
export const BrowserNavigation = createContext<(authorizationId?: string) => void>(() => {});
export function MonitorIcon() { return <span aria-hidden="true" className="browser-monitor-icon" />; }
export function DesktopIcon() {
  return <svg aria-hidden="true" className="desktop-workstation-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
    <rect x="3" y="3" width="18" height="12" rx="2" />
    <path d="M12 15v5M7 21h10" />
  </svg>;
}
export function BrowserActionIcon({kind}: {kind: "open" | "confirm"}) {
  return <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <path d={kind === "confirm" ? "M4 12l5 5L20 6" : "M14 3h7v7M21 3L11 13M10 4H5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h13a2 2 0 0 0 2-2v-5"} />
  </svg>;
}
function DisplayPreview({display, large, broken, onError, refreshToken}:{display:DesktopDisplay; large?:boolean; broken:boolean; onError:()=>void; refreshToken?:string}) {
  const [src,setSrc] = useState<string>();
  const currentUrl = useRef<string | undefined>(undefined);
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  useEffect(() => {
    if (!display.previewUrl || broken) {
      const previous = currentUrl.current;
      currentUrl.current = undefined;
      setSrc(undefined);
      if (previous) URL.revokeObjectURL(previous);
      return;
    }
    const controller = new AbortController();
    let cancelled = false;
    // Keep the last successfully decoded frame visible while the next frame is
    // fetched. Clearing src here makes the 500 ms refresh look like a blink.
    void fetch(display.previewUrl, {cache:"no-store", signal:controller.signal})
      .then(response => {
        if (!response.ok) throw new Error(`preview_${response.status}`);
        return response.blob();
      })
      .then(blob => {
        if (cancelled) return;
        const next = URL.createObjectURL(blob);
        const previous = currentUrl.current;
        currentUrl.current = next;
        setSrc(next);
        if (previous && previous !== next) URL.revokeObjectURL(previous);
      })
      .catch(error => {
        if (!cancelled && !(error instanceof DOMException && error.name === "AbortError")) onErrorRef.current();
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [display.previewUrl, broken, refreshToken]);
  useEffect(() => () => {
    const previous = currentUrl.current;
    currentUrl.current = undefined;
    if (previous) URL.revokeObjectURL(previous);
  }, []);
  if (!display.previewUrl || broken || !src) return <DesktopIcon/>;
  return <img src={src} alt={large ? display.label : ""} loading={large ? "eager" : "lazy"} onError={onError}/>;
}

type DisplayInventoryCache = {
  revision: string;
  displays: DesktopDisplay[];
  canCreateVirtualDisplay: boolean;
  at: number;
  generation: number;
};
let displayInventoryCache: DisplayInventoryCache | undefined;
const DISPLAY_INVENTORY_CACHE_TTL_MS = 10_000;
let displayInventoryGeneration = 0;
function invalidateDisplayInventoryCache() {
  displayInventoryGeneration += 1;
  displayInventoryCache = undefined;
}

function useWorkbench(workspace:boolean, authorization?:string, onFinished?:()=>void) {
  const [link] = useState(() => new WorkbenchConnection());
  const [snapshot,setSnapshot] = useState<Snapshot>();
  const [error,setError] = useState("");
  const [network,setNetwork] = useState("");
  useEffect(() => link.connect(workspace,authorization,setSnapshot,setNetwork,onFinished),[link,workspace,authorization,onFinished]);
  return {link,snapshot,status:snapshot?.status,error,setError,network};
}
export function useBrowserPreferences() { return useWorkbench(false); }
export const BrowserPreferences = createContext<ReturnType<typeof useBrowserPreferences> | null>(null);
export function BrowserSettings() {
  const connection=useContext(BrowserPreferences);
  return connection && <><BrowserSettingControl connection={connection}/><DesktopSetting connection={connection}/></>;
}
function DesktopSetting({connection}:{connection:ReturnType<typeof useWorkbench>}) {
  const locale = useLocale();
  const [busy,setBusy] = useState(false);
  const [failure,setFailure] = useState<DesktopFailure>();
  const [displays,setDisplays] = useState<DesktopDisplay[]>([]);
  const [displayRevision,setDisplayRevision] = useState<string>();
  const [selectedDisplay,setSelectedDisplay] = useState<string>();
  const [canCreateVirtualDisplay,setCanCreateVirtualDisplay] = useState(false);
  const [showPhysicalDisplays,setShowPhysicalDisplays] = useState(false);
  const [previewTick,setPreviewTick] = useState(0);
  const [failedPreviews,setFailedPreviews] = useState<Set<string>>(() => new Set());
  const state = connection.status?.desktop;
  const enabled = state === "watch" || state === "paused" || state === "connecting";
  const visibleDisplays = showPhysicalDisplays ? displays : displays.filter(item => item.kind !== "physical");
  const displayLoad = useRef<Promise<void> | undefined>(undefined);
  const displayLoadAbort = useRef<AbortController | undefined>(undefined);
  const applyDisplayInventory = useCallback((value: {revision:string; displays:DesktopDisplay[]; canCreateVirtualDisplay?:boolean}) => {
    const nextDisplays = Array.isArray(value.displays) ? value.displays : [];
    const previousRevision = displayInventoryCache?.revision;
    const nextCanCreateVirtualDisplay = value.canCreateVirtualDisplay === undefined
      ? displayInventoryCache?.canCreateVirtualDisplay ?? false : value.canCreateVirtualDisplay === true;
    displayInventoryCache = {
      revision: typeof value.revision === "string" ? value.revision : "",
      displays: nextDisplays,
      canCreateVirtualDisplay: nextCanCreateVirtualDisplay,
      at: Date.now(),
      generation: displayInventoryGeneration,
    };
    setDisplays(nextDisplays);
    setCanCreateVirtualDisplay(nextCanCreateVirtualDisplay);
    setDisplayRevision(typeof value.revision === "string" && value.revision.length > 0 ? value.revision : undefined);
    setSelectedDisplay(current => current && nextDisplays.some(item => item.key === current) ? current : nextDisplays[0]?.key);
    setFailedPreviews(current => {
      const keys = new Set(nextDisplays.map(item => item.key));
      if (previousRevision !== displayInventoryCache?.revision) return new Set();
      return new Set([...current].filter(key => keys.has(key)));
    });
  }, []);
  const loadDisplays = useCallback(async () => {
    // Legacy cache guard: if (displayInventoryCache && Date.now() - displayInventoryCache.at <= DISPLAY_INVENTORY_CACHE_TTL_MS)
    if (displayInventoryCache && displayInventoryCache.generation === displayInventoryGeneration
      && Date.now() - displayInventoryCache.at <= DISPLAY_INVENTORY_CACHE_TTL_MS) {
      applyDisplayInventory(displayInventoryCache);
    }
    if (displayLoad.current) return displayLoad.current;
    const generation = displayInventoryGeneration;
    const controller = new AbortController();
    displayLoadAbort.current = controller;
    const request = (async () => {
      try {
        const value = await api<{revision:string; displays:DesktopDisplay[]; canCreateVirtualDisplay?:boolean}>("/api/v1/browser/desktop/displays", {signal:controller.signal});
        if (generation !== displayInventoryGeneration || controller.signal.aborted) return;
        const nextDisplays = Array.isArray(value.displays) ? value.displays : [];
        applyDisplayInventory(value);
      } catch (error) {
        if (!(error instanceof DOMException && error.name === "AbortError")) setFailure(desktopFailure(error,locale));
      }
    })();
    const pending = request.finally(() => {
      if (displayLoad.current === pending) displayLoad.current = undefined;
      if (displayLoadAbort.current === controller) displayLoadAbort.current = undefined;
    });
    displayLoad.current = pending;
    return pending;
  }, [applyDisplayInventory,locale]);
  useEffect(() => () => {
    displayLoadAbort.current?.abort();
    displayLoadAbort.current = undefined;
    displayLoad.current = undefined;
  }, []);
  useEffect(() => {
    if (state === "watch" || state === "paused") void loadDisplays();
  }, [state,loadDisplays]);
  useEffect(() => {
    if (selectedDisplay && visibleDisplays.some(item => item.key === selectedDisplay)) return;
    setSelectedDisplay(visibleDisplays[0]?.key);
  }, [displays,showPhysicalDisplays,selectedDisplay]);
  useEffect(() => {
    if (!enabled || !selectedDisplay) return;
    const timer = window.setInterval(() => setPreviewTick(Date.now()), 500);
    return () => window.clearInterval(timer);
  }, [enabled, selectedDisplay]);
  const toggle = async (next = !enabled) => {
    setBusy(true);
    setFailure(undefined);
    try {
      await api("/api/v1/browser/desktop",{method:"POST", headers:{"Content-Type":"application/json"},
        body: JSON.stringify({enabled:next})});
      if (next) {
        invalidateDisplayInventoryCache();
        void loadDisplays();
      } else {
        invalidateDisplayInventoryCache();
        displayLoadAbort.current?.abort();
        displayLoadAbort.current = undefined;
        displayLoad.current = undefined;
        setDisplays([]); setDisplayRevision(undefined); setSelectedDisplay(undefined); setShowPhysicalDisplays(false);
        setFailedPreviews(new Set());
      }
    } catch (error) {
      // Creation can reach the VDD broker before Windows finishes enumerating
      // the new monitor. Refresh the inventory so a successful partial create
      // is visible instead of leaving the page on a stale 409 state.
      setFailure(desktopFailure(error,locale));
      void loadDisplays();
    }
    finally { setBusy(false); }
  };
  const updateExclusion = async (display:DesktopDisplay) => {
    setBusy(true);
    setFailure(undefined);
    const desiredExcluded = !display.excluded;
    let revision = displayRevision;
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const value = await api<{revision:string; displays:DesktopDisplay[]}>("/api/v1/browser/desktop/exclusions",{
            method:"POST", headers:{"Content-Type":"application/json"},
            body:JSON.stringify({revision,key:display.key,excluded:desiredExcluded}),
          });
          applyDisplayInventory(value);
          setDisplayRevision(typeof value.revision === "string" && value.revision.length > 0 ? value.revision : revision);
          return;
        } catch (error) {
          const payload = error instanceof ApiError && error.payload && typeof error.payload === "object" && !Array.isArray(error.payload)
            ? error.payload as Record<string, unknown> : undefined;
          const nextRevision = typeof payload?.revision === "string" && payload.revision.length > 0 ? payload.revision : undefined;
          const nextDisplays = Array.isArray(payload?.displays) ? payload.displays as DesktopDisplay[] : undefined;
          // A failed authorization may still carry the Host's newest inventory.
          // Paint it immediately so the card does not stay on a dead revision
          // while the error banner is waiting for the user to retry.
          if (nextRevision && nextDisplays) {
            applyDisplayInventory({revision:nextRevision,displays:nextDisplays});
            revision = nextRevision;
          }
          if (attempt !== 0 || payload?.code !== "CROSSDESK_DISPLAY_REVISION_STALE" || !nextRevision
            || !nextDisplays?.some(item => item && item.key === display.key)) throw error;
        }
      }
    } catch (error) {
      const failure = desktopFailure(error,locale);
      // Keep the failed display attached to the error even when the server's
      // stale-revision response omits displayKey and desiredExcluded. This
      // keeps Retry scoped to the clicked display instead of restarting the
      // whole desktop host.
      setFailure({
        ...failure,
        displayKey: failure.displayKey ?? display.key,
        ...(failure.displayRevision || revision ? {displayRevision: failure.displayRevision ?? revision} : {}),
        desiredExcluded: failure.desiredExcluded ?? desiredExcluded,
      });
    }
    finally { setBusy(false); }
  };
  const retry = async () => {
    setBusy(true);
    setFailure(undefined);
    try {
      await api("/api/v1/browser/desktop",{method:"POST", headers:{"Content-Type":"application/json"},body:JSON.stringify({enabled:true})});
      void loadDisplays();
    } catch (error) { setFailure(desktopFailure(error,locale)); }
    finally { setBusy(false); }
  };
  const retryDisplay = async (failed:DesktopFailure) => {
    if (!failed.displayKey || !failed.displayRevision || failed.desiredExcluded === undefined) return retry();
    setBusy(true);
    setFailure(undefined);
    let revision = failed.displayRevision;
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const value = await api<{revision:string; displays:DesktopDisplay[]}>("/api/v1/browser/desktop/exclusions",{
            method:"POST", headers:{"Content-Type":"application/json"},
            body:JSON.stringify({revision,key:failed.displayKey,excluded:failed.desiredExcluded}),
          });
          applyDisplayInventory(value);
          setDisplayRevision(typeof value.revision === "string" && value.revision.length > 0 ? value.revision : revision);
          return;
        } catch (error) {
          const payload = error instanceof ApiError && error.payload && typeof error.payload === "object" && !Array.isArray(error.payload)
            ? error.payload as Record<string, unknown> : undefined;
          const nextRevision = typeof payload?.revision === "string" && payload.revision.length > 0 ? payload.revision : undefined;
          const nextDisplays = Array.isArray(payload?.displays) ? payload.displays as DesktopDisplay[] : undefined;
          if (nextRevision && nextDisplays) {
            applyDisplayInventory({revision:nextRevision,displays:nextDisplays});
            revision = nextRevision;
          }
          if (attempt !== 0 || payload?.code !== "CROSSDESK_DISPLAY_REVISION_STALE" || !nextRevision
            || !nextDisplays?.some(item => item && item.key === failed.displayKey)) throw error;
        }
      }
    } catch (error) { setFailure(desktopFailure(error,locale)); }
    finally { setBusy(false); }
  };
  const createVirtualDisplay = async () => {
    setBusy(true);
    setFailure(undefined);
    try {
      const value = await api<{revision:string; displays:DesktopDisplay[]; canCreateVirtualDisplay?:boolean}>("/api/v1/browser/desktop/virtual-displays", {
        method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify({width:1920,height:1080}),
      });
      applyDisplayInventory(value);
      setSelectedDisplay(current => current && value.displays.some(item => item.key === current) ? current : value.displays.find(item => item.kind === "virtual")?.key ?? value.displays[0]?.key);
    } catch (error) { setFailure(desktopFailure(error,locale)); }
    finally { setBusy(false); }
  };
  const destroyVirtualDisplay = async (display:DesktopDisplay) => {
    if (display.kind !== "virtual" || !displayRevision) return;
    setBusy(true);
    setFailure(undefined);
    try {
      const value = await api<{revision:string; displays:DesktopDisplay[]}>(
        `/api/v1/browser/desktop/virtual-displays/${encodeURIComponent(display.key)}?revision=${encodeURIComponent(displayRevision)}`,
        {method:"DELETE"},
      );
      applyDisplayInventory(value);
      setSelectedDisplay(current => current && value.displays.some(item => item.key === current)
        ? current : value.displays.find(item => item.kind === "virtual")?.key ?? value.displays[0]?.key);
    } catch (error) { setFailure(desktopFailure(error,locale)); }
    finally { setBusy(false); }
  };
  if (!state) return null;
  const currentFailure = failure || (state === "failed" ? {message:tr(locale,"桌面连接未完成，请检查本机授权和组件来源")} : undefined);
  const selected = visibleDisplays.find(item => item.key === selectedDisplay);
  const liveSelected = selected && selected.previewUrl ? {
    ...selected,
    previewUrl: `${selected.previewUrl}${selected.previewUrl.includes("?") ? "&" : "?"}revision=${encodeURIComponent(displayRevision ?? "")}&frame=${previewTick}`,
  } : selected;
  const markPreviewFailed = useCallback((key:string) => setFailedPreviews(current => current.has(key) ? current : new Set(current).add(key)), []);
  const physicalDisplayCount = displays.filter(item => item.kind === "physical").length;
  return <div className="desktop-setting">
    <div className="browser-setting">
      <span className="browser-setting-icon"><DesktopIcon/></span>
      <div><strong>{tr(locale,"本机桌面控制")}</strong><small role="status">
        {currentFailure ? currentFailure.message
          : state === "connecting" ? tr(locale,"正在启动桌面 Host")
          : enabled ? tr(locale,"桌面控制已开启。MAO Web 可预览显示器，只有允许 MCU 使用的显示器才会提供给 Agent")
          : tr(locale,"开启后可在 MAO Web 预览显示器，并管理 MCU 可使用的显示器范围")}
        {currentFailure?.code && <small className="desktop-setting-diagnostic" role="alert">{t(locale,"traceErrorCode")}: {currentFailure.code}</small>}
        {currentFailure?.diagnostic && <small className="desktop-setting-diagnostic" role="alert">{currentFailure.diagnostic}</small>}
      </small></div>
      {currentFailure && <button className="secondary-button" type="button" disabled={busy}
        onClick={()=>void (currentFailure.displayKey ? retryDisplay(currentFailure) : retry())}>{t(locale,"recycleRetry")}</button>}
      <button className="browser-switch" type="button" role="switch" disabled={busy} aria-checked={enabled}
        aria-label={tr(locale, enabled ? "关闭桌面控制" : "开启桌面控制")} onClick={()=>void toggle()}><span/></button>
    </div>
    {enabled && <section className="desktop-display-permissions" aria-label={tr(locale,"MCU 可用显示器") }>
      <div className="desktop-display-heading"><div><strong>{tr(locale,"MCU 可用显示器")}</strong><small>{tr(locale,"MAO Web 仍可预览所有显示器。只有允许 MCU 使用的显示器，才会作为独立 desktop surface 提供给 Agent。")}</small></div>
        <div className="desktop-display-heading-actions">
          {canCreateVirtualDisplay && <button type="button" className="secondary-button desktop-display-create" disabled={busy} onClick={()=>void createVirtualDisplay()}>{tr(locale,"创建虚拟显示器")}</button>}
          {physicalDisplayCount > 0 && <button type="button" className="desktop-display-physical-toggle" disabled={busy}
            aria-pressed={showPhysicalDisplays} onClick={()=>setShowPhysicalDisplays(value => !value)}>{tr(locale,showPhysicalDisplays ? "隐藏物理显示器" : "显示物理显示器")}</button>}
          <span className="desktop-display-count">{tr(locale,"MCU 可用 {0}/{1}", displays.filter(item=>!item.excluded).length, displays.length)}</span>
        </div></div>
      {!displays.length ? <div className="desktop-display-empty" role="status">{tr(locale,"正在发现显示器，或当前没有可用显示器")}</div> : !visibleDisplays.length ? <div className="desktop-display-empty" role="status">{tr(locale,"物理显示器默认隐藏，点击显示物理显示器后查看")}</div> :
        <div className="desktop-display-layout">
          <div className="desktop-display-cards">
            {visibleDisplays.map(display => <button type="button" key={display.key} className="desktop-display-card" data-selected={selectedDisplay===display.key}
              onClick={()=>setSelectedDisplay(display.key)} disabled={busy}>
              <span className="desktop-display-thumb"><DisplayPreview display={display} broken={failedPreviews.has(display.key)} onError={()=>markPreviewFailed(display.key)} refreshToken={displayRevision}/></span>
              <span className="desktop-display-card-copy"><b>{display.label}</b><small>{display.kind === "virtual" ? tr(locale,"虚拟显示器") : tr(locale,"物理显示器")}{display.width && display.height ? ` · ${display.width}×${display.height}` : ""}</small></span>
              <span className="desktop-display-state">{display.excluded ? tr(locale,"仅 MAO 可预览") : tr(locale,"MCU 可使用")}</span>
            </button>)}
          </div>
          <div className="desktop-display-preview" aria-live="polite">
            {selected ? <><div className="desktop-display-preview-frame"><DisplayPreview display={liveSelected ?? selected} large broken={failedPreviews.has(selected.key)} onError={()=>markPreviewFailed(selected.key)} refreshToken={`${displayRevision ?? ""}:${previewTick}`}/></div>
              <strong>{selected.label}</strong><small>{tr(locale,"只读动态预览 · 约 500ms 刷新")}</small><small>{selected.excluded ? tr(locale,"MAO Web 仍可预览，当前未允许 MCU 使用") : tr(locale,"MCU 可将此显示器附加为独立 desktop surface")}</small>
              <button type="button" className={selected.excluded ? "primary-button" : "secondary-button"} disabled={busy} onClick={()=>void updateExclusion(selected)}>
                {selected.excluded ? tr(locale,"允许 MCU 使用") : tr(locale,"停止 MCU 使用")}
              </button></> : <div className="desktop-display-empty">{tr(locale,"选择一个显示器查看预览")}</div>}
            {selected?.kind === "virtual" && <button type="button" className="secondary-button desktop-display-destroy" disabled={busy}
              onClick={()=>void destroyVirtualDisplay(selected)}>{tr(locale,"关闭虚拟显示器")}</button>}
          </div>
        </div>}
    </section>}
  </div>;
}
function BrowserSettingControl({connection}:{connection:ReturnType<typeof useWorkbench>}) {
  const locale = useLocale();
  const {status,error,setError,link,network}=connection;
  const write=link.command;
  const [saving,setSaving] = useState(false);
  const update = async (change: {enabled:boolean} | {showWorkbench:boolean} | "retry") => {
    setSaving(true);
    try { await write<Status>(change === "retry" ? "/retry" : "/settings",change === "retry" ? {} : change); setError(""); }
    catch(e) { setError(message(e)); } finally { setSaving(false); }
  };
  return <><div className="browser-setting">
    <span className="browser-setting-icon"><MonitorIcon/></span>
    <div><strong>{tr(locale, "内置浏览器")}</strong><small>{status?.state === "ready" ? tr(locale, "Chrome 已就绪") + (status.version ? " · " + status.version : "") :
      status?.state === "starting" ? tr(locale, "正在启动 Chrome…") :
      status?.state === "installing" ? tr(locale, "正在安装 Chrome") + (status.progress != null ? " · " + Math.round(status.progress) + "%" : "") :
      status?.state === "failed" ? (status.error || tr(locale, "Chrome 启动失败")) : tr(locale, "优先使用本机 Chrome 或 Chromium，未找到时会单独下载 Chrome。")}</small>
      {(error || network) && <small role="alert">{error || network}</small>}</div>
    {status?.state === "failed" && <button type="button" className="secondary-button" disabled={saving}
      onClick={() => void update("retry")}>{t(locale, "recycleRetry")}</button>}
    <button className="browser-switch" type="button" role="switch" aria-label={tr(locale, "启用内置浏览器")} aria-checked={!!status?.enabled} disabled={!status || saving}
      onClick={() => void update({enabled:!status?.enabled})}><span/></button>
  </div>
  </>;
}
export function BrowserCardAction({id, disabled, busy, secondary}:{id:string; disabled:boolean; busy:boolean; secondary:boolean}) {
  const locale = useLocale();
  const open = useContext(BrowserNavigation);
  return <button type="button" className={`auth-open-site ${secondary ? "secondary-button" : "primary-button"}`}
    disabled={busy} onClick={() => open(disabled ? undefined : id)}>
    <MonitorIcon/>{disabled ? tr(locale, "打开 Machine浏览设置") : tr(locale, "在 MAO Machine浏览中继续")}
  </button>;
}
type Workspace = { tabs: Tab[]; defaultAccountId: string };
const tabsPath = (account: string) => "/accounts/" + encodeURIComponent(account) + "/tabs";
const tabPath = (tab: Pick<Tab, "id" | "accountId">) => tabsPath(tab.accountId) + "/" + encodeURIComponent(tab.id);
function desktopTabTitle(tab: Tab, locale: ReturnType<typeof useLocale>) {
  if (tab.title === "Windows") return "Windows";
  if (tab.title === "macOS") return "macOS";
  if (tab.title === "Linux") return "Linux";
  return tab.title || tr(locale, "本机桌面");
}

function desktopTabUrl(tab: Pick<Tab, "id" | "url">) {
  return tab.url || `mao://desktop/${encodeURIComponent(tab.id)}`;
}

function useTabInput(path: string, onError: (message: string) => void, link:WorkbenchConnection) {
  const locale = useLocale();
  const [offer, setOffer] = useState<ControlOffer>();
  const [phase, setPhase] = useState<"watch"|"taking"|"control"|"returning">("watch");
  const lease = useRef<{path:string; token:string; generation:number; epoch:number} | undefined>(undefined);
  const desktopLeasePrefix = tabsPath("::mao-desktop") + "/";
  const changing = useRef(false);
  const [returnToAgent, setReturnToAgent] = useState(false);
  const invalidate = useCallback(() => {
    lease.current = undefined;
    changing.current = false;
    setPhase("watch");
    setOffer(undefined);
  }, []);
  useEffect(() => {
    link.onControl = value => {
      if (!value) invalidate();
      else setOffer(value);
    };
    link.preserveControlOnViewChange = () => lease.current?.path.startsWith(desktopLeasePrefix) === true;
    return () => {
      link.onControl = undefined;
      link.preserveControlOnViewChange = undefined;
      lease.current = undefined;
    };
  }, [link, invalidate]);
  const act = useCallback(async (target:string, action:string, payload:Record<string, unknown>) => {
    const held = lease.current;
    const createFromDesktop = action === "create" && !!held?.path && held.path.includes("/tabs/") && held.path !== target;
    if (changing.current || !held || (!createFromDesktop && held.path !== target) || held.epoch !== link.epoch) {
      throw Error(tr(locale, "等待当前页面连接后再操作"));
    }
    return link.command(target + "/" + action, { ...payload, token: held.token },
      held.path.startsWith(desktopLeasePrefix) ? link.displayGeneration : held.generation);
  }, [link, locale]);

  const change = async () => {
    const held = lease.current;
    // A control offer can disappear during a state refresh while the browser
    // still holds a valid human lease. Keep handback available in that window
    // so a viewer is never stranded with write access until the socket times
    // out or the page loses focus.
    if (changing.current || document.hidden || (!held && (!offer || offer.path !== path))) return;
    if (!held && offer?.path !== path) return;
    const epoch = link.epoch;
    changing.current = true;
    setPhase(held ? "returning" : "taking");
    onError("");
    try {
      if (held) {
        await link.command(held.path + "/handback", {token: held.token},
          held.path.startsWith(desktopLeasePrefix) ? link.displayGeneration : held.generation);
        if (lease.current === held) lease.current = undefined;
      }
      if (!held || held.path !== path) {
        if (!offer || offer.path !== path || epoch !== link.epoch || !changing.current) return;
        const response = await link.command<{token:string}>(path + "/takeover",
          { challenge: offer.challenge, dialogId: offer.dialog }, offer.generation);
        if (epoch === link.epoch && changing.current && !document.hidden && response.token) {
          setReturnToAgent(["agent","script","captcha","paused"].includes(offer.owner ?? ""));
          lease.current = {path, token: response.token, generation: offer.generation, epoch};
        }
      }
    } catch (error) { if (epoch === link.epoch) onError(message(error)); }
    finally {
      if (epoch === link.epoch) {
        changing.current = false;
        setPhase(lease.current ? "control" : "watch");
      }
    }
  };
  const controlled = phase === "control" && lease.current?.path === path && lease.current?.epoch === link.epoch;
  // A desktop takeover is a workspace capability. The backend keeps that
  // lease while it creates ordinary browser tabs, so switching the visible
  // tab must not disable the new-tab action or let the lease expire merely
  // because the selected path changed.
  const canCreate = phase === "control" && lease.current?.epoch === link.epoch
    && (controlled || lease.current.path.startsWith(desktopLeasePrefix));
  useEffect(() => {
    if (phase !== "control" || lease.current?.epoch !== link.epoch) return;
    const timer = window.setInterval(() => {
      if (document.hidden || changing.current) return;
      const held = lease.current;
      if (!held || held.epoch !== link.epoch) return;
      void act(held.path,"heartbeat",{}).catch(error => {
        if (held && held === lease.current) { invalidate(); onError(message(error)); }
      });
    }, 8000);
    return () => { clearInterval(timer); };
  }, [phase, path, link, act, invalidate, onError]);
  const createOffer = phase === "watch" && offer?.path.endsWith("/tabs") && offer.generation === link.displayGeneration
    ? offer : undefined;
  return { act, change, phase, controlled, canCreate, createOffer, returnToAgent, offer: offer?.path === path ? offer : undefined };
}

export function workbenchProjectionView(tab:Pick<Tab,"accountId"|"id"|"desktop">,width:number,height:number,scale:number) {
  const target={account:tab.accountId,tab:tab.id};
  // Older servers ignore desktopNative and still need a fixed capture size.
  return tab.desktop
    ? {...target,width:1920,height:1080,scale:1,desktopEncoding:desktopFrameEncoding,desktopNative:true}
    : {...target,width,height,scale};
}

export function DesktopZoomControl({zoom,onZoom}:{zoom:DesktopZoom;onZoom:(zoom:DesktopZoom)=>void}) {
  const locale=useLocale();
  return <select className="browser-desktop-zoom" aria-label={tr(locale,"桌面缩放")} value={zoom}
    onChange={event=>onZoom(desktopZoomOptions.find(option=>String(option)===event.target.value) ?? "fit")}>
    {desktopZoomOptions.map(option=><option key={option} value={option}>{option==="fit" ? tr(locale,"适应窗口") : `${option}%`}</option>)}
  </select>;
}

type InputConnection = Pick<WorkbenchConnection, "epoch"|"displayGeneration">;
export type DesktopInputNotice = {path:string;link:InputConnection;epoch:number;generation:number;text:string};
type PublishInputNotice = (notice:DesktopInputNotice|undefined)=>void;
export function visibleDesktopInputError(notice:DesktopInputNotice|undefined,path:string,link:InputConnection) {
  return notice && notice.path===path && notice.link===link && notice.epoch===link.epoch &&
    notice.generation===link.displayGeneration ? notice.text : "";
}

// One reporter per desktop binding. A successful move or unmatched release can
// be a no-op even when there is no input target on the virtual display.
export function desktopInputStatus(path:string,link:InputConnection,dispatch:(event:unknown)=>Promise<unknown>,publish:PublishInputNotice) {
  let closed=false, sequence=0, recovered=0;
  let shown:(DesktopInputNotice & {sequence:number;target:boolean})|undefined;
  return {
    async send(event:unknown) {
      if (closed) return;
      const id=++sequence, epoch=link.epoch, generation=link.displayGeneration;
      const current=()=>!closed && epoch===link.epoch && generation===link.displayGeneration;
      try {
        await dispatch(event);
      } catch (error) {
        if (!current()) return;
        const text=message(error);
        const target=text===workbenchError("请点击虚拟显示器内支持输入的窗口后重试");
        if (target && id<=recovered) return;
        if (shown && visibleDesktopInputError(shown,path,link)) {
          // A missing target is recoverable. Never replace a different input
          // failure with that warning or clear it on the next valid click.
          if (target && !shown.target) return;
          if (target===shown.target && id<shown.sequence) return;
        }
        shown={path,link,epoch,generation,text,sequence:id,target};
        publish(shown);
        return;
      }
      const {type,action}=event as {type:string;action?:string};
      if (!current() || !((type==="mouse" || type==="key") && action==="down" ||
          type==="text" || type==="clipboard" && action==="paste")) return;
      recovered=Math.max(recovered,id);
      if (shown?.target && shown.sequence<id) {
        shown=undefined;
        publish(undefined);
      }
    },
    close() {
      closed=true;
      if (shown) publish(undefined);
      shown=undefined;
    },
  };
}

function BrowserViewport({path,act,onError,onDesktopNotice,link,tab,controlled,zoom}:{path:string;act:ReturnType<typeof useTabInput>["act"];onError:(err:string)=>void;onDesktopNotice:PublishInputNotice;link:WorkbenchConnection;tab:Tab;controlled:boolean;zoom:DesktopZoom}) {
  const locale = useLocale();
  const blank = !tab.desktop && tab.url === "about:blank";
  const viewport = useRef<HTMLDivElement>(null);
  const keyboard = useRef<HTMLTextAreaElement>(null);
  const image = useRef<HTMLCanvasElement>(null);
  // Zoom changes only CSS geometry. Keep the same source, decoder and lease.
  const currentZoom = useRef(zoom);
  useLayoutEffect(() => {
    currentZoom.current=zoom;
    const box=viewport.current;
    if (tab.desktop && box && image.current) fitChromeFrame(image.current,box.clientWidth,box.clientHeight,zoom);
  },[tab.desktop,zoom]);
  const [connected, setConnected] = useState(false);
  const dragging = useRef(false);
  const dragButton = useRef<"left"|"middle"|"right">("left");
  const lastPoint = useRef<{normalized:true;x:number;y:number} | undefined>(undefined);
  const controlRef = useRef(controlled);
  controlRef.current = controlled;
  // Detach input before the projection cleanup advances the view generation.
  useEffect(() => {
    if (!tab.desktop || !controlled || !connected || !image.current || !keyboard.current) return;
    const input=desktopInputStatus(path,link,value=>act(path,"input",{input:value}),onDesktopNotice);
    const unbind=bindDesktopEvents(image.current,keyboard.current,input.send);
    return () => { unbind(); input.close(); };
  },[tab.desktop,controlled,connected,path,link,act,onDesktopNotice]);
  useEffect(() => {
    if (blank) {
      setConnected(false);
      link.hide({account:tab.accountId,tab:tab.id});
      return () => link.hide();
    }
    const box = viewport.current!;
    let key="";
    let painter:ReturnType<typeof displayChromeFrame>|undefined;
    const connect=() => {
      const width=box.clientWidth,height=box.clientHeight,scale=window.devicePixelRatio || 1;
      // A viewport can briefly report zero dimensions while the workbench is
      // being moved between layouts, and browsers may mark it hidden while
      // entering or leaving the back-forward cache. Keep the current painter
      // and subscription alive through that transient state. Calling hide()
      // here clears the canvas and makes the whole virtual screen visibly
      // blink before the next frame arrives.
      if (!width || !height || document.hidden) return;
      const next=[width,height,scale].join("/");
      if (key===next) return;
      if (key && next && image.current) {
        key=next;
        fitChromeFrame(image.current,width,height,currentZoom.current);
        return;
      }
      key=next;
      painter?.close();
      if (!next) { setConnected(false); link.hide(); return; }
      painter=displayChromeFrame(image.current!,width,height,()=>setConnected(true),onError,
        tab.desktop ? ()=>currentZoom.current : undefined);
      link.display(workbenchProjectionView(tab,width,height,scale),painter.receive);
    };
    const resize=new ResizeObserver(connect);
    resize.observe(box);
    const suspend=()=>{ key=""; painter?.close(); painter=undefined; };
    document.addEventListener("visibilitychange",connect);
    window.addEventListener("pagehide",suspend);
    window.addEventListener("pageshow",connect);
    window.addEventListener("resize",connect);
    connect();
    return () => { resize.disconnect(); document.removeEventListener("visibilitychange",connect);
      window.removeEventListener("resize",connect); window.removeEventListener("pagehide",suspend); window.removeEventListener("pageshow",connect);
      painter?.close(); link.hide(); };
  },[blank,link,tab.id,tab.accountId,tab.desktop,onError]);


  const send = useCallback((input:unknown) => {
    if (controlled) void act(path,"input",{input}).catch(error => {
      if (controlRef.current) onError(message(error));
    });
  },[path,act,controlled,onError]);
  const lastMove = useRef(0);
  const pointer = (event:PointerEvent<HTMLCanvasElement>,action:"down"|"move"|"up") => {
    if (!controlled || tab.desktop) return;
    if (action==="move" && performance.now()-lastMove.current<16) return;
    const point=chromeFramePoint(event.currentTarget,event.clientX,event.clientY);
    if (!point) return;
    event.preventDefault();
    if (action==="down") {
      dragging.current=true;
      dragButton.current=event.button===1 ? "middle" : event.button===2 ? "right" : "left";
      keyboard.current?.focus({preventScroll:true});
    }
    if (action==="move") lastMove.current=performance.now();
    if (action==="up") dragging.current=false;
    lastPoint.current=point;
    const button = event.button===1 ? "middle" : event.button===2 ? "right" : "left";
    send({type:"mouse",action,...point,button:action==="up" ? dragButton.current : button,
      buttons:event.buttons,clickCount:event.detail||1});
  };
  useEffect(() => {
    const release = (event:PointerEvent | Event) => {
      if (!dragging.current || !controlRef.current || !lastPoint.current) return;
      dragging.current=false;
      event.preventDefault();
      send({type:"mouse",action:"up",...lastPoint.current,button:dragButton.current,buttons:0,clickCount:1});
    };
    window.addEventListener("pointerup",release);
    window.addEventListener("pointercancel",release);
    window.addEventListener("blur",release);
    return () => {
      window.removeEventListener("pointerup",release);
      window.removeEventListener("pointercancel",release);
      window.removeEventListener("blur",release);
    };
  },[send]);
  useEffect(() => {
    if (!controlled) {
      dragging.current=false;
      lastPoint.current=undefined;
    }
  },[controlled]);
  useEffect(() => {
    if (tab.desktop) return;
    const canvas=image.current!;
    const wheel = (event:WheelEvent) => {
      if (!controlled) return;
      const point=chromeFramePoint(canvas,event.clientX,event.clientY);
      if (!point) return;
      event.preventDefault();
      const factor = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? canvas.clientHeight : 1;
      send({type:"mouse",action:"wheel",...point,deltaX:event.deltaX*factor,deltaY:event.deltaY*factor});
    };
    canvas.addEventListener("wheel",wheel,{passive:false});
    return () => canvas.removeEventListener("wheel",wheel);
  },[send,controlled,tab.desktop]);
  const key = (e:KeyboardEvent<HTMLTextAreaElement>,action:"down"|"up") => {
    if (tab.desktop || e.nativeEvent.isComposing || e.keyCode===229 || e.key==="Process") return;
    if (e.key.length===1 && !e.ctrlKey && !e.metaKey && !e.altKey) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase()==="v") return;
    e.preventDefault();
    send({type:"key",action,key:e.key,code:e.code,keyCode:e.keyCode,modifiers:(e.altKey?1:0)|(e.ctrlKey?2:0)|(e.metaKey?4:0)|(e.shiftKey?8:0)});
  };
  const canvas=<canvas data-controlled={controlled} ref={image} role="img" aria-label={tab.desktop ? desktopTabTitle(tab, locale) : tr(locale, "Chrome 页面投影")} hidden={!connected || blank} onContextMenu={e=>e.preventDefault()}
    onPointerDown={e=>pointer(e,"down")} onPointerMove={e=>pointer(e,"move")} onPointerUp={e=>pointer(e,"up")} onPointerCancel={e=>pointer(e,"up")}/>;
  return <div ref={viewport} className="browser-viewport" data-blank={blank ? "true" : undefined}>
    {tab.desktop ? <div className="browser-desktop-scroll" data-zoom={zoom}>{canvas}</div> : canvas}
    {!connected && !blank && <span>{tr(locale, "正在连接页面…")}</span>}
      <textarea disabled={!controlled} ref={keyboard} className="browser-keyboard" aria-label={tab.desktop ? tr(locale,"本机桌面控制") : tr(locale, "向当前页面输入")} autoComplete="off" spellCheck={false}
      onKeyDown={e=>key(e,"down")} onKeyUp={e=>key(e,"up")} onInput={e=>{
        if (tab.desktop || (e.nativeEvent as InputEvent).isComposing) return;
        if (e.currentTarget.value) send({type:"text",text:e.currentTarget.value});
        e.currentTarget.value="";
      }} onPaste={e=>{
        if (tab.desktop) return;
        const text=e.clipboardData.getData("text/plain");
        if (text) { e.preventDefault(); send({type:"clipboard",action:"paste",text}); }
      }}/>
  </div>;
}

function RemoteDialog({dialog,respond}:{dialog:BrowserDialog; respond:(accept:boolean,text?:string)=>Promise<void>}) {
  const locale = useLocale();
  const [text,setText]=useState("");
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const answer=async(accept:boolean)=>{
    if (busy) return;
    setBusy(true);
    try { await respond(accept,dialog.type==="prompt" && accept ? text : undefined); }
    catch { setError(tr(locale, "对话框状态已改变，请检查当前页面")); }
    finally { setText(""); setBusy(false); }
  };
  return <div className="browser-dialog-backdrop"><section className="browser-js-dialog" role="alertdialog" aria-modal="true" aria-label={tr(locale, "网站对话框")}
    onKeyDown={event => {
      if (event.nativeEvent.isComposing) return;
      if (event.key === "Escape" && dialog.type !== "alert") {
        event.stopPropagation();
        void answer(false);
      } else if (event.key === "Enter" && event.target instanceof HTMLInputElement) {
        event.preventDefault();
        void answer(true);
      }
    }}>
    <strong>{dialog.origin || tr(locale, "网站对话框")}</strong>
    <p>{dialog.message || (dialog.type==="beforeunload" ? tr(locale, "离开当前页面？") : tr(locale, "网站请求确认"))}</p>
    {dialog.type==="prompt" && <input autoFocus disabled={busy} aria-label={tr(locale, "回应网站对话框")} autoComplete="off" maxLength={4096} value={text} onChange={e=>setText(e.target.value)}/>}
    {error && <small role="alert">{error}</small>}
    <div>{dialog.type!=="alert" && <button type="button" className="secondary-button" autoFocus={dialog.type!=="prompt"} disabled={busy} onClick={()=>void answer(false)}>{t(locale, "recycleCancel")}</button>}
      <button type="button" className="primary-button" autoFocus={dialog.type==="alert"} disabled={busy} onClick={()=>void answer(true)}>{tr(locale, "确定")}</button></div>
  </section></div>;
}

export function ChromeWorkbench({authorizationId,onClose,onAskForeman}:{authorizationId?:string;onClose:()=>void;onAskForeman?: (ref: ContextReference) => void}) {
  const locale = useLocale();
  const closeRef=useRef(onClose);
  closeRef.current=onClose;
  const finish=useCallback(()=>closeRef.current(),[]);
  const connection=useWorkbench(true,authorizationId,finish);
  const {status,error,setError,network,snapshot,link}=connection;
  const [desktopNotice,setDesktopNotice]=useState<DesktopInputNotice>();
  const [desktopZooms,setDesktopZooms]=useState<Record<string,DesktopZoom>>({});
  const desktopReady = !authorizationId && (status?.desktop==="watch" || status?.desktop==="paused");
  const [fullWorkspace,setWorkspace]=useState<Workspace>({tabs:[],defaultAccountId:"workspace-default"});
  const workspace=authorizationId ? snapshot?.workspace ?? {tabs:[],defaultAccountId:""} : fullWorkspace;
  const workspacePending = !authorizationId && snapshot?.workspacePending === true;
  const desktopPending = !authorizationId && snapshot?.desktopPending === true;
  const [selected,setSelected]=useState("");
  const [requesting,setRequesting]=useState<"cancel"|"open-verification"|"confirm-login">();
  const location=snapshot?.location;
  const [address,setAddress]=useState("");
  // Chrome can acknowledge a newly opened tab before its next workspace
  // snapshot includes it. Keep that optimistic tab through the short stale
  // window so the active surface cannot jump back to the desktop tab.
  const pendingTabs=useRef(new Map<string,number>());
  const input=useRef<HTMLInputElement>(null);
  const fileInput=useRef<HTMLInputElement>(null);
  const active=workspace.tabs.find(t=>tabPath(t)===selected) || workspace.tabs[0];
  const hasDesktopTab = workspace.tabs.some(tab => tab.desktop);
  const workbenchReady = status?.state === "ready" || desktopReady || hasDesktopTab;
  const activePath=active ? tabPath(active) : "";
  const zoom=active?.desktop ? desktopZooms[activePath] ?? "fit" : "fit";
  const pageReference: ContextReference | undefined = active ? {
    kind: "machine",
    id: active.id,
    label: active.desktop ? desktopTabTitle(active, locale) : browserTabTitle(active, Boolean(authorizationId), locale),
    summary: active.url || tr(locale, "Machine页面"),
    details: { accountId: active.accountId, tabId: active.id, url: active.url, desktop: active.desktop === true },
  } : undefined;
  const account=active?.accountId || location?.accountId || workspace.defaultAccountId;
  const browserAccount = workspace.defaultAccountId || workspace.tabs.find(tab => !tab.desktop)?.accountId || "workspace-default";
  const browserWorkspaceReady = !workspacePending || workspace.tabs.some(tab => !tab.desktop);
  const controlPath = activePath || tabsPath(account);
  const {act, change, phase, controlled, canCreate:canCreateWithLease, createOffer, returnToAgent, offer} = useTabInput(controlPath, setError, link);
  const notice=network || error || (active?.desktop && controlled ? visibleDesktopInputError(desktopNotice,activePath,link) : "");
  const canNavigateBlank = !authorizationId && !!active && !active.desktop && active.url === "about:blank"
    && active.createdBy !== "agent";
  const nextBlank = canNavigateBlank && createOffer?.path === tabsPath(account) ? createOffer : undefined;
  const canCreate = canCreateWithLease || !!nextBlank;
  const busy = phase === "taking" || phase === "returning";
  const url=active?.desktop ? desktopTabUrl(active) : active?.url==="about:blank" ? "" : active?.url || "";
  useEffect(()=>setAddress(url),[url,activePath]);

  useEffect(()=>{
    // A desktop-only snapshot can outlive the local Host connection. Once the
    // server reports that desktop control is off or failed and there is no
    // pending browser workspace query, remove the stale desktop surface before
    // the viewport can subscribe to it again. Keeping that old tab sends a
    // ::mao-desktop view to a Host that no longer owns the surface and leaves
    // the workbench stuck on "正在连接页面…".
    if (!snapshot?.workspace) {
      if (!workspacePending && !desktopPending && (snapshot?.status.desktop === "off" || snapshot?.status.desktop === "failed")) {
        setWorkspace(previous => {
          const tabs = previous.tabs.filter(tab => !tab.desktop);
          return tabs.length === previous.tabs.length ? previous : {...previous, tabs};
        });
      }
      return;
    }
    setWorkspace(previous => {
      const incoming = snapshot.workspace!;
      // The socket publishes a fast partial snapshot while the browser
      // workspace is still loading. Keep every already visible tab during
      // that transient frame so switching away and back never drops a
      // desktop surface or a normal page. The subsequent settled snapshot is
      // authoritative and replaces this temporary merge.
      const now=Date.now();
      const incomingPaths=new Set(incoming.tabs.map(tabPath));
      for (const path of incomingPaths) pendingTabs.current.delete(path);
      const retainedTabs = previous.tabs.filter(tab => {
        const path=tabPath(tab);
        if (incomingPaths.has(path)) return false;
        if (snapshot.workspacePending === true || snapshot.desktopPending === true) return true;
        const createdAt=pendingTabs.current.get(path);
        return createdAt !== undefined && now-createdAt < 10_000;
      });
      // A fast desktop-only snapshot must not move existing tabs to the
      // other end of the strip before the browser inventory returns.
      const merged = new Map([...incoming.tabs,...retainedTabs].map(tab => [tabPath(tab),tab]));
      const tabs:Tab[] = [];
      for (const tab of previous.tabs) {
        const entry = merged.get(tabPath(tab));
        if (entry) { tabs.push(entry); merged.delete(tabPath(tab)); }
      }
      return { ...incoming, defaultAccountId:incoming.defaultAccountId || previous.defaultAccountId,
        tabs:[...tabs,...merged.values()] };
    });
  },[snapshot]);
  useEffect(()=>{
    if (!workspace.tabs.length) {
      if (selected) setSelected("");
      return;
    }
    // A settled snapshot can reorder or prepend browser tabs after the first
    // desktop-only snapshot. Keep the current surface selected when it still
    // exists instead of falling back to the newly first tab.
    if (selected && workspace.tabs.some(tab => tabPath(tab) === selected)) return;
    setSelected(tabPath(workspace.tabs[0]!));
  },[workspace.tabs,selected]);
  useEffect(()=>{ if (location?.tabId) setSelected(tabPath({id:location.tabId,accountId:location.accountId})); },[location?.tabId,location?.accountId]);
  const create=async (url="about:blank")=>{
    const blank = url==="about:blank" && !canCreateWithLease ? nextBlank : undefined;
    const created = blank
      ? await link.command<Tab>(blank.path+"/create",{url,challenge:blank.challenge},blank.generation)
      : await act(tabsPath(browserAccount), "create", {url}) as Tab;
    const tab={...created,accountId:blank ? account : browserAccount};
    pendingTabs.current.set(tabPath(tab),Date.now());
    setWorkspace(w=>({...w,tabs:[...w.tabs.filter(t=>tabPath(t)!==tabPath(tab)),tab]}));
    setSelected(tabPath(tab));
    if (url==="about:blank") input.current?.focus();
  };
  const removeClosedTab=(path:string)=>{
    pendingTabs.current.delete(path);
    const index=workspace.tabs.findIndex(t=>tabPath(t)===path);
    const rest=workspace.tabs.filter(t=>tabPath(t)!==path);
    const neighbor=rest[Math.min(index,rest.length-1)];
    // A pending close can finish after the user switched back to a desktop.
    setSelected(current=>current===path ? (neighbor?tabPath(neighbor):"") : current);
    setWorkspace(w=>({...w,tabs:w.tabs.filter(t=>tabPath(t)!==path)}));
  };
  const close=async(tab:Tab)=>{
    const path=tabPath(tab);
    await act(path,"close",{});
    removeClosedTab(path);
  };
  const closeBlank=async(tab:Tab)=>{
    const path=tabPath(tab);
    await link.command(path+"/close",{},link.displayGeneration);
    removeClosedTab(path);
  };
  const canCloseBlank=(tab:Tab,path:string) => !authorizationId && !tab.desktop && tab.url === "about:blank"
    && tab.createdBy !== "agent" && activePath === path;
  const closeTab=(tab:Tab,path:string)=>canCloseBlank(tab,path) && !controlled ? closeBlank(tab) : close(tab);
  const guarded=(call:()=>Promise<unknown>)=>{setError("");void call().catch(e=>setError(message(e)));};
  const authorizationAction=async(action:"cancel"|"open-verification"|"confirm-login")=>{
    if (!authorizationId || requesting) return;
    setError("");
    setRequesting(action);
    try {
      await api("/api/v1/browser/authorizations/"+encodeURIComponent(authorizationId)+"/"+action,{
        method:"POST",headers:{"content-type":"application/json"},body:"{}",
      });
      if (action!=="open-verification") onClose();
    } catch (error) { setError(message(error)); }
    finally { setRequesting(undefined); }
  };
  const upload=async(file:File)=>{
    if (!controlled || !activePath) return;
    if (file.size > 128 * 1024 * 1024) throw Error(tr(locale, "上传文件不能超过 128 MB"));
    const bytes=new Uint8Array(await file.arrayBuffer());
    const chunk=0x6000;
    const start=await act(activePath,"file-upload",{phase:"start",name:file.name,mimeType:file.type,size:file.size});
    const transferId=(start as {transferId?:unknown}).transferId;
    if (typeof transferId !== "string") throw Error(tr(locale, "浏览器文件暂存未返回传输标识"));
    for(let offset=0;offset<bytes.length;offset+=chunk) {
      let binary="";
      const part=bytes.subarray(offset,Math.min(bytes.length,offset+chunk));
      binary=String.fromCharCode(...part);
      await act(activePath,"file-upload",{phase:"chunk",transferId,offset,base64:btoa(binary)});
    }
    const completed=await act(activePath,"file-upload",{phase:"complete",transferId});
    const fileHandle=(completed as {id?:unknown}).id;
    if (typeof fileHandle !== "string") throw Error(tr(locale, "浏览器文件暂存未返回文件句柄"));
    await act(activePath,"file-upload",{fileHandle});
  };
  return <section className="page browser-page" aria-label={tr(locale, "Machine浏览")}>
    <header className="browser-titlebar"><button className="browser-back" aria-label={tr(locale, "返回上一工作区")} title={tr(locale, "返回上一工作区")} onClick={onClose}>‹</button>{pageReference && onAskForeman && <AskForemanButton compact reference={pageReference} onAsk={onAskForeman} label={tr(locale, "@向厂长提要求")} />}{active?.desktop ? <DesktopIcon/> : <MonitorIcon/>}<h1>{authorizationId ? tr(locale, "MAO Machine浏览 · 授权页面") : tr(locale, "Machine浏览")}</h1></header>
    {!authorizationId && status && !desktopReady && status.state!=="ready" && <section className="panel"><BrowserSettingControl connection={connection}/></section>}
    {!status && !network && !error && <div className="browser-empty" role="status"><LoadingIndicator label={tr(locale, "正在连接 MAO Machine浏览…")} /></div>}
    {authorizationId && <div className="browser-auth-strip">
      <div className="browser-auth-summary">
        <strong>{tr(locale, "浏览器授权")}</strong>
        <span role="status">{location?.verification ? verificationLabel(location.verification, locale) : location?.canConfirmLogin ? tr(locale, "登录完成后，请在这里确认") : location?.detail || tr(locale, "正在连接授权页面…")}</span>
        {location?.userCode && <code dir="ltr">{location.userCode}</code>}
      </div>
      <div className="browser-auth-actions" role="group" aria-label={tr(locale, "浏览器授权")} aria-busy={!!requesting}>
        {location?.canOpenVerification && <button type="button" className="secondary-button" disabled={!!requesting}
          title={location.verification?.verificationOriginPath} onClick={()=>void authorizationAction("open-verification")}>
          <BrowserActionIcon kind="open" />{requesting==="open-verification" ? tr(locale, "正在打开…") : tr(locale, "打开验证页")}
        </button>}
        <button type="button" className="browser-cancel" disabled={!!requesting} onClick={()=>void authorizationAction("cancel")}>
          {requesting==="cancel" ? tr(locale, "正在取消…") : tr(locale, "取消授权")}
        </button>
        {location?.canConfirmLogin && <button type="button" className="primary-button browser-confirm-login" disabled={!!requesting}
          onClick={()=>void authorizationAction("confirm-login")}>
          <BrowserActionIcon kind="confirm" />{requesting==="confirm-login" ? tr(locale, "正在确认…") : tr(locale, "我已登录，继续任务")}
        </button>}
      </div>
    </div>}
    {notice && <p role="status" className={status?.state==="ready" ? "browser-connection-notice" : "browser-error"}>{notice}</p>}
    {workbenchReady && <div className="browser-control">
      <span role="status">{phase==="taking" ? tr(locale,"正在接管…") : phase==="returning" ? tr(locale,"正在交还…")
        : controlled ? tr(locale,"你正在操作") : offer?.owner==="paused" ? tr(locale,"已暂停")
        : offer?.owner==="human" ? tr(locale,"他人正在操作") : offer?.owner==="agent" || offer?.owner==="script"
        ? tr(locale,"仅观看 · Agent 正在操作") : tr(locale,"仅观看")}</span>
      <button type="button" className={controlled ? "secondary-button" : "primary-button"}
        disabled={busy || (!controlled && (!offer || offer.owner==="human"))} onClick={()=>void change()}>
        {controlled ? returnToAgent ? tr(locale,"交还 Agent") : tr(locale,"结束控制") : activePath ? tr(locale,"接管") : tr(locale,"接管设备")}
      </button>
    </div>}
    {workbenchReady && <section className="browser-window" data-blank={active && !active.desktop && active.url === "about:blank" ? "true" : undefined}>
      <div className="browser-tabs" role="tablist" aria-label={tr(locale, "Machine页面")}>
        {workspace.tabs.map(t=>{
          const path=tabPath(t), title=t.desktop ? desktopTabTitle(t, locale) : browserTabTitle(t, Boolean(authorizationId), locale);
          return <div className="browser-tab" data-active={activePath===path} key={path} onAuxClick={e=>{if(!t.desktop && (controlled || canCloseBlank(t,path)) && activePath===path && !authorizationId && e.button===1){e.preventDefault();guarded(()=>closeTab(t,path));}}}>
            <button role="tab" className="browser-tab-select" aria-selected={activePath===path} title={title} onClick={()=>setSelected(path)}
              onKeyDown={e=>{if(!t.desktop && (controlled || canCloseBlank(t,path)) && activePath===path && !authorizationId && e.key==="Delete"){e.preventDefault();guarded(()=>closeTab(t,path));}}}><span className={t.desktop ? "browser-desktop-icon" : "browser-globe"} aria-hidden="true"/><span>{title}</span></button>
            {!t.desktop && !authorizationId && <button className="browser-tab-close" disabled={(!controlled && !canCloseBlank(t,path)) || activePath!==path || t.createdBy === "agent"}
              aria-label={tr(locale, t.createdBy === "agent" ? "Agent 正在使用，用户不能关闭" : "关闭标签页") + " "+title}
              title={tr(locale, t.createdBy === "agent" ? "Agent 正在使用，用户不能关闭" : "关闭标签页")} onClick={()=>guarded(()=>closeTab(t,path))}>×</button>}
          </div>;
        })}
        {!authorizationId && <button className="browser-tab-add" disabled={!canCreate || !browserWorkspaceReady} aria-label={tr(locale, "新建标签页")} title={tr(locale, "新建标签页")} onClick={()=>guarded(()=>create())}>＋</button>}
      </div>
      {authorizationId ? <div className="browser-toolbar"><div className="browser-omnibox auth-origin"><span aria-hidden="true" className="browser-globe"/><bdi>{url}</bdi></div></div> : active?.desktop ?
      <div className="browser-toolbar"><div className="browser-omnibox desktop-origin" role="textbox" aria-readonly="true" aria-label={tr(locale, "本机桌面控制")}><span aria-hidden="true" className="browser-desktop-icon"/><bdi>{url}</bdi></div>
        <DesktopZoomControl zoom={zoom} onZoom={value=>setDesktopZooms(previous=>({...previous,[activePath]:value}))}/>
      </div> :
      <form className="browser-toolbar" onSubmit={e=>{e.preventDefault();if (!controlled && !canNavigateBlank) return;guarded(async()=>{
        const raw=address.trim(); if (!raw) return;
        const next=/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) || raw==="about:blank" ? raw : "https://"+raw;
        if (canNavigateBlank && activePath) await link.command(activePath+"/navigate",{url:next},link.displayGeneration);
        else if (activePath) await act(activePath,"navigate",{url:next}); else await create(next);
      });}}>
        <div className="browser-omnibox"><span aria-hidden="true" className="browser-globe"/><input readOnly={!controlled && !canNavigateBlank} ref={input} aria-label={tr(locale, "网页地址")} placeholder={tr(locale, "输入网址")} autoCapitalize="off" autoComplete="off" spellCheck={false} value={address}
          onChange={e=>setAddress(e.target.value)} onFocus={e=>e.target.select()}/>
          <button type="submit" aria-label={tr(locale, "前往")} title={tr(locale, "前往")} disabled={(!controlled && !canNavigateBlank) || !address.trim()}>→</button>
          <button type="button" className="browser-upload-button" aria-label={tr(locale, "上传文件")} title={tr(locale, "上传文件")} disabled={!controlled || !activePath}
            onClick={()=>fileInput.current?.click()}>⇧</button>
          <input disabled={!controlled} ref={fileInput} type="file" className="browser-file-input" onChange={e=>{const file=e.target.files?.[0];e.currentTarget.value="";if(file) guarded(()=>upload(file));}} />
        </div>
      </form>}
      {active && activePath ? <BrowserViewport controlled={controlled} key={activePath + "/" + (snapshot?.viewRevision ?? 0)} path={activePath} tab={active} zoom={zoom} act={act} onError={setError} onDesktopNotice={setDesktopNotice} link={link}/> : <div className="browser-empty">{(workspacePending || desktopPending) && <LoadingIndicator label={tr(locale, "正在加载…")} />}</div>}
      {activePath && snapshot?.dialog && !controlled && <div className="browser-dialog-readonly" role="status"><strong>{snapshot.dialog.origin}</strong><p>{snapshot.dialog.message}</p></div>}
      {controlled && activePath && snapshot?.dialog && <RemoteDialog key={snapshot.dialog.id} dialog={snapshot.dialog} respond={async(accept,promptText)=>{
        await act(activePath,"dialog",{dialogId:snapshot.dialog!.id,accept,promptText});
      }}/>}
    </section>}
  </section>;
}
