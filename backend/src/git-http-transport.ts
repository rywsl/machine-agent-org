import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { GitRepository } from "./git-core/repository";
import { GitCoreError, isValidRefName, SHA1_FORMAT, SHA256_FORMAT, type GitObjectFormatName } from "./git-core/types";
import { maxGitPackBytes } from "./machine-git-pack";
import { parseAdvertisement, type GitAdvertisement } from "./git-core/protocol/advertisement";
import { buildReceivePackRequest, buildUploadPackRequest, buildV2FetchRequest, buildV2LsRefsRequest, infoRefsUrl, parseReportStatus, parseV2LsRefsResponse, uploadPackChunks } from "./git-core/protocol/smart-http";
import { decodePktLines } from "./git-core/protocol/pkt-line";
import { decodeSideBandPackets } from "./git-core/protocol/side-band";
import type { GitAuthMaterial } from "./git-credentials";
import type { GitHttp } from "./git-authorization";
import { digestBytes } from "./legacy/foundation";

export type GitRemoteTransportResult = {
  revision: string;
  digest: string;
  checkout: string;
  protocol: number;
  repository?: GitRepository;
  refs?: ReadonlyMap<string,string>;
};

export type GitRemoteTransport = {
  fetch(url: string, auth: GitAuthMaterial | undefined, cacheRoot: string, signal?: AbortSignal, requestedRef?: string): Promise<GitRemoteTransportResult>;
};

export type GitPushResult = { remoteOid: string; ref: string; status: "ok" };

function oidFormat(oid: string): GitObjectFormatName {
  return oid.length === 64 ? "sha256" : "sha1";
}

function oidPattern(format: GitObjectFormatName) {
  return new RegExp(`^[0-9a-f]{${format === "sha256" ? 64 : 40}}$`);
}

function capabilityNames(advertised: ReadonlySet<string>): Set<string> {
  return new Set([...advertised].map(value => value.split("=", 1)[0]!));
}

function capabilityFeatures(advertised: ReadonlySet<string>, command: string): Set<string> {
  const value = [...advertised].find(item => item.startsWith(command + "="));
  return new Set(value ? value.slice(command.length + 1).split(" ").filter(Boolean) : []);
}

function authHeaders(remote: HttpRemote, auth?: GitAuthMaterial): HeadersInit {
  if (!auth || auth.kind === "anonymous") return {};
  if (!("credential" in auth) || auth.origin !== new URL(remote.canonical).origin ||
    (remote.protocol !== "https" && !["localhost", "127.0.0.1", "[::1]"].includes(new URL(remote.canonical).hostname))) {
    throw new Error("GIT_REMOTE_ORIGIN_MISMATCH");
  }
  const credential = auth.credential;
  const value = credential.kind === "bearer"
    ? `Bearer ${credential.secret}`
    : `Basic ${Buffer.from(`${credential.username ?? ""}:${credential.secret}`).toString("base64")}`;
  return { authorization: value };
}

type HttpRemote = { protocol: "https" | "http"; host: string; port: number; repositoryPath: string; canonical: string };

function canonicalRemote(value: string): HttpRemote {
  const parsed = new URL(value);
  if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("GIT_TRANSPORT_UNSUPPORTED");
  }
  const path = parsed.pathname.replace(/\/+$/, "").replace(/\.git$/i, "") + ".git";
  return { protocol: parsed.protocol.slice(0, -1) as "https" | "http", host: parsed.host.toLowerCase(), port: Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80)), repositoryPath: path, canonical: `${parsed.protocol}//${parsed.host.toLowerCase()}${path}` };
}

function defaultRef(advertisement: GitAdvertisement): GitAdvertisement["refs"][number] | undefined {
  const symbolic = advertisement.symrefs.get("HEAD");
  if (symbolic) {
    const oid = advertisement.refs.find(ref => ref.name === symbolic)?.oid;
    if (oid) return advertisement.refs.find(ref => ref.name === symbolic);
  }
  for (const name of ["refs/heads/main", "refs/heads/master"]) {
    const oid = advertisement.refs.find(ref => ref.name === name)?.oid;
    if (oid) return advertisement.refs.find(ref => ref.name === name);
  }
  const fallback = advertisement.refs
    .filter(ref => ref.name.startsWith("refs/heads/"))
    .sort((left, right) => left.name.localeCompare(right.name))[0];
  return fallback;
}

