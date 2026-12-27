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

function identityLabel(identity: Identity): string {
  return identity.label || `${providers[identity.provider]}${identity.account ? ` · ${identity.account}` : ""}`;
}

export function GitConnections({ locale }: { locale: Locale }) {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<Inventory>();
  const [error, setError] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [pending, setPending] = useState("");
  const [provider, setProvider] = useState<Provider>("github");
  const busy = Boolean(pending);

  const load = async () => {
    setRefreshing(true);
    setError("");
    try {
      setData(await api<Inventory>(base + "identities"));
    } catch (e) {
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
      {error && <p role="alert">{error}</p>}
    </>}
  </details>;
}
