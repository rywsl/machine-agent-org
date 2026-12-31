import { desktopBitmap, type DesktopControl, type DesktopDisplay, type DesktopDisplayInventory } from "./crossdesk-local";
import type { SqliteStore } from "./db";
import type { AsyncBusinessStore } from "./async-db";
import type { SecretProvider } from "./providers";
import { ManagedBrowser } from "./managed-browser";
import { WorkbenchSockets } from "./browser-socket";
import type { BrowserAction, BrowserInput } from "./managed-browser";
import { BrowserAuthorizations, loginSpec } from "./browser-authorization";
import { performBrowserCapability } from "./browser-capabilities";
import { completeBrowserResource, getPendingBusinessResourceSignal } from "./business-resource-grants";
import { webBusinessOrigin } from "./browser-verification";
import { browserHealthOperation, browserHealthTurns, listBrowserHealthTargets } from "./browser-session-health";
import { resourceArgumentError } from "./resource-arguments";
import { FactoryError } from "./legacy/errors";

type Store = SqliteStore | AsyncBusinessStore;
type Access = { transaction?: AsyncBusinessStore; afterCommit?: (wake: () => void) => void; admin: boolean; mailbox: boolean; inboxId?: string; canProject: (id: string) => Promise<boolean> | boolean };
const json = (data: unknown, status = 200) => Response.json(data,{status, headers:{"cache-control":"no-store","x-content-type-options":"nosniff"}});
const denied = () => json({error:"没有此浏览器资源的操作权限"},403);
const workbenchHidden = () => json({code:"BROWSER_WORKBENCH_HIDDEN",error:"浏览器工作台已关闭"},403);
// Display previews poll the inventory while they are visible. Keep the Host
// query short-lived so topology changes are picked up promptly, while
// avoiding a list_displays round trip for every 500ms preview refresh.
const DISPLAY_INVENTORY_CACHE_TTL_MS = 750;
const desktopEnableMessages: Record<string,string> = {
  MACHINE_RUNTIME_LIFECYCLE_REQUIRED: "本机桌面尚未绑定可用的 desktop Machine 运行生命周期，请先登记并启用该 Machine 后重试",
  CROSSDESK_RELEASE_INVALID: "桌面组件发行清单或签名校验失败，请检查受信发行配置后重试",
  CROSSDESK_DISPLAY_REVISION_STALE: "显示器列表已变化，请刷新显示器权限后重试",
  CROSSDESK_DISPLAY_NOT_FOUND: "显示器已不可用，请刷新显示器权限后重试",
  CROSSDESK_VIRTUAL_DISPLAY_UNSUPPORTED: "本机 Host 不支持创建虚拟显示器",
  CROSSDESK_VIRTUAL_DISPLAY_FAILED: "虚拟显示器创建失败，请检查 CrossDesk VDD 驱动和本机权限",
  CROSSDESK_VIRTUAL_DISPLAY_BACKEND_REFRESH_FAILED: "虚拟显示器已请求创建，但 Windows 显示器拓扑刷新失败，请稍后重试并检查 CrossDesk 日志",
  CROSSDESK_VIRTUAL_DISPLAY_SIZE_INVALID: "虚拟显示器尺寸无效，请使用支持的显示器尺寸",
  CROSSDESK_VIRTUAL_DISPLAY_RELEASE_FAILED: "虚拟显示器关闭失败，请稍后重试",
  CROSSDESK_VIRTUAL_DISPLAY_NOT_REMOVED: "虚拟显示器关闭请求已完成，但 Windows 尚未移除该显示器，请稍后刷新或重试",
  CROSSDESK_VIRTUAL_DISPLAY_NOT_VISIBLE: "虚拟显示器已创建，但 Windows 尚未发现它，请稍后刷新显示器清单",
  CROSSDESK_VDD_PACKAGE_MISSING: "缺少 CrossDesk VDD 驱动包，请重新安装或重新准备桌面组件",
  CROSSDESK_VDD_UNSUPPORTED_ARCHITECTURE: "当前 Windows 架构没有可用的 CrossDesk VDD 驱动包",
  CROSSDESK_VDD_SETUP_BUSY: "CrossDesk VDD 正在被其他安装或桌面会话占用，请稍后重试",
  CROSSDESK_VDD_QUERY_FAILED: "无法查询 CrossDesk VDD 驱动状态，请检查管理员权限和系统设备服务",
  CROSSDESK_VDD_STAGE_FAILED: "CrossDesk VDD 驱动暂存失败，请使用管理员权限重新准备组件",
  CROSSDESK_VDD_PACKAGE_NOT_STAGED: "CrossDesk VDD 驱动没有完成暂存，请重新准备桌面组件",
  CROSSDESK_VDD_RESTART_REQUIRED: "CrossDesk VDD 需要重启 Windows 后才能创建虚拟显示器",
  CROSSDESK_VDD_CREATE_FAILED: "Windows 无法创建设备形式的 CrossDesk VDD 显示器",
  CROSSDESK_VDD_ENUMERATION_FAILED: "Windows 没有完成 CrossDesk VDD 显示器枚举",
  CROSSDESK_VDD_ENUMERATION_TIMEOUT: "等待 Windows 枚举 CrossDesk VDD 显示器超时",
  CROSSDESK_VDD_MONITOR_NOT_ATTACHED: "CrossDesk VDD 已响应，但没有附加到当前桌面",
  CROSSDESK_VDD_DEVICE_BUSY: "CrossDesk VDD 设备正在使用中，请关闭其他桌面会话后重试",
  CROSSDESK_VDD_OWNER_UNAVAILABLE: "CrossDesk VDD 所有者进程不可用",
  CROSSDESK_VDD_BROKER_TIMEOUT: "等待 CrossDesk VDD broker 超时",
  CROSSDESK_VDD_ACQUIRE_FAILED: "CrossDesk VDD 没有完成虚拟显示器准备",
  CROSSDESK_VDD_ELEVATION_FAILED: "CrossDesk VDD 提权进程启动失败，请检查桌面组件是否完整安装",
  CROSSDESK_DEVICE_INVALID: "桌面设备配置无效，请检查设备登记信息后重试",
  CROSSDESK_DEVICE_REGISTRATION_FAILED: "桌面设备登记失败，请检查引导地址和一次性凭据后重试",
  CROSSDESK_DEVICE_NOT_FOUND: "桌面设备已撤销或不存在，请重新登记设备后重试",
  CROSSDESK_DEVICE_HEARTBEAT_FAILED: "桌面设备心跳失败，请确认本机与 MAO 服务可达后重试",
  CROSSDESK_MACHINE_BINDING_CONFLICT: "桌面设备与当前 Machine 不匹配，请检查 Machine 绑定后重试",
  CROSSDESK_UNAVAILABLE: "桌面组件无法启动，请检查本机授权、组件来源和运行日志后重试",
};
const desktopEnableError = (error: unknown, operation?: string) => {
  const code = error instanceof FactoryError && /^[A-Z0-9_]{1,96}$/.test(error.code) ? error.code : "CROSSDESK_UNAVAILABLE";
  const hostError = error instanceof FactoryError && typeof error.detail.hostError === "string" ? error.detail.hostError : undefined;
  if (operation && (code.startsWith("CROSSDESK_VIRTUAL_DISPLAY_") || code.startsWith("CROSSDESK_VDD_") || hostError)) {
    console.error("CrossDesk desktop operation failed", {operation, code, hostError});
  }
  return {code, error: desktopEnableMessages[code] ?? desktopEnableMessages.CROSSDESK_UNAVAILABLE,
    ...(hostError && {diagnostic:{operation:operation ?? "desktop", hostError}})};
};
export const browserCallbackPath = "/api/v1/browser/oauth/callback";
export const browserStreamPath = /^\/api\/(?:v1|async)\/browser\/accounts\/[^/]+\/tabs\/[^/]+\/stream$/;
export async function signedInBrowserAccounts(store: Store, chrome: ManagedBrowser, projectId?: string) {
  const rows = await store.db.query<{config: string}>("SELECT config FROM browser_authorizations WHERE status='applied'").all();
  const verified = new Set(rows.flatMap(({config}) => {
    const authorization = JSON.parse(config) as {mode: string; accountId: string; projectId?: string};
    return authorization.mode === "web" && (!projectId || authorization.projectId === projectId) ? [authorization.accountId] : [];
  }));
  return chrome.accounts().filter(account => verified.has(account.id));
}