async function* responseChunks(response: Response, type: string, limit: number, signal?: AbortSignal) {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    const code = "GIT_REMOTE_HTTP_" + response.status;
    throw new GitCoreError(code, code);
  }
  if (response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/x-git-" + type) {
    await response.body.cancel();
    throw new GitCoreError("GIT_PROTOCOL_CONTENT_TYPE", "GIT_PROTOCOL_CONTENT_TYPE");
  }
  const reader = response.body.getReader();
  let total = 0, done = false;
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    for (;;) {
      signal?.throwIfAborted();
      const next = await reader.read();
      signal?.throwIfAborted();
      if (next.done) { done = true; break; }
      total += next.value.byteLength;
      if (total > limit) throw new GitCoreError("GIT_PACK_INVALID", "GIT_PACK_INVALID");
      yield next.value;
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
    if (!done) cancel();
    reader.releaseLock();
  }
}

async function responseBytes(response: Response, type: string, limit: number, signal?: AbortSignal): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of responseChunks(response, type, limit, signal)) chunks.push(chunk);
  return Buffer.concat(chunks);
}

/** Upload responses stream directly into the repository. Discovery and
 * receive-pack status use the smaller bounded metadata reader. */

export class HttpGitTransport implements GitRemoteTransport {
  constructor(private readonly request: GitHttp = fetch, private readonly maxPackBytes = maxGitPackBytes) {}

  private async discover(remote: HttpRemote, auth: GitAuthMaterial | undefined, signal?: AbortSignal): Promise<GitAdvertisement> {
    const url = infoRefsUrl(remote.canonical, "git-upload-pack");
    for (const version of [2, 1]) {
      const response = await this.request(url, {
        method: "GET", redirect: "error", signal,
        headers: { accept: "application/x-git-upload-pack-advertisement", ...authHeaders(remote, auth), "git-protocol": "version=" + version },
      });
      if (version === 2 && response.status === 415) {
        await response.body?.cancel();
        continue;
      }
      const bytes = await responseBytes(response, "upload-pack-advertisement", 8 * 1024 * 1024, signal);
      const advertisement = parseAdvertisement(bytes, "git-upload-pack");
      if (advertisement.protocol !== 2) return advertisement;
      const commands = capabilityNames(advertisement.capabilities);
      if (version === 2 && commands.has("ls-refs") && commands.has("fetch")) return advertisement;
    }
    throw new Error("GIT_PROTOCOL_UNSUPPORTED");
  }

