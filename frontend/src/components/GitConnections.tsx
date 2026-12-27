import { useEffect, useState } from "react";
import { api, ApiError } from "../api";
import { t, type Locale } from "../i18n";
import { tr } from "../translations";
import { post } from "./ForemanSessions";
import "./git-connections.css";

const base = "/api/v1/git/";
const providers = { github: "GitHub", gitlab: "GitLab" } as const;
type Provider = keyof typeof providers;
type Identity = { id: string; provider: Provider; host: string; account: string; label: string; createdAt: number; updatedAt: number; lastUsedAt?: number };
type Inventory = { identities: Identity[] };
type HostBinding = { hostId: string; scope: string; branch: string; action: "git.fetch" | "git.push" };
type HostChoice = HostBinding & { name: string; login: string; resourceId: string; version: number };
type Remote = { id: string; url: string; account: string; login: string; write: boolean; expiresAt: number; migrationRequired?: boolean; hostBinding?: HostBinding };
type Repository = { repoId: string; remote: Remote | null; hostBindings: HostChoice[] };
type MigrationChoice = { key: string; label: string; input: { identityId: string } | { hostBinding: { scope: string; resourceId: string; expectedVersion: number; branch: string } } };

const icons = {
  chevron: "m6 9 6 6 6-6",
  refresh: "M21 10A9 9 0 0 0 6 5l-3 3m0-5v5h5M3 14a9 9 0 0 0 15 5l3-3m0 5v-5h-5",
  add: "M5 12h14m-7-7v14",
  pending: "M21 12a9 9 0 1 1-9-9",
};

function GitIcon({ name }: { name: keyof typeof icons }) {
  return <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={icons[name]} /></svg>;
}

function identityLabel(identity: Pick<Identity, "account" | "provider" | "label">): string {
  return identity.label || `${providers[identity.provider]}${identity.account ? ` · ${identity.account}` : ""}`;
}

export function gitMigrationOptions(locale: Locale, repo: Repository, identities: Pick<Identity, "id" | "host" | "provider" | "account" | "label">[]): MigrationChoice[] {
  const { remote } = repo;
  if (remote?.login !== "manager" || !remote.migrationRequired || remote.expiresAt <= Date.now()) return [];
  const binding = remote.hostBinding;
  if (binding) {
    return repo.hostBindings.filter(item => item.login === "token" && item.hostId === binding.hostId &&
      item.scope === binding.scope && item.branch === binding.branch && item.action === binding.action)
      .map(({ resourceId, scope, branch, version, hostId, action, name }) => ({
        key: JSON.stringify([hostId, scope, resourceId, branch, version, action]),
        label: [name, branch, action === "git.push" ? tr(locale, "推送") : tr(locale, "拉取"), resourceId].join(" · "),
        input: { hostBinding: { resourceId, scope, branch, expectedVersion: version } },
      }));
  }
  let target: URL;
  try { target = new URL(remote.url); } catch { return []; }
  if (target.protocol !== "https:" || target.username || target.password || target.search || target.hash) return [];
  return identities.filter(identity => identity.host === target.host).map(identity => ({
    key: identity.id, label: identityLabel(identity), input: { identityId: identity.id },
  }));
}

function LegacyConnection({ repo, locale, identities, disabled, act }: {
  repo: Repository; locale: Locale; identities: Identity[]; disabled: boolean;
  act: (action: string, input: Record<string, unknown>) => Promise<void>;
}) {
  const [selected, setSelected] = useState("");
  const options = gitMigrationOptions(locale, repo, identities);
  const choice = options.find(option => option.key === selected);
  useEffect(() => { if (!choice && selected) setSelected(""); }, [choice, selected]);
  const { repoId, remote } = repo;
  if (remote?.login !== "manager" || !remote.migrationRequired) return null;
  const expired = remote.expiresAt <= Date.now();
  const target = { repoId, connectionId: remote.id };
  return <div className="git-identity-entry control-entry git-migration">
    <div className="git-identity-heading">
      <strong>{repoId}</strong>
      <span className="git-identity-provider">{expired ? tr(locale, "Git 连接已过期") : tr(locale, "需要更换 Git 身份")}</span>
    </div>
    <small>{remote.url} · {remote.account} · {remote.write ? tr(locale, "读写") : tr(locale, "只读")}</small>
    {!expired && (options.length ? <div className="session-actions git-row">
      <label className="config-field"><span>{tr(locale, "可用账号")}</span>
        <select value={choice?.key ?? ""} disabled={disabled} onChange={event => setSelected(event.target.value)}>
          <option value="">{tr(locale, "选择账号")}</option>
          {options.map(option => <option key={option.key} value={option.key}>{option.label}</option>)}
        </select>
      </label>
      <button type="button" className="secondary-button" disabled={!choice || disabled} onClick={() => {
        if (choice && window.confirm(tr(locale, "确认将 {0} 的 Git 身份更换为 {1}？", repoId, choice.label))) {
          void act("migrate", { ...target, ...choice.input });
        }
      }}>{tr(locale, "更换身份")}</button>
    </div> : <small>{remote.hostBinding ? tr(locale, "请先在原主机授权此分支的账号。") : tr(locale, "请先登记此域名的 Git 身份。")}</small>)}
    <button type="button" className="text-button git-revoke" disabled={disabled} onClick={() => {
      if (window.confirm(tr(locale, "确认断开 {0} 的 Git 连接？", repoId))) void act("disconnect", target);
    }}>{tr(locale, "断开连接")}</button>
  </div>;
}

