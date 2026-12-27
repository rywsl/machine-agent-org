import { createHash } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { chmod, mkdir, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { visitZipFiles, writeArchiveStream } from "./business-archive-files";
import { repositoryReference } from "./project-sources";
import { HttpGitTransport, type GitRemoteTransport } from "./git-http-transport";
import type { GitAuthMaterial } from "./git-credentials";

export type SourceFetchResult = {
  checkout: string;
  revision: string;
  digest: string;
  tool: "git" | "github-archive";
};

export type SourceFetcherOptions = {
  cacheRoot: string;
  fetcher?: typeof fetch;
  transport?: GitRemoteTransport;
  authResolver?: (url: string, identityId?: string) => Promise<GitAuthMaterial[]>;
  archiveLimitBytes?: number;
  identitySuccess?: (url: string, identityId: string) => Promise<void>;
};

export class SourceToolUnavailableError extends Error {
  readonly code = "SOURCE_TOOL_UNAVAILABLE";
  readonly tool: string;
  readonly source: string;

  constructor(tool: string, source: string, options?: ErrorOptions) {
    super(`source tool ${tool} is unavailable for ${source}`);
    if (options?.cause) this.cause = options.cause;
    this.name = "SourceToolUnavailableError";
    this.tool = tool;
    this.source = source;
  }
}

type CachedSource = SourceFetchResult & { url: string };
const DEFAULT_ARCHIVE_LIMIT = 512 * 1024 * 1024;
const archiveTooLarge = () => new Error("source repository archive exceeds the configured limit");

/**
 * Source checkouts use a portable symlink policy. A symlink is accepted only
 * when its target is relative and remains lexically inside the checkout, then
 * materialized as a regular text file containing that target. This keeps
 * source mounts safe on platforms where creating symlinks needs extra
 * privileges and prevents a checkout from reaching outside the cache root.
 */
export const sourceCheckoutSymlinkPolicy = "materialize-file" as const;

export function validateSourceSymlinkTarget(root: string, linkPath: string, target: string): string {
  if (!target || /[\u0000\r\n]/.test(target) || target.includes("\\") || isAbsolute(target) || /^[A-Za-z]:/.test(target)) {
    throw new Error("source checkout contains an unsafe symlink");
  }
  const checkout = resolve(root);
  const resolved = resolve(dirname(linkPath), target);
  const entry = relative(checkout, resolved);
  if (!entry || entry === ".." || entry.startsWith(".." + sep) || isAbsolute(entry)) {
    throw new Error("source checkout contains an unsafe symlink");
  }
  return resolved;
}

function sanitizeCheckoutEntry(checkout: string, path: string): void {
  const info = lstatSync(path);
  if (info.isDirectory()) {
    for (const name of readdirSync(path)) sanitizeCheckoutEntry(checkout, join(path, name));
    return;
  }
  if (info.isSymbolicLink()) {
    const target = readlinkSync(path, "utf8");
    validateSourceSymlinkTarget(checkout, path, target);
    unlinkSync(path);
    writeFileSync(path, target, "utf8");
    return;
  }
  if (!info.isFile()) throw new Error("source checkout contains a special file");
}

export function sanitizeSourceCheckout(checkout: string): string {
  const root = resolve(checkout);
  if (!lstatSync(root).isDirectory()) throw new Error("source checkout is not a directory");
  for (const name of readdirSync(root)) sanitizeCheckoutEntry(root, join(root, name));
  return root;
}

function digest(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

function cacheKey(url: string, identityId?: string): string {
  return createHash("sha256").update(identityId ? url + "\0identity\0" + identityId : url).digest("hex");
}

function githubRepository(url: string): { owner: string; repository: string } | undefined {
  try {
    const parsed = new URL(url);
    if (parsed.origin !== "https://github.com" || parsed.username || parsed.password || parsed.search || parsed.hash) return undefined;
    const parts = parsed.pathname.split("/").filter(Boolean).map((part) => decodeURIComponent(part));
    if (parts.length !== 2) return undefined;
    const repository = parts[1].replace(/\.git$/i, "");
    if (![parts[0], repository].every(name => /^[A-Za-z0-9_.-]+$/.test(name) && name !== "." && name !== "..")) return undefined;
    return { owner: parts[0], repository };
  } catch {
    return undefined;
  }
}

export function githubArchiveApiUrl(url: string): string | undefined {
  const repository = githubRepository(url);
  return repository ? `https://api.github.com/repos/${repository.owner}/${repository.repository}` : undefined;
}

function readCache(path: string, url: string): SourceFetchResult | undefined {
  const metadataPath = join(path, ".mao-source.json");
  if (!existsSync(path) || !existsSync(metadataPath)) return undefined;
  try {
    const cached = JSON.parse(readFileSync(metadataPath, "utf8")) as CachedSource;
    if (cached.url !== url || !cached.checkout || cached.checkout !== path || !cached.revision || !cached.digest || !cached.tool) return undefined;
    if (!lstatSync(path).isDirectory()) return undefined;
    return { checkout: cached.checkout, revision: cached.revision, digest: cached.digest, tool: cached.tool };
  } catch {
    return undefined;
  }
}

async function extractRepository(archive: string, checkout: string, limit: number, signal: AbortSignal) {
  let prefix: string | undefined;
  let count = 0;
  let files = 0;
  try {
    await visitZipFiles(archive, async ({ name, mode, size, extract }) => {
      signal.throwIfAborted();
      if (++count > 100_000 || size > limit) throw archiveTooLarge();
      limit -= size;
      const separator = name.indexOf("/");
      prefix ??= name.slice(0, separator + 1);
      const relative = name.slice(separator + 1);
      const type = mode & 0xf000;
      if (!prefix || !name.startsWith(prefix) || /(^|\/)\.git(\/|$)/i.test(relative)
        || /^\.mao-source\.json(\/|$)/i.test(relative)) throw new Error("source archive contains an unsafe path");
      const target = join(checkout, relative);
      if (name.endsWith("/")) {
        if (size || (type && type !== 0x4000)) throw new Error("invalid source archive directory");
        await mkdir(target, { recursive: true });
        return;
      }
      if (type && type !== 0x8000) throw new Error("source archive contains a link or special file");
      await extract(target);
      if (process.platform !== "win32" && (mode & 0o111)) await chmod(target, 0o755);
      files++;
    });
  } catch (error) {
    if (error instanceof Error && error.message === "unsafe business archive path") throw new Error("source archive contains an unsafe path");
    throw error;
  }
  if (!files) throw new Error("source archive contains no files");
}

export class SourceFetcher {
  private readonly fetcher: typeof fetch;
  private readonly transport: GitRemoteTransport;
  private readonly archiveLimitBytes: number;
  private readonly inFlight = new Map<string, Promise<SourceFetchResult>>();

  constructor(private readonly options: SourceFetcherOptions) {
    this.fetcher = options.fetcher ?? fetch;
    this.transport = options.transport ?? new HttpGitTransport(this.fetcher);
    this.archiveLimitBytes = options.archiveLimitBytes ?? DEFAULT_ARCHIVE_LIMIT;
    if (!Number.isSafeInteger(this.archiveLimitBytes) || this.archiveLimitBytes < 1) throw new Error("invalid source archive size limit");
    mkdirSync(resolve(options.cacheRoot), { recursive: true });
  }

  fetch(url: string, identityId?: string): Promise<SourceFetchResult> {
    const reference = repositoryReference(url, "intake");
    if (!reference) return Promise.reject(new Error("project-repository-invalid"));
    const key = reference + "\u0000" + (identityId ?? "");
    const existing = this.inFlight.get(key);
    if (existing) return existing;
    const pending = this.fetchInternal(reference, identityId).finally(() => {
      if (this.inFlight.get(key) === pending) this.inFlight.delete(key);
    });
    this.inFlight.set(key, pending);
    return pending;
  }

  /** Native Foreman execution may hydrate a declared GitHub source, never clone an arbitrary URL. */
  async fetchMissingGithubArchive(url: string, signal: AbortSignal): Promise<SourceFetchResult | undefined> {
    const reference = repositoryReference(url, "intake");
    const github = reference && githubRepository(reference);
    if (!reference || !github) return;
    const root = join(resolve(this.options.cacheRoot), cacheKey("github-archive\0" + reference));
    return this.cached(reference) ?? this.githubArchive(reference, github.owner, github.repository, root, join(root, "checkout"), signal);
  }

  /**
   * Returns a checkout already owned by the platform cache without starting a
   * network fetch or invoking Git. Trusted Foreman may populate this cache
   * inside its workspace before a later Machine or Operator starts.
   */
  cached(url: string, identityId?: string): SourceFetchResult | undefined {
    const reference = repositoryReference(url, "intake");
    if (!reference) return undefined;
    const root = resolve(this.options.cacheRoot);
    const cached = readCache(join(root, cacheKey(reference, identityId), "checkout"), reference);
    return cached ?? (identityId ? undefined : readCache(join(root, cacheKey("github-archive\0" + reference), "checkout"), reference));
  }

  /** Adopt a checkout prepared by a trusted Foreman container into the
   * platform cache so later Operators do not need a host Git installation. */
  adopt(url: string, checkout: string): SourceFetchResult | undefined {
    const reference = repositoryReference(url, "intake");
    const sourcePath = resolve(checkout);
    if (!reference || !existsSync(sourcePath) || !lstatSync(sourcePath).isDirectory()) return undefined;
    const root = join(resolve(this.options.cacheRoot), cacheKey(reference));
    const target = join(root, "checkout");
    const cached = readCache(target, reference);
    if (cached) return cached;
    const metadataPath = join(sourcePath, ".mao-source.json");
    let metadata: Partial<SourceFetchResult> & { url?: string } = {};
    try {
      if (existsSync(metadataPath)) metadata = JSON.parse(readFileSync(metadataPath, "utf8")) as typeof metadata;
    } catch {
      metadata = {};
    }
    if (metadata.url !== undefined && metadata.url !== reference) return undefined;
    const revision = typeof metadata.revision === "string" && metadata.revision.length > 0
      ? metadata.revision : `foreman:${digest(new TextEncoder().encode(reference + ":" + statSync(sourcePath).mtimeMs))}`;
    const sourceDigest = typeof metadata.digest === "string" && /^sha256:[0-9a-f]{64}$/.test(metadata.digest)
      ? metadata.digest : digest(new TextEncoder().encode(reference + ":" + revision));
    const temporary = mkdtempSync(join(resolve(this.options.cacheRoot), ".source-adopt-"));
    const temporaryCheckout = join(temporary, "checkout");
    try {
      cpSync(sourcePath, temporaryCheckout, { recursive: true, force: false, verbatimSymlinks: true });
      sanitizeSourceCheckout(temporaryCheckout);
      const result: SourceFetchResult = { checkout: target, revision, digest: sourceDigest, tool: metadata.tool === "github-archive" ? "github-archive" : "git" };
      this.commitCache(temporary, root, temporaryCheckout, result, reference);
      return result;
    } catch {
      rmSync(temporary, { recursive: true, force: true, maxRetries: 3 });
      return undefined;
    }
  }

  private async fetchInternal(url: string, identityId?: string): Promise<SourceFetchResult> {
    const root = join(resolve(this.options.cacheRoot), cacheKey(url, identityId));
    const checkout = join(root, "checkout");
    const cached = readCache(checkout, url);
    if (cached?.tool === "git" && !identityId) return cached;
    const attempts = this.options.authResolver ? await this.options.authResolver(url, identityId) : [];
    const candidates = identityId
      ? attempts.filter(auth => "identityId" in auth && auth.identityId === identityId)
      : [...attempts, undefined];
    if (!candidates.length) throw new Error("GIT_IDENTITY_UNAVAILABLE");
    if (cached?.tool === "git") return cached;
    let lastError: unknown;
    for (const candidate of candidates) {
      const temporary = mkdtempSync(join(resolve(this.options.cacheRoot), ".source-fetch-"));
      try {
        let fetched: Awaited<ReturnType<GitRemoteTransport["fetch"]>>;
        try {
          fetched = await this.transport.fetch(url, candidate, temporary);
        } catch (error) {
          lastError = error;
          // Only an access denial justifies sending another identity to this origin.
          if (error instanceof Error && /^GIT_REMOTE_HTTP_(401|403|404)$/.test(error.message)) continue;
          break;
        }
        const result: SourceFetchResult = { checkout, revision: fetched.revision, digest: fetched.digest, tool: "git" };
        const published = this.commitCache(temporary, root, fetched.checkout, result, url);
        if (candidate && "identityId" in candidate && this.options.identitySuccess) {
          await this.options.identitySuccess(url, candidate.identityId);
        }
        return published;
      } finally {
        if (existsSync(temporary)) rmSync(temporary, { recursive: true, force: true, maxRetries: 3 });
      }
    }
    throw new SourceToolUnavailableError("git-http", url, lastError instanceof Error ? { cause: lastError } : undefined);
  }

  private async githubArchive(url: string, owner: string, repository: string, root: string, checkout: string, cancellation?: AbortSignal): Promise<SourceFetchResult> {
    const deadline = AbortSignal.timeout(180_000);
    const signal = cancellation ? AbortSignal.any([deadline, cancellation]) : deadline;
    signal.throwIfAborted();
    const apiUrl = `https://api.github.com/repos/${owner}/${repository}`;
    const metadata = await this.fetcher(apiUrl, { signal, redirect: "error", headers: { accept: "application/vnd.github+json", "user-agent": "mao-source-fetcher" } });
    if (!metadata.ok || !metadata.body) throw new Error(`source repository metadata unavailable (${metadata.status})`);
    let metadataBudget = 1024 * 1024;
    const limited = metadata.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        metadataBudget -= chunk.byteLength;
        if (metadataBudget < 0) throw new Error("source repository metadata exceeds the configured limit");
        controller.enqueue(chunk);
      },
    }));
    const data = await new Response(limited).json() as { default_branch?: unknown };
    const branch = data.default_branch;
    if (typeof branch !== "string" || branch.split("/").some(part => !part || part === "." || part === "..")) throw new Error("source repository branch unavailable");
    const archiveResponse = await this.fetcher(`https://codeload.github.com/${owner}/${repository}/zip/refs/heads/${encodeURIComponent(branch)}`, { signal, redirect: "error", headers: { accept: "application/octet-stream", "user-agent": "mao-source-fetcher" } });
    if (!archiveResponse.ok || !archiveResponse.body) throw new Error(`source repository archive unavailable (${archiveResponse.status})`);
    if (Number(archiveResponse.headers.get("content-length")) > this.archiveLimitBytes) {
      await archiveResponse.body.cancel();
      throw archiveTooLarge();
    }
    const temporary = mkdtempSync(join(resolve(this.options.cacheRoot), ".source-fetch-"));
    const archive = join(temporary, "source.zip");
    try {
      const hash = createHash("sha256");
      let remaining = this.archiveLimitBytes;
      await writeArchiveStream(archive, archiveResponse.body, undefined, chunk => {
        signal.throwIfAborted();
        remaining -= chunk.length;
        if (remaining < 0) throw archiveTooLarge();
        hash.update(chunk);
      });
      const temporaryCheckout = join(temporary, "checkout");
      mkdirSync(temporaryCheckout, { recursive: true });
      await extractRepository(archive, temporaryCheckout, this.archiveLimitBytes, signal);
      await unlink(archive);
      signal.throwIfAborted();
      const sourceDigest = "sha256:" + hash.digest("hex");
      const result: SourceFetchResult = { checkout, revision: `archive:${sourceDigest}`, digest: sourceDigest, tool: "github-archive" };
      return this.commitCache(temporary, root, temporaryCheckout, result, url);
    } finally {
      if (existsSync(temporary)) rmSync(temporary, { recursive: true, force: true, maxRetries: 3 });
    }
  }

  private commitCache(temporary: string, root: string, temporaryCheckout: string, result: SourceFetchResult, url: string): SourceFetchResult {
    mkdirSync(resolve(this.options.cacheRoot), { recursive: true });
    sanitizeSourceCheckout(temporaryCheckout);
    const metadataPath = join(temporaryCheckout, ".mao-source.json");
    writeFileSync(metadataPath, JSON.stringify({ ...result, url }, null, 2) + "\n", "utf8");
    if (existsSync(root)) {
      const current = readCache(result.checkout, url);
      if (current && current.tool === result.tool) return current;
      rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    }
    renameSync(temporary, root);
    return result;
  }
}