  async fetch(url: string, auth: GitAuthMaterial | undefined, cacheRoot: string, signal?: AbortSignal, requestedRef?: string): Promise<GitRemoteTransportResult> {
    const remote = canonicalRemote(url);
    if (requestedRef !== undefined && (!isValidRefName(requestedRef) || !requestedRef.startsWith("refs/heads/"))) throw new Error("GIT_REF_INVALID");
    const advertisement = await this.discover(remote, auth, signal);
    const v2 = advertisement.protocol === 2;
    const upload = (body: Buffer) => this.request(remote.canonical + "/git-upload-pack", {
        method: "POST", body: new Uint8Array(body), redirect: "error", signal,
        headers: { "content-type": "application/x-git-upload-pack-request", accept: "application/x-git-upload-pack-result",
          ...authHeaders(remote, auth), ...(v2 ? { "git-protocol": "version=2" } : {}) },
    });
    if (v2) {
      const request = buildV2LsRefsRequest({
        symrefs: true, unborn: capabilityFeatures(advertisement.capabilities, "ls-refs").has("unborn"),
        refPrefixes: requestedRef ? [requestedRef] : ["HEAD", "refs/heads/"], objectFormat: advertisement.objectFormat,
      });
      const refs = parseV2LsRefsResponse(await responseBytes(await upload(request), "upload-pack-result", 8 * 1024 * 1024, signal), advertisement.objectFormat ?? "sha1");
      for (const ref of refs) {
        if (ref.symrefTarget) advertisement.symrefs.set(ref.name, ref.symrefTarget);
        if (!ref.unborn) advertisement.refs.push({ name: ref.name, oid: ref.oid });
      }
    }
    const selected = requestedRef ? advertisement.refs.find(ref => ref.name === requestedRef) : defaultRef(advertisement);
    if (!selected) throw new Error("GIT_REMOTE_REF_NOT_FOUND");
    const format = advertisement.objectFormat ?? oidFormat(selected.oid);
    const wanted = requestedRef ? [selected] : advertisement.refs.filter(ref => ref.name.startsWith("refs/heads/"));
    const wants = [...new Set(wanted.map(ref => ref.oid))];
    const capabilities = ["multi_ack_detailed", "side-band-64k", "ofs-delta", "object-format=sha256"]
      .filter(value => advertisement.capabilities.has(value));
    const request = v2
      ? buildV2FetchRequest({ wants, capabilities: ["ofs-delta"], objectFormat: advertisement.objectFormat })
      : buildUploadPackRequest({ wants, capabilities, objectFormat: format });
    const repoRoot = join(cacheRoot, "repo"), checkout = join(cacheRoot, "checkout");
    await mkdir(cacheRoot, { recursive: true });
    // Own only the directories created by this attempt. A caller may already
    // have its own cache or checkout, which must never be removed on failure.
    await mkdir(repoRoot, { mode: 0o700 });
    let ownedCheckout = false;
    try {
      const repository = await GitRepository.init(repoRoot, format === "sha256" ? SHA256_FORMAT : SHA1_FORMAT);
      signal?.throwIfAborted();
      const response = await upload(request);
      try {
        const limit = Math.min(maxGitPackBytes, this.maxPackBytes);
        const chunks = responseChunks(response, "upload-pack-result", limit, signal);
        await repository.importPackStream(uploadPackChunks(chunks, advertisement.protocol), { maxBytes: limit }, signal);
      } finally {
        if (response.body && !response.bodyUsed) await response.body.cancel().catch(() => undefined);
      }
      for (const id of wants) await repository.objects.read(id, "commit");
      await repository.objects.reachable(wants);
      const files = await repository.checkoutFiles(selected.oid);
      signal?.throwIfAborted();
      await mkdir(checkout);
      ownedCheckout = true;
      for (const [path, entry] of files) {
        signal?.throwIfAborted();
        if (entry.kind === "gitlink") continue;
        const target = join(checkout, path);
        await mkdir(join(target, ".."), { recursive: true });
        await writeFile(target, entry.data ?? Buffer.alloc(0), { mode: entry.mode === "100755" ? 0o755 : 0o644, flag: "wx" });
        if (entry.mode === "120000") await chmod(target, 0o644);
      }
      const sourceDigest = digestBytes(await repository.archive(selected.oid));
      signal?.throwIfAborted();
      await repository.refs.transact(wanted.map(ref => ({ ref: ref.name, next: ref.oid, expected: null })));
      await repository.refs.setHead({ kind: "symbolic", ref: selected.name });
      signal?.throwIfAborted();
      return { revision: selected.oid, digest: sourceDigest, checkout, protocol: advertisement.protocol,
        repository, refs: new Map(wanted.map(ref => [ref.name, ref.oid])) };
    } catch (error) {
      if (ownedCheckout) await rm(checkout, { recursive: true, force: true, maxRetries: 3 });
      await rm(repoRoot, { recursive: true, force: true, maxRetries: 3 });
      throw error;
    }
  }

