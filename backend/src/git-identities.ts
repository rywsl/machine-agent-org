import { repositoryReference } from "./project-sources";
import { dbNow, fingerprint, lockResources, rejectManagement } from "./management-command";
import { upsert } from "./sql";
import type { SecretProvider } from "./providers";
import type { AsyncStateDatabase as DB } from "./state-database";
import type { CommandLedger } from "./management-command";
import { basicAuthorization, parseGitRemote, type GitAuthMaterial } from "./git-credentials";

export const gitIdentitySchema = [
  "CREATE TABLE IF NOT EXISTS management_git_identities (id VARCHAR(64) PRIMARY KEY,provider VARCHAR(24) NOT NULL,host VARCHAR(255) NOT NULL,account VARCHAR(191) NOT NULL,label VARCHAR(191) NOT NULL,secret_ref VARCHAR(255) NOT NULL,credential_digest VARCHAR(71) NOT NULL,enabled BOOLEAN NOT NULL,created_at BIGINT NOT NULL,updated_at BIGINT NOT NULL,last_used_at BIGINT)",
  "CREATE INDEX IF NOT EXISTS management_git_identities_host ON management_git_identities(host,enabled,created_at,id)",
  "CREATE TABLE IF NOT EXISTS management_git_identity_matches (remote_key VARCHAR(512) PRIMARY KEY,identity_id VARCHAR(64) NOT NULL,last_used_at BIGINT NOT NULL)",
  "CREATE INDEX IF NOT EXISTS management_git_identity_matches_identity ON management_git_identity_matches(identity_id,last_used_at)",
];

export type GitIdentityProvider = "github" | "gitlab";
export type GitIdentityPublic = {
  id: string;
  provider: GitIdentityProvider;
  host: string;
  account: string;
  label: string;
  createdAt: number;
  updatedAt: number;
  lastUsedAt?: number;
};

/** @deprecated use authMaterials. This compatibility view contains request headers only. */
export type GitCredentialAttempt = { identityId: string; headers: Record<string, string> };

type Remote = { key: string; host: string; origin: string };
type IdentityRow = {
  id: string;
  provider: GitIdentityProvider;
  host: string;
  account: string;
  label: string;
  secret_ref: string;
  credential_digest: string;
  enabled: boolean | number;
  created_at: number;
  updated_at: number;
  last_used_at?: number | null;
};

const text = (value: unknown, limit: number) => {
  if (typeof value !== "string" || !value.trim() || value.length > limit) rejectManagement("GIT_IDENTITY_INVALID");
  return value.trim();
};

function host(value: unknown, provider: GitIdentityProvider): string {
  const raw = text(value ?? (provider === "github" ? "github.com" : "gitlab.com"), 255).toLowerCase();
  if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::[0-9]{1,5})?$/.test(raw) || raw.includes("..")) rejectManagement("GIT_IDENTITY_INVALID");
  if (provider === "github" && raw !== "github.com") rejectManagement("GIT_IDENTITY_INVALID");
  return raw;
}

function provider(value: unknown): GitIdentityProvider {
  if (value === "github" || value === "gitlab") return value;
  rejectManagement("GIT_IDENTITY_INVALID");
}

export function gitRemote(value: unknown): Remote | undefined {
  const reference = repositoryReference(value, "intake");
  if (!reference) return undefined;
  try {
    const parsed = new URL(reference);
    if (parsed.protocol !== "https:" || !parsed.hostname) return undefined;
    const path = parsed.pathname.replace(/\/+$/, "").replace(/\.git$/i, "").toLowerCase();
    if (!path || path === "/") return undefined;
    const origin = `${parsed.protocol}//${parsed.host.toLowerCase()}`;
    return { key: origin + path, host: parsed.host.toLowerCase(), origin };
  } catch {
    return undefined;
  }
}

function publicIdentity(row: IdentityRow): GitIdentityPublic {
  return {
    id: row.id, provider: row.provider, host: row.host, account: row.account, label: row.label,
    createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
    ...(row.last_used_at == null ? {} : { lastUsedAt: Number(row.last_used_at) }),
  };
}

export class GitIdentities {
  constructor(private readonly db: DB, private readonly secret: SecretProvider, private readonly ledger: CommandLedger) {}

  async list(): Promise<GitIdentityPublic[]> {
    const rows = await this.db.query<IdentityRow>("SELECT id,provider,host,account,label,created_at,updated_at,last_used_at FROM management_git_identities WHERE enabled=1 ORDER BY created_at,id").all();
    return rows.map(publicIdentity);
  }

