import { useLocale, documentLocale } from "../locale";
import { tr } from "../translations";
import { useEffect, useMemo, useRef, useState } from "react";
import type { DevelopmentRepositorySummary } from "./DevelopmentPage";
import {
  ApiError,
  createDevelopmentRemote,
  createDevelopmentRepository,
  listDevelopmentRepositories,
  reconcileDevelopmentRemote,
  startDevelopmentRepositoryOAuth,
  verifyDevelopmentRepository,
  type DevelopmentRepositoryRecord,
} from "../api";

type Provider = "github" | "gitlab";
type Purpose = "main" | "frontend" | "backend" | "infrastructure" | "docs" | "other";

export type RepositoryBindingPanelProps = {
  projectId: string;
  readOnly?: boolean;
  onChanged?: (repositories: DevelopmentRepositoryRecord[]) => void;
};

const text = (record: DevelopmentRepositoryRecord, key: string, fallback = "") => {
  const value = record[key] ?? record.payload?.[key];
  return typeof value === "string" ? value : fallback;
};
const bool = (record: DevelopmentRepositoryRecord, key: string, fallback = false) => {
  const value = record[key] ?? record.payload?.[key];
  return typeof value === "boolean" ? value : fallback;
};
const status = (record: DevelopmentRepositoryRecord) => text(record, "verificationStatus", text(record, "status", "unverified"));

export function repositorySummary(record: DevelopmentRepositoryRecord): DevelopmentRepositorySummary {
  return {
    id: record.id, name: text(record, "name", text(record, "repository", record.id)),
    provider: text(record, "provider") === "gitlab" ? "gitlab" : "github",
    purpose: text(record, "purpose", "other"),
    branch: text(record, "defaultBranch", text(record, "branch")),
    verification: bool(record, "needsReconcile") ? "needs_reconcile" : text(record, "verification", status(record)),
    private: bool(record, "private"), revision: record.revision,
    digest: text(record, "digest"), receiptId: text(record, "receiptId"),
  };
}

const currentPath = () => window.location.pathname + window.location.search + window.location.hash;
export function repositoryOAuthReturn() {
  if (typeof window === "undefined") return;
  try {
    if (sessionStorage.getItem("mao.repository.oauth.returnTo") === currentPath()) {
      return sessionStorage.getItem("mao.repository.oauth.project") || undefined;
    }
  } catch { /* Session storage can be disabled. */ }
}

function errorText(error: unknown): string {
  if (error instanceof ApiError) {
    const payload = error.payload && typeof error.payload === "object" ? error.payload as Record<string, unknown> : undefined;
    return [error.message, typeof payload?.code === "string" ? payload.code : ""].filter(Boolean).join(" · ");
  }
  return error instanceof Error ? error.message : tr(documentLocale(), "本地服务请求失败");
}