  async observe(url: string, auth: GitAuthMaterial | undefined, ref: string, signal?: AbortSignal,
    service: "git-upload-pack" | "git-receive-pack" = "git-receive-pack"): Promise<string | null> {
    const remote = canonicalRemote(url);
    if (!isValidRefName(ref) || !/^refs\/(heads|tags|remotes\/origin)\//.test(ref)) throw new Error("GIT_REF_INVALID");
    const response = await this.request(infoRefsUrl(remote.canonical, service), {
      method: "GET", headers: { accept: "application/x-" + service + "-advertisement", ...authHeaders(remote, auth), "git-protocol": "version=1" }, redirect: "error", signal,
    });
    const advertisement = parseAdvertisement(await responseBytes(response, service.slice(4) + "-advertisement", 8 * 1024 * 1024, signal), service);
    if (advertisement.protocol === 2) throw new Error("GIT_PROTOCOL_UNSUPPORTED");
    return advertisement.refs.find(item => item.name === ref)?.oid ?? null;
  }

  async push(url: string, auth: GitAuthMaterial | undefined, repository: GitRepository, ref: string, commit: string,
    expected: string | null, signal?: AbortSignal): Promise<GitPushResult> {
    const remote = canonicalRemote(url);
    const format = repository.format().name;
    if (!isValidRefName(ref) || !ref.startsWith("refs/heads/") || !oidPattern(format).test(commit)
      || expected !== null && !oidPattern(format).test(expected)) throw new Error("GIT_REF_INVALID");
    const discoveryResponse = await this.request(infoRefsUrl(remote.canonical, "git-receive-pack"), {
      method: "GET", headers: { accept: "application/x-git-receive-pack-advertisement", ...authHeaders(remote, auth), "git-protocol": "version=1" }, redirect: "error", signal,
    });
    const advertisement = parseAdvertisement(await responseBytes(discoveryResponse, "receive-pack-advertisement", 8 * 1024 * 1024, signal), "git-receive-pack", format);
    const current = advertisement.refs.find(item => item.name === ref)?.oid ?? null;
    if (current !== expected) throw new Error("GIT_REF_MOVED");
    const capabilities = capabilityNames(advertisement.capabilities);
    const reportStatus = capabilities.has("report-status-v2") ? "report-status-v2"
      : capabilities.has("report-status") ? "report-status" : undefined;
    if (!reportStatus) throw new Error("GIT_PROTOCOL_UNSUPPORTED");
    const requestedCapabilities = [reportStatus, ...["side-band-64k", "ofs-delta", "object-format=sha256"].filter(capability => advertisement.capabilities.has(capability))];
    const pack = await repository.exportPack([commit]);
    const oldOid = expected ?? "0".repeat(format === "sha256" ? 64 : 40);
    const body = buildReceivePackRequest([{ oldOid, newOid: commit, ref }], pack,
      requestedCapabilities, format);
    const response = await this.request(`${remote.canonical}/git-receive-pack`, {
      method: "POST",
      headers: { "content-type": "application/x-git-receive-pack-request", accept: "application/x-git-receive-pack-result", ...authHeaders(remote, auth) },
      body: new Uint8Array(body), redirect: "error", signal,
    });
    const bytes = await responseBytes(response, "receive-pack-result", this.maxPackBytes, signal);
    let report = bytes;
    try {
      const side = decodeSideBandPackets(decodePktLines(bytes));
      if (side.pack.length || side.progress.length || side.fatal) {
        if (side.fatal) throw new Error("GIT_REMOTE_PUSH_REJECTED");
        report = side.pack;
      }
    } catch (error) {
      if (error instanceof Error && error.message === "GIT_REMOTE_PUSH_REJECTED") throw error;
      // receive-pack commonly returns unbanded report-status packets.
    }
    // Once the POST is sent, a broken or incomplete report needs observation
    // before retry. Only an explicit unpack or per-ref error proves rejection.
    let status: ReturnType<typeof parseReportStatus>;
    try { status = parseReportStatus(report); }
    catch { throw new Error("GIT_REMOTE_PUSH_UNCERTAIN"); }
    if (status.unpack !== "ok") throw new Error("GIT_REMOTE_PUSH_REJECTED");
    if (!status.refs.has(ref)) throw new Error("GIT_REMOTE_PUSH_UNCERTAIN");
    if (status.refs.get(ref) !== "ok") throw new Error("GIT_REMOTE_PUSH_REJECTED");
    return { remoteOid: commit, ref, status: "ok" };
  }
}