export class BrowserWorkbench {
  readonly auth: BrowserAuthorizations;
  readonly sockets: WorkbenchSockets;
  private restored: Promise<void>;
  private stopped = false;
  private showWorkbench = true;
  private workbenchProjection = new AbortController();
  private settingsWrites = Promise.resolve();
  private displayMutationWrites = Promise.resolve();
  private displayInventoryCache?: {inventory: DesktopDisplayInventory; expiresAt: number};
  private displayInventoryEpoch = 0;
  private displayInventoryInFlight?: {epoch:number; promise:Promise<DesktopDisplayInventory>};
  constructor(private chrome: ManagedBrowser, private store: Store, private secret: SecretProvider, dispatch: (id:string)=>void,
    private options: {localTest?:boolean; publicOrigin?:string; desktop?:DesktopControl; desktopReady?:()=>Promise<unknown>; desktopAutoStart?:boolean} = {}) {
    this.auth = new BrowserAuthorizations(store,chrome,secret, async (spec,secretRequestId) => {
      const runs = await completeBrowserResource(store,{signalId:spec.signalId,name:spec.name,accountId:spec.accountId,secretRequestId});
      for (const id of runs) dispatch(id);
      const decision = await store.db.query<{status:string; run_status:string}>(`SELECT signal.status,run.status AS run_status
        FROM operator_foreman_signals AS signal JOIN business_resource_resolutions AS r ON r.signal_id=signal.id
        JOIN business_runs AS run ON run.id=signal.run_id WHERE signal.id=? AND r.name=? AND r.resource_id=?`).get(spec.signalId,spec.name,secretRequestId ?? spec.accountId);
      if (!decision || !["queued","acknowledged","resolved"].includes(decision.status)) return "ended";
      if (decision.status === "resolved" && decision.run_status === "paused") return "paused";
      return decision.status === "resolved" ? "resumed" : "waiting";
    },{...options,changed:() => this.sockets.changed(),beforeResume:id => this.sockets.finishAuthorization(id)});
    this.sockets = new WorkbenchSockets(chrome,this.auth,store.clock,() => this.showWorkbench,
      options.publicOrigin && new URL(options.publicOrigin).origin, options.desktop);
    options.desktop?.onChange(() => this.sockets.changed());
    this.restored = Promise.resolve(store.getPlatformRecord("browser.workbench")).then(async saved => {
      if (this.stopped) return;
      if (saved?.value.enabled === true) chrome.setEnabled(true);
      if (options.desktop && options.desktopAutoStart === true) {
        if (options.desktopReady) await options.desktopReady().catch(() => undefined);
        if (!this.stopped) await options.desktop.enable().catch(() => undefined);
      }
      this.auth.startWatching();
    });
  }
  async close() {
    this.stopped = true;
    this.invalidateDisplayInventoryCache();
    this.workbenchProjection.abort();
    this.sockets.close();
    await this.options.desktop?.disable();
    await this.restored;
    await this.settingsWrites;
    await this.auth.close();
    await this.chrome.close();
  }
  onBusinessEvent(event: { type: string; data: unknown }) {
    if (this.stopped) return;
    if (["business-run.cancelled","business.run.cancelled","business.resource.revoked"].includes(event.type) ||
      (["human-action.created","human-action.updated"].includes(event.type) && (event.data as {kind?:string} | null)?.kind === "browser_authorization")) {
      this.sockets.changed();
      this.auth.startWatching();
    }
  }
  private status() {
    return { ...this.chrome.status(), showWorkbench: this.showWorkbench,
      ...(this.options.desktop && { desktop: this.options.desktop.status() }) };
  }
  private saveSettings(patch: {enabled?: boolean; showWorkbench?: boolean; desktopEnabled?: boolean;
    desktopExcludedDisplays?: string[]; desktopDisplayKnownDisplays?: string[]; desktopDisplayRevision?: string; desktopDisplayHostRevision?: string}, origin: string) {
    const update = this.settingsWrites.then(async () => {
      if (this.stopped) throw Error("工作台正在关闭");
      const saved = await this.store.getPlatformRecord("browser.workbench");
      await this.store.setPlatformRecord("browser.workbench", {
        enabled: saved?.value.enabled === true,
        showWorkbench: saved?.value.showWorkbench === true,
        desktopEnabled: saved?.value.desktopEnabled === true,
        ...(Array.isArray(saved?.value.desktopExcludedDisplays) ? {desktopExcludedDisplays: saved!.value.desktopExcludedDisplays.filter((key): key is string => typeof key === "string")} : {}),
        ...(Array.isArray(saved?.value.desktopDisplayKnownDisplays) ? {desktopDisplayKnownDisplays: saved!.value.desktopDisplayKnownDisplays.filter((key): key is string => typeof key === "string")} : {}),
        ...(typeof saved?.value.desktopDisplayRevision === "string" ? {desktopDisplayRevision: saved.value.desktopDisplayRevision} : {}),
        ...(typeof saved?.value.desktopDisplayHostRevision === "string" ? {desktopDisplayHostRevision: saved.value.desktopDisplayHostRevision} : {}),
        origin: patch.enabled === undefined && typeof saved?.value.origin === "string" ? saved.value.origin : origin,
        ...patch,
      });
      if (this.stopped) return this.status();
      if (patch.showWorkbench !== undefined && patch.showWorkbench !== this.showWorkbench) {
        this.showWorkbench = patch.showWorkbench;
        if (this.showWorkbench) this.workbenchProjection = new AbortController();
        else this.workbenchProjection.abort();
        this.sockets.changed();
      }
      if (patch.enabled !== undefined) {
        this.chrome.setEnabled(patch.enabled);
        if (patch.enabled) this.auth.startWatching();
      }
      return this.status();
    });
    this.settingsWrites = update.then(() => undefined, () => undefined);
    return update;
  }
  private serializeDisplayMutation<T>(work: () => Promise<T>): Promise<T> {
    const next = this.displayMutationWrites.catch(() => undefined).then(work);
    this.displayMutationWrites = next.then(() => undefined, () => undefined);
    return next;
  }
  private invalidateDisplayInventoryCache() {
    this.displayInventoryEpoch++;
    this.displayInventoryCache = undefined;
  }
  private async loadDisplayInventory(force = false): Promise<DesktopDisplayInventory> {
    const provider = this.options.desktop?.displays;
    if (!provider) throw new FactoryError("CROSSDESK_DISPLAY_UNAVAILABLE", "本机桌面未提供显示器能力");
    const now = this.store.clock.now().getTime();
    const cached = this.displayInventoryCache;
    if (!force && cached && cached.expiresAt > now) return cached.inventory;
    const inFlight = this.displayInventoryInFlight;
    if (inFlight && inFlight.epoch === this.displayInventoryEpoch) return inFlight.promise;
    const epoch = this.displayInventoryEpoch;
    const request = Promise.resolve(provider.call(this.options.desktop!)).then(inventory => {
      if (!inventory || typeof inventory.revision !== "string" || !inventory.revision.trim() || inventory.revision.length > 256 || !Array.isArray(inventory.displays)) {
        throw new FactoryError("CROSSDESK_DISPLAY_INVALID", "本机显示器清单无效");
      }
      const displays = inventory.displays.filter(item => item && typeof item.key === "string" && item.key.trim().length > 0 && item.key.length <= 192 && !/[\r\n]/.test(item.key));
      if (displays.length !== inventory.displays.length || new Set(displays.map(item => item.key)).size !== displays.length) {
        throw new FactoryError("CROSSDESK_DISPLAY_INVALID", "本机显示器清单无效");
      }
      const normalized = {revision:inventory.revision,displays:[...displays]};
      if (epoch === this.displayInventoryEpoch) {
        this.displayInventoryCache = {inventory:normalized, expiresAt:this.store.clock.now().getTime() + DISPLAY_INVENTORY_CACHE_TTL_MS};
      }
      return normalized;
    }).finally(() => {
      if (this.displayInventoryInFlight?.epoch === epoch) this.displayInventoryInFlight = undefined;
    });
    this.displayInventoryInFlight = {epoch,promise:request};
    return request;
  }
  private async displayPolicy(origin: string, forceInventoryRefresh = false): Promise<{revision:string; displays:Array<DesktopDisplay & {excluded:boolean}>; canCreateVirtualDisplay:boolean}> {
    const inventory = await this.loadDisplayInventory(forceInventoryRefresh);
    const displays = inventory.displays;
    const saved = await this.store.getPlatformRecord("browser.workbench");
    const priorExcluded = Array.isArray(saved?.value.desktopExcludedDisplays)
      ? saved!.value.desktopExcludedDisplays.filter((key): key is string => typeof key === "string") : [];
    const priorKnown = Array.isArray(saved?.value.desktopDisplayKnownDisplays)
      ? saved!.value.desktopDisplayKnownDisplays.filter((key): key is string => typeof key === "string") : [];
    const excluded = new Set(priorExcluded);
    const known = new Set(priorKnown);
    const revision = inventory.revision;
    let changed = false;
    for (const item of displays) {
      if (!known.has(item.key)) {
        known.add(item.key);
        excluded.add(item.key);
        changed = true;
      }
    }
    const oldHostRevision = typeof saved?.value.desktopDisplayHostRevision === "string" ? saved.value.desktopDisplayHostRevision : undefined;
    if (oldHostRevision !== inventory.revision) changed = true;
    if (changed || !Array.isArray(saved?.value.desktopExcludedDisplays) || typeof saved?.value.desktopDisplayRevision !== "string") {
      await this.saveSettings({desktopExcludedDisplays:[...excluded].sort(), desktopDisplayKnownDisplays:[...known].sort(),
        desktopDisplayRevision:revision, desktopDisplayHostRevision:inventory.revision}, origin);
    }
    const allowedCount = displays.filter(item => !excluded.has(item.key)).length;
    const currentTabs = this.options.desktop?.tabs?.();
    const surfaceStateNeedsSync = Array.isArray(currentTabs) && currentTabs.length !== allowedCount;
    if (this.options.desktop?.syncDisplayExclusions && (changed || surfaceStateNeedsSync)) {
      await this.options.desktop.syncDisplayExclusions(new Set(excluded), revision);
    }
    const previewBase = this.options.desktop?.previewDisplay
      ? new URL("/api/v1/browser/desktop/displays/", origin).toString()
      : undefined;
    return {revision, canCreateVirtualDisplay:this.options.desktop?.supportsVirtualDisplay?.() === true
      && typeof this.options.desktop?.createVirtualDisplay === "function", displays:displays.map(item => ({...item, excluded:excluded.has(item.key),
      ...(previewBase && {previewUrl:`${previewBase}${encodeURIComponent(item.key)}/preview?revision=${encodeURIComponent(inventory.revision)}`}),
    }))};
  }
  async callback(request: Request) {
    try {
      const ok = request.method === "GET" && await this.auth.callback(new URL(request.url));
      return new Response(ok ? "授权已完成，可以返回工作台。" : "授权未完成或已过期。", {status:ok ? 200 : 400,
        headers:{"content-type":"text/plain; charset=utf-8","cache-control":"no-store","referrer-policy":"no-referrer","content-security-policy":"default-src 'none'" }});
    } catch { return json({error:"授权服务暂不可用"},503); }
  }
  async handle(request: Request, access: Access, socketGuard?: () => Promise<boolean>): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.replace(/^\/api\/(?:v1|async)\/browser\/?/, "").split("/").filter(Boolean);
    // controlPath encodes ':' in managed IDs. Decode the validated socket
    // segments once, after splitting, without treating encoded '/' as a route.
    if (socketGuard && path[0] === "accounts" && path[2] === "tabs") {
      for (const index of [1,3]) {
        if (!path[index]) continue;
        try { path[index] = decodeURIComponent(path[index]); }
        catch { return denied(); }
        if (!/^[A-Za-z0-9][\w.:-]{0,127}$/.test(path[index])) return denied();
      }
    }
    const [op,id,sub,tabId,action] = path;
    const method = request.method;
    if (op === "desktop" && id === "relay") {
      if (!access.admin || method !== "POST" || !this.options.desktop?.relay) return denied();
      const body = await request.json().catch(() => undefined);
      if (!body || typeof body !== "object" || Array.isArray(body)) return json({error:"桌面中继请求无效"},400);
      try { return json(await this.options.desktop.relay(body as Record<string,unknown>)); }
      catch (error) {
        const code = error instanceof FactoryError ? error.code : undefined;
        const message = error instanceof Error ? error.message : "桌面中继不可用";
        return json({ ...(code && {code}), error: message }, 409);
      }
    }
    const browserOrigin=request.headers.get("origin");
    const proxied=browserOrigin !== null && browserOrigin !== url.origin;
    if (proxied && !(this.options.publicOrigin && browserOrigin === new URL(this.options.publicOrigin).origin &&
        (process.env.MAO_AUTH_TOKEN?.trim() || process.env.MAO_AUTH_SCOPES_JSON?.trim()) &&
        request.headers.get("authorization")?.startsWith("Bearer "))) return denied();
    const ticketOrigin=browserOrigin ?? url.origin;
    const body = async (): Promise<Record<string,unknown>> => {
      if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) throw Error("需要 JSON 请求");
      const data = await request.json();
      if (!data || Array.isArray(data) || typeof data !== "object") throw Error("需要 JSON 对象");
      return data as Record<string,unknown>;
    };
    try {
      await this.restored;
      if (op === "authorizations") {
        if (!id && method === "POST") {
          if (!access.admin && !access.mailbox) return denied();
          const stored = await (access.transaction ?? this.store).getPlatformRecord("browser.workbench");
          const origin = this.options.publicOrigin ?? (access.mailbox && typeof stored?.value.origin === "string" ? stored.value.origin : url.origin);
          const payload = await body();
          const invalid = resourceArgumentError("browser.authorization.start", payload);
          if (invalid) return json(invalid,400);
          let spec;
          try {
            spec = loginSpec(payload,new URL(browserCallbackPath,origin).href,this.options.localTest);
          } catch {
            return json({code:"BROWSER_AUTHORIZATION_INVALID",error:"请检查授权地址和登录验证规则"},400);
          }
          const signal = await getPendingBusinessResourceSignal((access.transaction ?? this.store).db,spec.signalId);
          if (!signal || ((access.mailbox || access.inboxId) && signal.foreman_inbox_id !== access.inboxId) || signal.project_id !== spec.projectId || !await access.canProject(spec.projectId)) {
            return access.mailbox ? json({code:"RESOURCE_SIGNAL_UNAVAILABLE",error:"本轮没有此资源申请"},403) : denied();
          }
          if (!signal.names.includes(spec.name)) return access.mailbox ? json({code:"RESOURCE_NAME_INVALID",error:"资源名与本轮申请不匹配"},403) : denied();
          if (signal.operatorLogin) return json({code:"BROWSER_AUTHORIZATION_ALREADY_REQUESTED",error:"本次申请已有浏览器授权卡"},409);
          if (signal.ordinary) {
            if (!access.mailbox || signal.foreman_status !== "claimed" || spec.mode !== "web") return denied();
            const store = access.transaction ?? this.store;
            if ((await store.getProject(spec.projectId))?.businessSystemId !== signal.business_system_id) return denied();
            const db = store.db;
            const decided = await db.query("SELECT 1 FROM business_resource_resolutions WHERE signal_id=?").get(signal.id);
            const ticket = await db.query<{config:string}>("SELECT config FROM browser_authorizations WHERE id=?").get(signal.id);
            if (decided || (ticket && ticket.config !== JSON.stringify(spec))) {
              return json({code:"BROWSER_AUTHORIZATION_ALREADY_REQUESTED",error:"本次申请已有授权或其他资源绑定"},409);
            }
          }
          if (!this.chrome.hasAccount(spec.accountId)) {
            if (typeof payload.accountName !== "string" || !payload.accountName.trim()) return json({code:"BROWSER_ACCOUNT_NAME_REQUIRED",error:"新账号需要提供名称"},400);
            this.chrome.createAccount({id:spec.accountId,name:payload.accountName});
          }
          return json(await this.auth.start(spec,access.transaction,access.afterCommit,signal.ordinary),201);
        }
        const listing = !id && method === "GET";
        if (listing || sub === "health") {
          if (!listing && (method !== "POST" || path.length !== 3 || !/^[\w-]{1,96}$/.test(id))) return denied();
          const turn = browserHealthTurns.get(request);
          if (access.mailbox ? !turn || !access.inboxId || turn.inboxId !== access.inboxId : !access.admin) return denied();
          const input = listing ? Object.fromEntries(url.searchParams) : await body();
          const projectId = input.projectId;
          if (typeof projectId !== "string" || !await access.canProject(projectId) || (turn && turn.projectId !== projectId)) return denied();
          const store = access.transaction ?? this.store;
          const systemId = (await store.getProject(projectId))?.businessSystemId;
          if (!systemId || (turn && turn.systemId !== systemId)) return denied();
          if (listing) {
            const name = url.searchParams.get("name") ?? undefined;
            const after = url.searchParams.get("after") ?? "";
            if (after.length > 96 || (name !== undefined && (!name.trim() || name.length > 96))) return json({error:"查询参数无效"},400);
            return json(await listBrowserHealthTargets(store.db,this.chrome,projectId,systemId,after,name));
          }
          const result = await browserHealthOperation(store.db,this.chrome,id,projectId,systemId,input);
          if (result === "denied") return denied();
          if (result === "invalid") return json({code:"BROWSER_HEALTH_RULE_INVALID",error:"请检查在线检查规则与授权站点"},400);
          return json(result);
        }
        if (!id) return json({error:"找不到授权事项"},404);
        if ((sub === "cancel" || sub === "confirm-login") && !tabId && method === "POST" &&
            (!access.admin || access.mailbox || !/^[\w-]{1,96}$/.test(id))) return denied();
        if (sub === "status-ticket" && !tabId && method === "POST") {
          if (access.mailbox || !/^[\w-]{1,96}$/.test(id)) return denied();
          const readStatus = () => this.auth.cardStatus(id, access.canProject, access.admin);
          if (!await readStatus()) return denied();
          const ticket = this.sockets.authorizationTicket(ticketOrigin, readStatus);
          return ticket ? json(ticket) : json({error:"授权状态正在重新连接"},503);
        }
        const row = await (access.transaction ?? this.store).db.query<{config:string; status:string; tab_id:string; expires:string}>("SELECT config,status,tab_id,expires FROM browser_authorizations WHERE id=?").get(id);
        if (!row) return json({error:"找不到授权事项"},404);
        const spec = JSON.parse(row.config);
        if (!await access.canProject(spec.projectId)) return denied();
        if (sub === "confirm-login" && !tabId && method === "POST") {
          if (Object.keys(await body()).length) return json({error:"此操作只接受空 JSON 对象"},400);
          const result = await this.auth.confirmLogin(id,spec.projectId);
          if (result === "denied") return denied();
          if (result === "conflict") return json({code:"BROWSER_LOGIN_NOT_CONFIRMABLE",error:"请在此授权关联的业务页面确认登录"},409);
          return json({confirmed:true});
        }
        if (sub === "cancel" && !tabId && method === "POST") {
          if (Object.keys(await body()).length) return json({error:"此操作只接受空 JSON 对象"},400);
          const result = await this.auth.cancel(id,spec.projectId,"human");
          if (result === "denied") return denied();
          if (result === "conflict") return json({code:"BROWSER_AUTHORIZATION_ENDED",error:"授权事项已结束或正在完成"},409);
          return json({status:"cancelled"});
        }
        if ((sub === "focus" || sub === "return" || sub === "workbench-ticket" || sub === "open-verification" || sub === "verification") && !tabId && method === "POST") {
          const configure = sub === "verification";
          if (!/^[\w-]{1,96}$/.test(id) || (configure ? !access.admin && !access.mailbox : !access.admin || access.mailbox)) return denied();
          if (sub === "workbench-ticket" && !browserOrigin) return denied();
          const input = await body();
          if (configure ? Object.keys(input).some(key => !["origin", "pathPrefix", "selector"].includes(key)) : Object.keys(input).length) {
            return json({error:"此操作的授权参数无效"},400);
          }
          const store = access.transaction ?? this.store;
          const current = async () => {
            const [signal, card, live] = await Promise.all([
              getPendingBusinessResourceSignal(store.db, spec.signalId),
              store.db.query<{status:string; project_id:string}>(
                "SELECT status,project_id FROM human_action_cards WHERE source_ref=? AND kind='browser_authorization'",
              ).get(id),
              store.db.query<{status:string; expires:string; config:string}>(
                "SELECT status,expires,config FROM browser_authorizations WHERE id=?",
              ).get(id),
            ]);
            return Boolean(await access.canProject(spec.projectId) &&
              signal && signal.project_id === spec.projectId && signal.names.includes(spec.name) &&
              (!access.inboxId || signal.foreman_inbox_id === access.inboxId) &&
              card && card.project_id === spec.projectId && ["open","claimed"].includes(card.status) &&
              live?.status === "pending" && live.config === row.config && live.expires > store.timestamp());
          };
          if (!await current()) return denied();
          if (configure) return json(await this.auth.configureVerification(id,input,store,access.afterCommit));
          if (sub === "open-verification") return json(await this.auth.openVerification(id,current));
          if (sub === "return") return json(this.auth.returnNative(id));
          if (sub === "workbench-ticket") {
            const selected = await this.auth.nativeTabScope(id);
            if (!selected.tabIds.length) await this.auth.openAuthorizationTab(id,current);
            const scope = {
              id, accountId: selected.accountId, expiresAt: row.expires.startsWith("9999-") ? Infinity : Date.parse(row.expires), current,
              progress: async () => {
                const verification = await this.auth.progress(id,true);
                const canConfirmLogin = await this.auth.canConfirmLogin(id);
                return { verification, canOpenVerification: Boolean(verification), canConfirmLogin };
              },
              tabs: async () => {
                const live = await this.auth.nativeTabScope(id);
                if (live.accountId !== selected.accountId) return [];
                const tabs = await this.chrome.tabs(live.accountId);
                return live.tabIds.flatMap(tabId => tabs.find(tab => tab.id === tabId) ?? []);
              },
            };
            const ticket = this.sockets.authorizationWorkbenchTicket(ticketOrigin, scope, async (path,payload,guard,owner) => {
              const target = /^\/accounts\/([^/]+)\/tabs\/([^/]+)\/(input|file-upload|clipboard|permission|cdp|script)$/.exec(path);
              if (!target || !payload || typeof payload !== "object" || Array.isArray(payload)) return denied();
              const account = decodeURIComponent(target[1]);
              const tab = decodeURIComponent(target[2]);
              if (account !== scope.accountId) return denied();
              if (!guard || !await guard()) return denied();
              const {token,input} = payload as Record<string,unknown>;
              if (typeof token !== "string") return denied();
              if (target[3] === "input") {
                await this.chrome.input(account,tab,token,input as BrowserInput,guard,owner);
                return json({ok:true});
              }
              const capabilityInput = input && typeof input === "object" && !Array.isArray(input)
                ? input as Record<string, unknown> : undefined;
              if (!capabilityInput) return denied();
              const capabilityOp = target[3] === "cdp" ? "browser.cdp.send" : target[3] === "script" ? "browser.script.evaluate"
                : target[3] === "clipboard" ? (capabilityInput.action === "paste" ? "browser.clipboard.write" : `browser.clipboard.${String(capabilityInput.action ?? "read")}`)
                  : target[3] === "permission" ? `browser.permission.${String(capabilityInput.operation ?? "get")}` : undefined;
              if (capabilityOp) return json(await performBrowserCapability(this.chrome,account,tab,token,capabilityOp,capabilityInput,{origins:[new URL(spec.entry).origin,...(spec.businessOrigin ? [spec.businessOrigin] : [])],allowBrowserScope:false}));
              const extended = this.chrome as unknown as {
                cdp?: (accountId:string, tabId:string, token:string, value:Record<string,unknown>) => Promise<unknown>;
                scriptEvaluate?: (accountId:string, tabId:string, token:string, value:Record<string,unknown>) => Promise<unknown>;
                fileStage?: (value:Record<string,unknown>) => Promise<unknown>;
                fileUpload?: (accountId:string, tabId:string, token:string, value:Record<string,unknown>) => Promise<unknown>;
                clipboard?: (accountId:string, tabId:string, token:string, value:Record<string,unknown>) => Promise<unknown>;
                permission?: (accountId:string, tabId:string, token:string, value:Record<string,unknown>) => Promise<unknown>;
              };
              if (target[3] === "file-upload" && typeof capabilityInput.phase === "string" && extended.fileStage) return json(await this.chrome.fileStage(capabilityInput));
              const operation = target[3] === "cdp" ? extended.cdp : target[3] === "script" ? extended.scriptEvaluate
                : target[3] === "file-upload" ? extended.fileUpload : target[3] === "clipboard" ? extended.clipboard : extended.permission;
              if (!operation) return json({code:"BROWSER_CAPABILITY_UNAVAILABLE",error:"当前浏览器运行时尚未提供此能力"},501);
              return json(await operation.call(this.chrome,account,tab,token,capabilityInput));
            });
            return ticket ? json(ticket) : json({error:"工作台正在重新连接"},503);
          }
          return json(await this.auth.focusNative(id, undefined, current));
        }
        if ((sub === "presentation" || sub === "action") && !tabId && method === "POST") {
          if (sub === "action" ? (!access.admin || access.mailbox) : (!access.admin && !access.mailbox)) return denied();
          const store=access.transaction ?? this.store;
          const check=async()=>{
            const signal=await getPendingBusinessResourceSignal(store.db,spec.signalId);
            const card=await store.db.query<{status:string}>("SELECT status FROM human_action_cards WHERE source_ref=? AND kind='browser_authorization'").get(id);
            const live=await store.db.query<{status:string;expires:string}>("SELECT status,expires FROM browser_authorizations WHERE id=?").get(id);
            return !!signal && (!access.inboxId || signal.foreman_inbox_id === access.inboxId) &&
              !!card && ["open","claimed"].includes(card.status) && live?.status === "pending" && live.expires > store.timestamp();
          };
          if (!await check()) return denied();
          const location=await this.auth.location(id,access.transaction);
          const businessOrigin = webBusinessOrigin(spec);
          const target={account:spec.accountId,tab:location.tabId,origins:[new URL(spec.entry).origin,...(businessOrigin ? [businessOrigin] : [])]};
          const input=await body();
          if (sub==="presentation") return json(await this.auth.actions.present(id,target,input.actions,store,access.afterCommit));
          return json(await this.auth.actions.act(id,target,input,async()=>await check() && (await this.auth.location(id)).tabId===target.tab));
        }
        if (sub === "step" && method === "POST" && (access.admin || access.mailbox)) {
          const store = access.transaction ?? this.store;
          const signal = await getPendingBusinessResourceSignal(store.db,spec.signalId);
          if (!signal || access.inboxId && signal.foreman_inbox_id !== access.inboxId || row.status !== "pending" || row.expires <= this.store.timestamp()) return denied();
          const input = await body();
          const location = await this.auth.location(id,access.transaction);
          const businessOrigin = webBusinessOrigin(spec);
          const origins = [new URL(spec.entry).origin, ...(businessOrigin ? [businessOrigin] : [])];
          const privateTab = await this.chrome.observe(spec.accountId,location.tabId,undefined,{origins});
          const owner = await this.chrome.claim(spec.accountId,privateTab.id,{kind:"agent",id:"auth:"+id,origins});
          try {
            const operation = input.operation;
            let command: BrowserAction;
            if (operation === "snapshot") command = {type:"snapshot"};
            else if (operation === "click" && typeof input.selector === "string") command = {type:"click",selector:input.selector};
            else if (operation === "press" && input.key === "Enter") command={type:"press",key:"Enter"};
            else if (operation === "fill" && typeof input.selector === "string" && typeof input.text === "string") command={type:"fill",selector:input.selector,text:input.text};
            else if (operation === "fill_code" && spec.codeSelector && typeof input.resourceId === "string") {
              const source = await store.getSecretRequest(input.resourceId);
              if (!source || source.status !== "available" || source.projectId !== spec.projectId ||
                source.metadata.kind !== "one-time-code" || source.metadata.accountId !== spec.accountId || source.metadata.origin !== new URL(privateTab.url).origin) return denied();
              const code = await this.secret.get(source.vaultRef);
              if (!code) throw Error("本次登录码已失效");
              command={type:"fill",selector:spec.codeSelector,text:code};
            } else return json({error:"未知的授权操作"},400);
            const result=await this.chrome.perform(spec.accountId,privateTab.id,owner.token,command);
            return json({status:"pending", ...(operation === "snapshot" ? {elements:result.elements,cardReceipt:await this.auth.actions.receipt(id,store)} : {})});
          } finally { await this.chrome.release(spec.accountId,privateTab.id,owner.token); }
        }
        if (sub === "code" && method === "POST" && (access.admin || access.mailbox)) {
          const input = await body();
          if (typeof input.value !== "string") return json({error:"请输入本次验证码"},400);
          if (access.inboxId && (await getPendingBusinessResourceSignal(this.store.db,spec.signalId))?.foreman_inbox_id !== access.inboxId) return denied();
          await this.auth.enterCode(id,input.value);
          return json({accepted:true});
        }
        if (method === "GET" && !sub && access.admin) return json(await this.auth.location(id));
        return denied();
      }
      if (!access.admin || access.mailbox) return denied();
      if (op === "socket-ticket" && method === "POST") {
        await body();
        const issued=this.sockets.ticket(ticketOrigin,(path,payload,guard) => this.handle(new Request(url.origin + "/api/v1/browser" + path, {
          method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(payload ?? {})
        }),access,guard));
        // A draining keep-alive connection can outlive the listener which issued its tickets.
        return Response.json(issued ?? {error:"工作台正在重新连接"},{status:issued ? 200 : 503,
          headers:{"cache-control":"no-store","connection":"close"}});

      }
      if (op === "desktop" && method === "POST" && !id) {
        if (!this.options.desktop || !browserOrigin || this.stopped) return denied();
        const payload = await body();
        if (typeof payload.enabled !== "boolean" || Object.keys(payload).length !== 1) return denied();
        if (!payload.enabled) {
          await this.saveSettings({desktopEnabled:false},url.origin);
          await this.options.desktop.disable();
          return json({ desktop:this.options.desktop.status() });
        }
        await this.saveSettings({desktopEnabled:true},url.origin);
        try {
          await this.options.desktopReady?.();
          await this.options.desktop.enable();
          return json({ desktop:this.options.desktop.status() });
        } catch (error) {
          return json({ ...desktopEnableError(error), desktop:this.options.desktop.status() }, 409);
        }
      }
      if (op === "desktop" && id === "displays" && sub && tabId === "preview" && method === "GET") {
        if (!access.admin || access.mailbox || this.stopped || !this.options.desktop?.previewDisplay) return denied();
        let key: string;
        try { key = decodeURIComponent(sub); } catch { return json({error:"显示器预览参数无效"},400); }
        const revision = url.searchParams.get("revision");
        if (!key || key.length > 192 || /[\r\n]/.test(key) || !revision || revision.length > 256 || /[\r\n]/.test(revision))
          return json({error:"显示器预览参数无效"},400);
        try {
          // A preview is read-only. Reconciliation here could apply a stale
          // exclusion list between a successful attach and its policy commit.
          const current = await this.loadDisplayInventory();
          if (revision !== current.revision) return json({code:"CROSSDESK_DISPLAY_REVISION_STALE",error:desktopEnableMessages.CROSSDESK_DISPLAY_REVISION_STALE,
            revision:current.revision},409);
          if (!current.displays.some(item => item.key === key)) return json({code:"CROSSDESK_DISPLAY_NOT_FOUND",error:desktopEnableMessages.CROSSDESK_DISPLAY_NOT_FOUND,
            revision:current.revision},409);
          const preview = await this.options.desktop.previewDisplay(key, revision);
          const bitmap = desktopBitmap({...preview, frame:1, generation:"display-preview"},480,270);
          return new Response(bitmap,{status:200,headers:{"content-type":"image/bmp","cache-control":"no-store","x-content-type-options":"nosniff"}});
        } catch (error) {
          return json({...desktopEnableError(error),desktop:this.options.desktop.status()},409);
        }
      }
      if (op === "desktop" && id === "displays" && method === "GET") {
        if (!access.admin || access.mailbox || this.stopped) return denied();
        try { return json(await this.displayPolicy(url.origin)); }
        catch (error) { return json({ ...desktopEnableError(error), desktop:this.options.desktop?.status() ?? "off" }, 409); }
      }
      if (op === "desktop" && id === "exclusions" && method === "POST") {
        if (!access.admin || access.mailbox || !browserOrigin || this.stopped) return denied();
        const payload = await body();
        if (typeof payload.revision !== "string" || !payload.revision.trim() || payload.revision.length > 256 || /[\r\n]/.test(payload.revision) ||
            typeof payload.key !== "string" || !payload.key.trim() || payload.key.length > 192 || /[\r\n]/.test(payload.key) ||
            typeof payload.excluded !== "boolean" || Object.keys(payload).some(key => !["revision","key","excluded"].includes(key))) {
          return json({error:"显示器排除参数无效"},400);
        }
        const displayRevision = payload.revision as string;
        const displayKey = payload.key as string;
        const desiredExcluded = payload.excluded as boolean;
        try {
          return await this.serializeDisplayMutation(async () => {
            let current = await this.displayPolicy(url.origin, true);
            if (displayRevision !== current.revision) return json({code:"CROSSDESK_DISPLAY_REVISION_STALE",error:desktopEnableMessages.CROSSDESK_DISPLAY_REVISION_STALE,revision:current.revision,displays:current.displays},409);
            let display = current.displays.find(item => item.key === displayKey);
            if (!display) return json({code:"CROSSDESK_DISPLAY_NOT_FOUND",error:desktopEnableMessages.CROSSDESK_DISPLAY_NOT_FOUND,revision:current.revision,displays:current.displays},409);
            for (let attempt = 0; attempt < 2; attempt++) {
              try {
                // Apply the Host-side surface change before committing MAO policy.
                // If a per-display surface cannot start, keep the display excluded so
                // a failed retry never advertises an unavailable MCU capability.
                this.invalidateDisplayInventoryCache();
                const applied = this.options.desktop?.setDisplayExcluded
                  ? await this.options.desktop.setDisplayExcluded(displayKey, desiredExcluded, current.revision)
                  : undefined;
                // The Host may have refreshed its topology while applying the
                // surface change. Force the next policy/preview request to
                // observe the Host-owned revision instead of the old cache.
                this.invalidateDisplayInventoryCache();
                if (applied && applied.revision !== current.revision) {
                  current = await this.displayPolicy(url.origin, true);
                  display = current.displays.find(item => item.key === displayKey);
                  if (!display) return json({code:"CROSSDESK_DISPLAY_NOT_FOUND",error:desktopEnableMessages.CROSSDESK_DISPLAY_NOT_FOUND,revision:current.revision,displays:current.displays},409);
                }
                const saved = await this.store.getPlatformRecord("browser.workbench");
                const excluded = new Set<string>(Array.isArray(saved?.value.desktopExcludedDisplays)
                  ? saved!.value.desktopExcludedDisplays.filter((key): key is string => typeof key === "string") : []);
                if (desiredExcluded) excluded.add(displayKey); else excluded.delete(displayKey);
                const updated = await this.saveSettings({desktopExcludedDisplays:[...excluded].sort()}, url.origin);
                return json({...current, displays:current.displays.map(item => item.key === displayKey ? {...item,excluded:desiredExcluded} : item), ...updated});
              } catch (error) {
                if (attempt !== 0 || !(error instanceof FactoryError) || error.code !== "CROSSDESK_DISPLAY_REVISION_STALE") throw error;
                // A virtual-display topology refresh can race the Host attach.
                // Refresh once and retry against the new Host-owned revision.
                current = await this.displayPolicy(url.origin, true);
                display = current.displays.find(item => item.key === displayKey);
                if (!display) return json({code:"CROSSDESK_DISPLAY_NOT_FOUND",error:desktopEnableMessages.CROSSDESK_DISPLAY_NOT_FOUND,revision:current.revision,displays:current.displays},409);
              }
            }
            throw new FactoryError("CROSSDESK_DISPLAY_REVISION_STALE", desktopEnableMessages.CROSSDESK_DISPLAY_REVISION_STALE);
          });
          } catch (error) {
            return json({ ...desktopEnableError(error, "set_display_excluded"), displayKey, displayRevision,
              desiredExcluded, desktop:this.options.desktop?.status() ?? "off" }, 409);
          }
      }
      if (op === "desktop" && id === "virtual-displays" && method === "POST") {
        if (!access.admin || access.mailbox || !browserOrigin || this.stopped) return denied();
        if (this.options.desktop?.supportsVirtualDisplay?.() !== true || !this.options.desktop?.createVirtualDisplay) {
          return json({code:"CROSSDESK_VIRTUAL_DISPLAY_UNSUPPORTED",error:desktopEnableMessages.CROSSDESK_VIRTUAL_DISPLAY_UNSUPPORTED,
            desktop:this.options.desktop?.status() ?? "off"},409);
        }
        const payload = await body();
        const width = payload.width === undefined ? 1920 : typeof payload.width === "number" ? payload.width : NaN;
        const height = payload.height === undefined ? 1080 : typeof payload.height === "number" ? payload.height : NaN;
        if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 640 || width > 7680 || height < 480 || height > 4320
          || Object.keys(payload).some(key => !["width","height"].includes(key))) return json({error:"虚拟显示器尺寸无效"},400);
        try {
          await this.options.desktop.createVirtualDisplay(width as number,height as number);
          this.invalidateDisplayInventoryCache();
          return json(await this.displayPolicy(url.origin, true));
        } catch (error) {
          const failure = desktopEnableError(error, "create_virtual_display");
          // A VDD request can reach the elevated owner before Windows finishes
          // publishing the new monitor. Refresh the inventory in the error
          // response so the Web page can immediately show a display that did
          // become visible, while retaining the original 409 diagnostic.
          this.invalidateDisplayInventoryCache();
          try {
            const inventory = await this.displayPolicy(url.origin, true);
            return json({...failure, ...inventory, desktop:this.options.desktop?.status() ?? "off"}, 409);
          } catch {
            return json({...failure, desktop:this.options.desktop?.status() ?? "off"}, 409);
          }
        }
      }
      if (op === "desktop" && id === "virtual-displays" && sub && method === "DELETE") {
        const desktop = this.options.desktop;
        const destroyVirtualDisplay = desktop?.destroyVirtualDisplay?.bind(desktop);
        if (!access.admin || access.mailbox || !browserOrigin || this.stopped || !destroyVirtualDisplay) return denied();
        let displayKey: string;
        try { displayKey = decodeURIComponent(sub); } catch { return json({error:"虚拟显示器参数无效"},400); }
        const displayRevision = url.searchParams.get("revision");
        if (!displayKey || displayKey.length > 192 || /[\r\n]/.test(displayKey) ||
            !displayRevision || displayRevision.length > 256 || /[\r\n]/.test(displayRevision))
          return json({error:"虚拟显示器参数无效"},400);
        try {
          return await this.serializeDisplayMutation(async () => {
            let current = await this.displayPolicy(url.origin, true);
            for (let attempt = 0; attempt < 2; attempt++) {
              const display = current.displays.find(item => item.key === displayKey);
              if (!display) return json({code:"CROSSDESK_DISPLAY_NOT_FOUND",error:desktopEnableMessages.CROSSDESK_DISPLAY_NOT_FOUND,
                revision:current.revision,displays:current.displays},409);
              if (display.kind !== "virtual") return json({code:"CROSSDESK_VIRTUAL_DISPLAY_REQUIRED",error:"只能关闭虚拟显示器",
                revision:current.revision,displays:current.displays},400);
              if (displayRevision !== current.revision) return json({code:"CROSSDESK_DISPLAY_REVISION_STALE",error:desktopEnableMessages.CROSSDESK_DISPLAY_REVISION_STALE,
                revision:current.revision,displays:current.displays},409);
              try {
                await destroyVirtualDisplay(displayKey,current.revision);
                this.invalidateDisplayInventoryCache();
                return json(await this.displayPolicy(url.origin, true));
              } catch (error) {
                if (attempt !== 0 || !(error instanceof FactoryError) || error.code !== "CROSSDESK_DISPLAY_REVISION_STALE") throw error;
                current = await this.displayPolicy(url.origin, true);
              }
            }
            throw new FactoryError("CROSSDESK_DISPLAY_REVISION_STALE", desktopEnableMessages.CROSSDESK_DISPLAY_REVISION_STALE);
          });
        } catch (error) {
          return json({ ...desktopEnableError(error, "destroy_virtual_display"), displayKey, displayRevision,
            desktop:this.options.desktop?.status() ?? "off" }, 409);
        }
      }
      if (op === "status" && method === "GET") return json(this.status());
      if (op === "settings" && method === "POST") {
        const {enabled,showWorkbench} = await body();
        if ((enabled === undefined && showWorkbench === undefined)
          || (enabled !== undefined && typeof enabled !== "boolean")
          || (showWorkbench !== undefined && typeof showWorkbench !== "boolean")) return json({error:"浏览器设置无效"},400);
        const patch = {
          ...(typeof enabled === "boolean" ? {enabled} : {}),
          ...(typeof showWorkbench === "boolean" ? {showWorkbench:true} : {}),
        };
        return json(await this.saveSettings(patch,url.origin));
      }
      if (op === "retry" && method === "POST") { await body(); this.chrome.retry(); return json(this.status()); }
      if (op === "workspace" && method === "GET") {
        // A local CrossDesk surface is an explicit workbench target. It stays
        // visible when the browser workspace is hidden so enabling desktop
        // control remains sufficient to open and watch that surface.
        if (!this.showWorkbench && !this.options.desktop?.tab()) return workbenchHidden();
        const projection = this.workbenchProjection.signal;
        const tabs = await this.chrome.workspaceTabs();
        if (projection.aborted && !this.options.desktop?.tab()) return workbenchHidden();
        const desktopTabs = this.options.desktop?.tabs?.() ?? (this.options.desktop?.tab() ? [this.options.desktop.tab()!] : []);
        return json({tabs:[...tabs.tabs,...desktopTabs],defaultAccountId:tabs.defaultAccountId});
      }
      if (op === "accounts" && !id) {
        if (method === "GET") return json(await signedInBrowserAccounts(this.store,this.chrome));
        if (method === "POST") return json(await this.chrome.createAccount({name:String((await body()).name ?? "")}),201);
      }
      if (op === "accounts" && id && sub === "tabs") {
        if (method === "GET" && !tabId) return json(await this.chrome.tabs(id));
        if (method === "POST" && !tabId) {
          if (!socketGuard || !await socketGuard()) return denied();
          const payload = await body();
          if (id === "workspace-default" && !this.chrome.hasAccount(id)) this.chrome.createAccount({id, name:"默认浏览器"});
          return json(await this.chrome.openTab(id,String(payload.url ?? "about:blank"),undefined,false,undefined,false,"human"),201);
        }
        if (tabId && (action === "frame" || action === "stream") && method === "GET") {
          if (!this.showWorkbench) return workbenchHidden();
          const projection = this.workbenchProjection.signal;
          await this.chrome.openTab(id,undefined,tabId,true);
          if (projection.aborted) return workbenchHidden();
          const width = Number(url.searchParams.get("width")), height = Number(url.searchParams.get("height"));
          const requestedScale = Number(url.searchParams.get("scale")) || 1;
          const viewport = width > 0 && height > 0 && width <= 8192 && height <= 8192 && Number.isInteger(width) && Number.isInteger(height)
            ? { width, height, scale: Math.min(3, Math.max(1,requestedScale), Math.sqrt(16777216/(width*height))) } : undefined;
          if (action === "stream") {
            if (!viewport) return json({error:"需要有效的页面尺寸"},400);
            const stream = await this.chrome.screencast(id,tabId,undefined,AbortSignal.any([request.signal,projection])).catch(error => {
              if (!projection.aborted) throw error;
              return undefined;
            });
            if (!stream || projection.aborted) return workbenchHidden();
            return new Response(stream, {headers:{"content-type":"application/octet-stream","cache-control":"no-store, no-transform",
              "x-accel-buffering":"no","x-content-type-options":"nosniff","cross-origin-resource-policy":"same-origin"}});
          }
          const frame = await this.chrome.capture(id,tabId);
          if (projection.aborted) return workbenchHidden();
          return new Response(new Uint8Array(frame.bytes),{headers:{"content-type":"image/png","cache-control":"no-store",
            "x-viewport-width":String(frame.width),"x-viewport-height":String(frame.height),"cross-origin-resource-policy":"same-origin"}});
        }
        if (tabId && method === "POST") {
          if (!socketGuard || !await socketGuard()) return denied();
          const b = await body();
          if (action === "close") {
            if (typeof b.token !== "string") {
              if (b.token !== undefined) return denied();
              await this.chrome.closeTab(id,tabId,undefined,socketGuard);
              return json({closed:true});
            }
            await this.chrome.closeTab(id,tabId,b.token);
            return json({closed:true});
          }
          if (action === "navigate" && typeof b.token !== "string") {
            if (b.token !== undefined || typeof b.url !== "string") return denied();
            return json(await this.chrome.navigateBlank(id,tabId,b.url,socketGuard));
          }
          if (typeof b.token !== "string") return denied();
          if (action === "input") await this.chrome.input(id,tabId,b.token,b.input as BrowserInput,socketGuard);
          else if (action === "navigate") await this.chrome.navigate(id,tabId,String(b.url ?? ""),b.token);
          else {
            const extended = this.chrome as unknown as {
              cdp?: (accountId:string, tabId:string, token:string, input:Record<string,unknown>) => Promise<unknown>;
              scriptEvaluate?: (accountId:string, tabId:string, token:string, input:Record<string,unknown>) => Promise<unknown>;
              target?: (accountId:string, tabId:string, token:string, input:Record<string,unknown>) => Promise<unknown>;
              fileStage?: (input:Record<string,unknown>) => Promise<unknown>;
              fileUpload?: (accountId:string, tabId:string, token:string, input:Record<string,unknown>) => Promise<unknown>;
              fileDownload?: (accountId:string, tabId:string, token:string, input:Record<string,unknown>) => Promise<unknown>;
              clipboard?: (accountId:string, tabId:string, token:string, input:Record<string,unknown>) => Promise<unknown>;
              permission?: (accountId:string, tabId:string, token:string, input:Record<string,unknown>) => Promise<unknown>;
            };
            const input = b as Record<string,unknown>;
            const capabilityOp = action === "cdp" ? "browser.cdp.send" : action === "script" ? "browser.script.evaluate"
              : action === "clipboard" ? (input.action === "paste" ? "browser.clipboard.write" : `browser.clipboard.${String(input.action ?? "read")}`)
                : action === "permission" ? `browser.permission.${String(input.operation ?? "get")}`
                  : action === "target" ? `browser.target.${String(input.operation ?? "list")}` : undefined;
            if (capabilityOp) return json(await performBrowserCapability(this.chrome, id, tabId, b.token, capabilityOp, input, { origins: ["*"], allowBrowserScope: true }));
            if (action === "file-upload" && typeof input.phase === "string" && extended.fileStage) {
              return json(await extended.fileStage(input));
            }
            const operation = action === "cdp" ? extended.cdp : action === "script" ? extended.scriptEvaluate
              : action === "target" ? extended.target : action === "clipboard" ? extended.clipboard
                : action === "permission" ? extended.permission : action === "file-download" ? extended.fileDownload : extended.fileUpload;
            if (!operation) return json({code:"BROWSER_CAPABILITY_UNAVAILABLE",error:"当前浏览器运行时尚未提供此能力"},501);
            if (action === "file-upload" && !input.fileHandle && typeof input.base64 === "string") {
              if (input.base64.length > 128 * 1024 * 1024) return json({error:"上传文件过大"},413);
              const staged = extended.fileStage ? await extended.fileStage({
                kind: "inline", name: input.name, mimeType: input.mimeType, base64: input.base64,
              }) : undefined;
              if (!staged) return json({code:"BROWSER_CAPABILITY_UNAVAILABLE",error:"当前浏览器运行时尚未提供文件暂存能力"},501);
              input.fileHandle = (staged as {id?:unknown}).id;
            }
            return json(await operation.call(this.chrome,id,tabId,b.token,input));
          }
          return json({ok:true});
        }
      }
      return json({error:"浏览器操作不存在"},404);
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
      if (code === "BROWSER_ACCOUNT_INVALID") return json({error:"浏览器账号名称或标识无效",code},400);
      if (code === "BROWSER_NATIVE_DESKTOP_UNAVAILABLE" || code === "BROWSER_NATIVE_AUTHORIZATION_DEFERRED" ||
          code === "BROWSER_NATIVE_AUTHORIZATION_ACTIVE") return json({error:message,code},409);
      // Transport diagnostics can contain navigated URLs and short-lived OAuth parameters.
      return json({error: /^[\u3400-\u9fff\w ：，。·-]{1,128}$/u.test(message) ? message : "浏览器操作未完成，请检查账号、标签页和控制权"},409);
    }
  }
}
