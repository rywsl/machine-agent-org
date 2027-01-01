import { useEffect, useMemo, useState } from "react";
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

function errorText(error: unknown): string {
  if (error instanceof ApiError) {
    const payload = error.payload && typeof error.payload === "object" ? error.payload as Record<string, unknown> : undefined;
    return [error.message, typeof payload?.code === "string" ? payload.code : ""].filter(Boolean).join(" · ");
  }
  return error instanceof Error ? error.message : "本地服务请求失败";
}

export function RepositoryBindingPanel({ projectId, readOnly = false, onChanged }: RepositoryBindingPanelProps) {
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

  const load = async () => {
    setError("");
    try {
      const rows = await listDevelopmentRepositories(projectId);
      setRepositories(rows);
      onChanged?.(rows);
    } catch (cause) {
      setRepositories([]);
      setError(errorText(cause));
    } finally {
      setLoaded(true);
    }
  };
  useEffect(() => { void load(); }, [projectId]);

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
      setRepositories(current => { const next = [...current.filter(item => item.id !== record.id), record]; onChanged?.(next); return next; });
      setOpen(false);
      setOwner(""); setName(""); setPurpose("other"); setBranch("main");
    });
  };

  const startOAuth = (record: DevelopmentRepositoryRecord) => run(`oauth:${record.id}`, async () => {
    sessionStorage.setItem("mao.repository.oauth.returnTo", window.location.href);
    const result = await startDevelopmentRepositoryOAuth(record.id, { returnTo: window.location.href });
    if (!result.authorizationUrl) throw new Error("OAuth authorization URL missing");
    window.location.assign(result.authorizationUrl);
  });
  const verify = (record: DevelopmentRepositoryRecord) => run(`verify:${record.id}`, async () => { await verifyDevelopmentRepository(record.id); await load(); });
  const createRemote = (record: DevelopmentRepositoryRecord) => run(`remote:${record.id}`, async () => {
    const result = await createDevelopmentRemote(record.id, {
      requestId: crypto.randomUUID(), private: true, owner: text(record, "owner"), name: text(record, "name"),
      provider: text(record, "provider", "github"), host: text(record, "host", "github.com"),
    });
    if (result.status === "unknown" || result.needsReconcile) setError("远程仓库创建效果未确认，请执行对账");
    await load();
  });
  const reconcile = (record: DevelopmentRepositoryRecord) => run(`reconcile:${record.id}`, async () => {
    const requestId = text(record, "requestId") || text(record, "receiptId");
    if (!requestId) throw new Error("缺少 create-remote requestId");
    await reconcileDevelopmentRemote(record.id, requestId);
    await load();
  });

  return <section className="repository-binding-panel" aria-label="项目代码仓库">
    <div className="repository-binding-heading">
      <div><h3>代码仓库</h3><small>VS Code 风格的项目内远程仓库绑定</small></div>
      {!readOnly && <button type="button" className="primary-button" disabled={busy} onClick={() => setOpen(value => !value)}>{open ? "取消" : "添加仓库"}</button>}
    </div>
    {open && !readOnly && <form className="repository-binding-form" onSubmit={event => void addRepository(event)}>
      <label>提供方<select value={provider} onChange={event => setProvider(event.target.value as Provider)} disabled={busy}><option value="github">GitHub</option><option value="gitlab">GitLab</option></select></label>
      <label>Owner<input value={owner} onChange={event => setOwner(event.target.value)} required disabled={busy} /></label>
      <label>仓库名称<input value={name} onChange={event => setName(event.target.value)} required disabled={busy} /></label>
      <label>用途<select value={purpose} onChange={event => setPurpose(event.target.value as Purpose)} disabled={busy}><option value="main" disabled={mainExists}>main{mainExists ? "（已有 main）" : ""}</option><option value="frontend">frontend</option><option value="backend">backend</option><option value="infrastructure">infrastructure</option><option value="docs">docs</option><option value="other">other</option></select></label>
      <label>默认分支<input value={branch} onChange={event => setBranch(event.target.value)} required disabled={busy} /></label>
      <label className="repository-binding-check"><input type="checkbox" checked={privateRepo} onChange={event => setPrivateRepo(event.target.checked)} disabled={busy} />默认 private</label>
      <label className="repository-binding-check"><input type="checkbox" checked={writeAllowed} onChange={event => setWriteAllowed(event.target.checked)} disabled={busy} />允许读写</label>
      <button type="submit" className="primary-button" disabled={busy || !owner.trim() || !name.trim()}>{pending === "create" ? "创建中…" : "绑定仓库"}</button>
    </form>}
    {error && <p className="repository-binding-error" role="alert">{error}</p>}
    {!loaded && <p role="status">正在加载仓库…</p>}
    {loaded && !repositories.length && <p className="repository-binding-empty">当前项目还没有绑定代码仓库。</p>}
    {loaded && repositories.length > 0 && <label className="repository-binding-search">搜索已绑定仓库<input value={query} onChange={event => setQuery(event.target.value)} placeholder="owner / name / provider" /></label>}
    {loaded && repositories.length > 0 && !filteredRepositories.length && <p className="repository-binding-empty">没有匹配的仓库。</p>}
    <div className="repository-binding-list">{filteredRepositories.map(record => {
      const currentStatus = status(record);
      const needsReconcile = currentStatus === "unknown" || bool(record, "needsReconcile");
      return <article key={record.id} className={`repository-binding-card${selectedId === record.id ? " selected" : ""}`} onClick={() => setSelectedId(record.id)} tabIndex={0} aria-current={selectedId === record.id ? "true" : undefined}>
        <div><strong>{text(record, "name", record.id)}</strong><span>{text(record, "provider", "github")} · {text(record, "purpose", "other")} · {text(record, "defaultBranch", "main")}</span></div>
        <span className={`development-status development-status-${currentStatus.replaceAll("_", "-")}`}>{currentStatus}</span>
        <small>{text(record, "remoteUrl") || "尚未设置远程 URL"}{bool(record, "private", true) ? " · private" : ""}</small>
        <div className="repository-binding-actions">
          {!readOnly && <button type="button" className="secondary-button" disabled={busy} onClick={() => void startOAuth(record)}>OAuth 登录</button>}
          {!readOnly && <button type="button" className="secondary-button" disabled={busy} onClick={() => void verify(record)}>验证</button>}
          {!readOnly && <button type="button" className="secondary-button" disabled={busy} onClick={() => void createRemote(record)}>创建远程</button>}
          {needsReconcile && !readOnly && <button type="button" className="secondary-button" disabled={busy} onClick={() => void reconcile(record)}>执行对账</button>}
        </div>
      </article>;
    })}</div>
  </section>;
}