export function GitConnections({ locale }: { locale: Locale }) {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<Inventory>();
  const [legacy, setLegacy] = useState<Repository[]>([]);
  const [error, setError] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [pending, setPending] = useState("");
  const [provider, setProvider] = useState<Provider>("github");
  const busy = Boolean(pending);

  const load = async () => {
    setRefreshing(true);
    setError("");
    try {
      const [inventory, repositories] = await Promise.allSettled([
        api<Inventory>(base + "identities"),
        api<{ repositories: Repository[] }>(base + "repositories"),
      ]);
      if (inventory.status === "rejected") throw inventory.reason;
      setData(inventory.value);
      if (repositories.status === "rejected") throw repositories.reason;
      setLegacy(repositories.value.repositories.filter(repo => repo.remote?.login === "manager" && repo.remote.migrationRequired));
    } catch (e) {
      setLegacy([]);
      setError(e instanceof Error ? e.message : tr(locale, "Git 身份读取失败"));
    } finally {
      setRefreshing(false);
    }
  };

  useEffect(() => {
    if (open) void load();
  }, [open]);

  const act = async (action: string, input: Record<string, unknown> = {}) => {
    if (busy) return;
    setPending(action);
    setError("");
    try {
      await post(base + action, { requestId: crypto.randomUUID(), ...input });
      await load();
    } catch (e) {
      const code = e instanceof ApiError ? (e.payload as { code?: string } | null)?.code : null;
      setError((e instanceof Error ? e.message : tr(locale, "本地服务请求失败")) + (code ? " · " + code : ""));
    } finally {
      setPending("");
    }
  };

  return <details lang={locale} className="detail-collapse control-form git-connections" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{tr(locale, "Git 身份")}<GitIcon name="chevron" /></summary>
    {open && <>
      <p className="git-identity-help">{tr(locale, "登记 GitHub 或 GitLab 身份后，Agent 会针对当前远端自动尝试，成功后记住匹配。项目来源可以手动指定身份。")}</p>
      <small className="git-identity-help">{tr(locale, "内部 Git 网关仍由机器开发能力提供，不需要在这里先创建内部仓库。")}</small>
      <div className="session-actions git-row git-refresh-row">
        <span />
        <button type="button" className="secondary-button" disabled={busy || refreshing} aria-busy={refreshing} onClick={() => void load()}>
          <GitIcon name={refreshing ? "pending" : "refresh"} />{t(locale, "gatewayRefresh")}
        </button>
      </div>
      <form className="floor-form" autoComplete="off" onSubmit={event => {
        event.preventDefault();
        const form = event.currentTarget;
        const data = new FormData(form);
        const token = String(data.get("token") ?? "").trim();
        void act("identities", {
          provider,
          account: String(data.get("account") ?? "").trim(),
          label: String(data.get("label") ?? "").trim() || undefined,
          host: provider === "github" ? "github.com" : String(data.get("host") ?? "").trim() || "gitlab.com",
          token,
        }).then(() => form.reset());
      }}>
        <div className="config-grid">
          <label className="config-field"><span>{tr(locale, "平台")}</span>
            <select name="provider" value={provider} disabled={busy} onChange={event => setProvider(event.target.value as Provider)}>
              <option value="github">GitHub</option>
              <option value="gitlab">GitLab</option>
            </select>
          </label>
          <label className="config-field"><span>{tr(locale, "账号")}</span>
            <input name="account" required={provider === "github"} autoComplete="username" disabled={busy} />
          </label>
          <label className="config-field"><span>{tr(locale, "显示名称（可选）")}</span>
            <input name="label" autoComplete="off" placeholder={tr(locale, "例如 工作 GitHub")} disabled={busy} />
          </label>
          <label className="config-field"><span>{tr(locale, "GitLab 服务域名")}</span>
            <input name="host" defaultValue="gitlab.com" disabled={busy || provider === "github"} placeholder="gitlab.com" />
          </label>
          <label className="config-field"><span>Personal Access Token</span>
            <input name="token" required type="password" autoComplete="new-password" disabled={busy} />
          </label>
        </div>
        <button className="primary-button" disabled={busy} aria-busy={pending === "identities"} type="submit">
          {pending === "identities" && <GitIcon name="pending" />}{tr(locale, "保存 Git 身份")}
        </button>
      </form>
      {data?.identities.map(identity => <div className="git-identity-entry control-entry" key={identity.id}>
        <div className="git-identity-heading">
          <strong>{identityLabel(identity)}</strong>
          <span className="git-identity-provider">{providers[identity.provider]}</span>
        </div>
        <small>{identity.account ? `${identity.account} · ` : ""}{identity.host} · {identity.lastUsedAt ? tr(locale, "最近使用 {0}", new Date(identity.lastUsedAt).toLocaleString(locale)) : tr(locale, "尚未自动使用")}</small>
        <button type="button" className="text-button git-revoke" disabled={busy} onClick={() => {
          if (window.confirm(tr(locale, "确认撤销 Git 身份 {0}？", identityLabel(identity)))) void act("identity-revoke", { identityId: identity.id });
        }}>{tr(locale, "撤销")}</button>
      </div>)}
      {data && !data.identities.length && <p className="git-identity-empty">{tr(locale, "尚未登记 Git 身份")}</p>}
      {data && legacy.map(repo => <LegacyConnection key={repo.remote!.id} repo={repo} identities={data.identities}
        locale={locale} disabled={busy || refreshing} act={act} />)}
      {error && <p role="alert">{error}</p>}
    </>}
  </details>;
}