  async create(requestId: string, data: Record<string, unknown>) {
    const kind = provider(data.provider);
    const rawAccount = typeof data.account === "string" ? data.account.trim() : "";
    if (rawAccount.length > 191 || kind === "github" && !rawAccount) rejectManagement("GIT_IDENTITY_INVALID");
    const account = rawAccount;
    const token = text(data.token, 8192);
    const identityHost = host(data.host, kind);
    const label = text(data.label ?? `${kind}:${account}`, 191);
    const id = "gitid_" + fingerprint([requestId, kind, identityHost, account]).slice(7, 39);
    const secretRef = "vault://git-identity/" + id;
    const prior = await this.db.query<IdentityRow>("SELECT credential_digest FROM management_git_identities WHERE id=?").get(id);
    if (prior && prior.credential_digest !== fingerprint(token)) rejectManagement("MANAGEMENT_REQUEST_CONFLICT");
    if (!prior || !await this.secret.has(secretRef)) await this.secret.put(secretRef, token);
    const receipt = await this.ledger.run({
      actor: "administrator", operation: "git.identity.create", scope: "git-identities", requestId,
      input: { id, provider: kind, host: identityHost, account, label, credential: fingerprint(token) },
    }, async ({ db, now }) => {
      // Preserve registration order even when the SQL clock returns the same millisecond.
      await lockResources(db, ["git-identities"]);
      const existing = await db.query<IdentityRow>("SELECT * FROM management_git_identities WHERE id=?").get(id);
      if (existing) {
        if (existing.credential_digest !== fingerprint(token)) rejectManagement("MANAGEMENT_REQUEST_CONFLICT");
        return { result: { identityId: id } };
      }
      const latest = await db.query("SELECT MAX(created_at) AS latest FROM management_git_identities").get();
      const createdAt = Math.max(now, Number(latest?.latest ?? 0) + 1);
      await db.query("INSERT INTO management_git_identities(id,provider,host,account,label,secret_ref,credential_digest,enabled,created_at,updated_at,last_used_at) VALUES(?,?,?,?,?,?,?,?,?,?,NULL)")
        .run(id, kind, identityHost, account, label, secretRef, fingerprint(token), 1, createdAt, createdAt);
      return { result: { identityId: id } };
    });
    return receipt;
  }

  async revoke(requestId: string, identityId: string) {
    const row = await this.db.query<IdentityRow>("SELECT * FROM management_git_identities WHERE id=?").get(identityId);
    if (!row) rejectManagement("GIT_IDENTITY_UNKNOWN");
    const receipt = await this.ledger.run({
      actor: "administrator", operation: "git.identity.revoke", scope: "git-identities", requestId,
      input: { identityId },
    }, async ({ db }) => {
      await db.query("DELETE FROM management_git_identity_matches WHERE identity_id=?").run(identityId);
      await db.query("DELETE FROM management_git_identities WHERE id=?").run(identityId);
      return { result: { identityId } };
    });
    if (!receipt.replay) await this.secret.delete(row.secret_ref).catch(() => false);
    return receipt;
  }

  /** Compatibility adapter for the original source header API. */
  async legacyHeaders(url: string, preferredId?: string): Promise<GitCredentialAttempt[]> {
    const materials = await this.authMaterials(url, preferredId);
    return materials.filter((material): material is Extract<GitAuthMaterial, { kind: "http-basic" | "http-bearer" }> =>
      material.kind === "http-basic" || material.kind === "http-bearer").map(material => ({
      identityId: material.identityId,
      headers: { authorization: material.kind === "http-basic"
        ? basicAuthorization(material.credential.username ?? "", material.credential.secret)
        : `Bearer ${material.credential.secret}` },
    }));
  }

  async authMaterials(url: string, preferredId?: string): Promise<GitAuthMaterial[]> {
    return this.credentials(url, preferredId);
  }

  /** A repository match outranks the most recent success on the same origin. */
  async credentials(url: string, preferredId?: string): Promise<GitAuthMaterial[]> {
    const remote = gitRemote(url);
    const parsed = parseGitRemote(url);
    if (!remote || !parsed || parsed.protocol !== "https") return [];
    const cached = await this.db.query<{ identity_id: string }>("SELECT identity_id FROM management_git_identity_matches WHERE remote_key=?").get(remote.key);
    const hostMatch = await this.db.query<{ identity_id: string }>("SELECT identity_id FROM management_git_identity_matches WHERE remote_key=?").get(remote.origin);
    const rows = await this.db.query<IdentityRow>("SELECT * FROM management_git_identities WHERE host=? AND enabled=1 ORDER BY created_at,id").all(remote.host);
    const byId = new Map(rows.map(row => [row.id, row]));
    const order = preferredId ? [preferredId] : [cached?.identity_id ?? "", hostMatch?.identity_id ?? "", ...rows.map(row => row.id)];
    const seen = new Set<string>();
    const result: GitAuthMaterial[] = [];
    for (const id of order) {
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const row = byId.get(id);
      if (!row) continue;
      const token = await this.secret.get(row.secret_ref);
      if (!token) continue;
      const username = row.provider === "gitlab" && !row.account ? "oauth2" : row.account;
      result.push({ kind: "http-basic", identityId: row.id, origin: remote.origin,
        credential: { kind: "basic", username, secret: token } });
    }
    return result;
  }

  async recordSuccess(url: string, identityId: string): Promise<void> {
    const remote = gitRemote(url);
    if (!remote) return;
    const row = await this.db.query<IdentityRow>("SELECT id FROM management_git_identities WHERE id=? AND host=? AND enabled=1").get(identityId, remote.host);
    if (!row) return;
    const now = await dbNow(this.db);
    for (const key of [remote.key, remote.origin]) {
      await this.db.query(upsert(this.db.dialect ?? "sqlite", "management_git_identity_matches",
        ["remote_key", "identity_id", "last_used_at"], ["remote_key"], ["identity_id", "last_used_at"]))
        .run(key, identityId, now);
    }
    await this.db.query("UPDATE management_git_identities SET last_used_at=?,updated_at=? WHERE id=?").run(now, now, identityId);
  }
}