export function RepositoryBindingPanel({ projectId, readOnly = false, onChanged }: RepositoryBindingPanelProps) {
  const locale = useLocale();
  const [repositories, setRepositories] = useState<DevelopmentRepositoryRecord[]>([]);
  const [open, setOpen] = useState(false);
  const [provider, setProvider] = useState<Provider>("github");
  const [owner, setOwner] = useState("");
  const [name, setName] = useState("");
  const [purpose, setPurpose] = useState<Purpose>("other");
  const [branch, setBranch] = useState("main");
  const [privateRepo, setPrivateRepo] = useState(true);
  const [writeAllowed, setWriteAllowed] = useState(true);
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string>();
  const [pending, setPending] = useState("");
  const [error, setError] = useState("");
  const [loaded, setLoaded] = useState(false);

  const inflight = useRef<AbortController | undefined>(undefined);
  const mounted = useRef(false);
  const load = async () => {
    if (!mounted.current) return;
    inflight.current?.abort();
    const controller = inflight.current = new AbortController();
    setError("");
    try {
      const rows = await listDevelopmentRepositories(projectId, controller.signal);
      if (controller.signal.aborted) return;
      setRepositories(rows);
      onChanged?.(rows);
      if (repositoryOAuthReturn() === projectId) {
        sessionStorage.removeItem("mao.repository.oauth.returnTo");
        sessionStorage.removeItem("mao.repository.oauth.project");
      }
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (cause instanceof ApiError && [401, 403, 404].includes(cause.status)) {
        setRepositories([]);
        onChanged?.([]);
      }
      setError(errorText(cause));
    } finally {
      if (!controller.signal.aborted) setLoaded(true);
    }
  };
  useEffect(() => {
    mounted.current = true;
    void load();
    return () => { mounted.current = false; inflight.current?.abort(); };
  }, [projectId]);

  const mainExists = useMemo(() => repositories.some(item => text(item, "purpose") === "main"), [repositories]);
  const filteredRepositories = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    if (!needle) return repositories;
    return repositories.filter(item => [item.id, text(item, "owner"), text(item, "name"), text(item, "provider"), text(item, "purpose"), text(item, "remoteUrl")]
      .some(value => value.toLocaleLowerCase().includes(needle)));
  }, [query, repositories]);
  const busy = Boolean(pending);
  const run = async (key: string, action: () => Promise<void>) => {
    if (busy) return;
    setPending(key);
    setError("");
    try { await action(); } catch (cause) { setError(errorText(cause)); } finally { setPending(""); }
  };

  const addRepository = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    await run("create", async () => {
      const record = await createDevelopmentRepository(projectId, {
        provider, host: provider === "github" ? "github.com" : "gitlab.com", owner: owner.trim(), name: name.trim(),
        purpose, defaultBranch: branch.trim() || "main", private: privateRepo, writeAllowed,
        remoteUrl: `https://${provider === "github" ? "github.com" : "gitlab.com"}/${owner.trim()}/${name.trim()}.git`,
        verificationStatus: "unverified",
      });
      const next = [...repositories.filter(item => item.id !== record.id), record];
      if (!mounted.current) return;
      setRepositories(next);
      onChanged?.(next);
      setOpen(false);
      setOwner(""); setName(""); setPurpose("other"); setBranch("main");
    });
  };

  const startOAuth = (record: DevelopmentRepositoryRecord) => run(`oauth:${record.id}`, async () => {
    const returnTo = currentPath();
    const result = await startDevelopmentRepositoryOAuth(record.id, { returnTo });
    if (!mounted.current) return;
    if (!result.authorizationUrl || result.repositoryId !== record.id) throw new Error("OAuth authorization URL missing");
    sessionStorage.setItem("mao.repository.oauth.returnTo", returnTo);
    sessionStorage.setItem("mao.repository.oauth.project", projectId);
    window.location.assign(result.authorizationUrl);
  });
  const verify = (record: DevelopmentRepositoryRecord) => run(`verify:${record.id}`, async () => {
    try { await verifyDevelopmentRepository(record.id); } finally { await load(); }
  });
  const createRemote = (record: DevelopmentRepositoryRecord) => run(`remote:${record.id}`, async () => {
    const result = await createDevelopmentRemote(record.id, {
      requestId: crypto.randomUUID(), private: bool(record, "private", true), owner: text(record, "owner"), name: text(record, "name"),
      provider: text(record, "provider", "github"), host: text(record, "host", "github.com"),
    }).finally(load);
    if (result.status === "unknown" || result.needsReconcile) setError(tr(locale, "远程仓库创建效果未确认，请执行对账"));
  });
  const reconcile = (record: DevelopmentRepositoryRecord) => run(`reconcile:${record.id}`, async () => {
    const requestId = text(record, "requestId");
    if (!requestId) throw new Error(tr(locale, "缺少 create-remote requestId"));
    await reconcileDevelopmentRemote(record.id, requestId).finally(load);
  });

  return <section className="repository-binding-panel" aria-label={tr(locale, "项目代码仓库")}>
    <div className="repository-binding-heading">
      <div><h3>{tr(locale, "代码仓库")}</h3></div>
      {!readOnly && <button type="button" className="primary-button" disabled={busy || !loaded} onClick={() => setOpen(value => !value)}>{tr(locale, open ? "取消" : "添加仓库")}</button>}
    </div>
    {open && !readOnly && <form className="repository-binding-form" onSubmit={event => void addRepository(event)}>
      <label>{tr(locale, "提供方")}<select value={provider} onChange={event => setProvider(event.target.value as Provider)} disabled={busy}><option value="github">GitHub</option><option value="gitlab">GitLab</option></select></label>
      <label>Owner<input value={owner} onChange={event => setOwner(event.target.value)} required disabled={busy} /></label>
      <label>{tr(locale, "仓库名称")}<input value={name} onChange={event => setName(event.target.value)} required disabled={busy} /></label>
      <label>{tr(locale, "用途")}<select value={purpose} onChange={event => setPurpose(event.target.value as Purpose)} disabled={busy}><option value="main" disabled={mainExists}>main{mainExists ? tr(locale, "（已有 main）") : ""}</option><option value="frontend">frontend</option><option value="backend">backend</option><option value="infrastructure">infrastructure</option><option value="docs">docs</option><option value="other">other</option></select></label>
      <label>{tr(locale, "默认分支")}<input value={branch} onChange={event => setBranch(event.target.value)} required disabled={busy} /></label>
      <label className="repository-binding-check"><input type="checkbox" checked={privateRepo} onChange={event => setPrivateRepo(event.target.checked)} disabled={busy} />{tr(locale, "默认 private")}</label>
      <label className="repository-binding-check"><input type="checkbox" checked={writeAllowed} onChange={event => setWriteAllowed(event.target.checked)} disabled={busy} />{tr(locale, "允许读写")}</label>
      <button type="submit" className="primary-button" disabled={busy || !owner.trim() || !name.trim()}>{tr(locale, pending === "create" ? "创建中…" : "绑定仓库")}</button>
    </form>}
    {error && <p className="repository-binding-error" role="alert">{error}</p>}
    {!loaded && <p role="status">{tr(locale, "正在加载仓库…")}</p>}
    {loaded && !error && !repositories.length && <p className="repository-binding-empty">{tr(locale, "当前项目还没有绑定代码仓库。")}</p>}
    {loaded && repositories.length > 0 && <label className="repository-binding-search">{tr(locale, "搜索已绑定仓库")}<input value={query} onChange={event => setQuery(event.target.value)} placeholder="owner / name / provider" /></label>}
    {loaded && repositories.length > 0 && !filteredRepositories.length && <p className="repository-binding-empty">{tr(locale, "没有匹配的仓库。")}</p>}
    <div className="repository-binding-list">{filteredRepositories.map(record => {
      const currentStatus = status(record);
      const needsReconcile = currentStatus === "unknown" || bool(record, "needsReconcile");
      return <article key={record.id} className={`repository-binding-card${selectedId === record.id ? " selected" : ""}`} onClick={() => setSelectedId(record.id)} tabIndex={0} aria-current={selectedId === record.id ? "true" : undefined}>
        <div><strong>{text(record, "name", record.id)}</strong><span>{text(record, "provider", "github")} · {text(record, "purpose", "other")} · {text(record, "defaultBranch", "main")}</span></div>
        <span className={`development-status development-status-${needsReconcile ? "needs-reconcile" : currentStatus.replaceAll("_", "-")}`}>{needsReconcile ? "needs_reconcile" : currentStatus}</span>
        {text(record, "receiptId") && <small>{tr(locale, "执行回执")} · {text(record, "receiptId")}</small>}
        <small>{text(record, "remoteUrl") || tr(locale, "尚未设置远程 URL")}{bool(record, "private", true) ? " · private" : ""}</small>
        <small>{[
          tr(locale, bool(record, "writeAllowed") ? "允许读写" : "只读"),
          text(record, "currentRevision"),
          text(record, "checkoutStatus") && "checkout " + text(record, "checkoutStatus"),
          text(record, "fetchStatus") && "fetch " + text(record, "fetchStatus"),
          text(record, "verificationReason"),
        ].filter(Boolean).join(" · ")}</small>
        <div className="repository-binding-actions">
          {!readOnly && <button type="button" className="secondary-button" disabled={busy} onClick={() => void startOAuth(record)}>{tr(locale, "OAuth 登录")}</button>}
          {!readOnly && <button type="button" className="secondary-button" disabled={busy} onClick={() => void verify(record)}>{tr(locale, "验证")}</button>}
          {!readOnly && <button type="button" className="secondary-button" disabled={busy || needsReconcile || !bool(record, "writeAllowed")} onClick={() => void createRemote(record)}>{tr(locale, "创建远程")}</button>}
          {needsReconcile && !readOnly && <button type="button" className="secondary-button" disabled={busy} onClick={() => void reconcile(record)}>{tr(locale, "执行对账")}</button>}
        </div>
      </article>;
    })}</div>
  </section>;
}
