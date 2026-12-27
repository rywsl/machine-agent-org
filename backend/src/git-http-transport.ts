import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { GitRepository } from "./git-core/repository";
import { SHA1_FORMAT, SHA256_FORMAT, type GitObjectFormatName } from "./git-core/types";
import { parseAdvertisement } from "./git-core/protocol/advertisement";
import { buildReceivePackRequest, buildUploadPackRequest, buildV2FetchRequest, buildV2LsRefsRequest, parseReportStatus, parseUploadPackResponse, parseV2FetchResponse, parseV2LsRefsResponse } from "./git-core/protocol/smart-http";
import { decodePktLines } from "./git-core/protocol/pkt-line";
import { decodeSideBandPackets } from "./git-core/protocol/side-band";
import { infoRefsUrl } from "./git-core/protocol/smart-http";
import type { GitAuthMaterial } from "./git-credentials";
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
  fetch(url: string, auth: GitAuthMaterial | undefined, cacheRoot: string, signal?: AbortSignal): Promise<GitRemoteTransportResult>;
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

function authHeaders(auth?: GitAuthMaterial): HeadersInit {
  if (!auth || auth.kind === "anonymous" || !("credential" in auth)) return {};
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

function defaultRef(advertisement: Awaited<ReturnType<typeof parseAdvertisement>>): Awaited<ReturnType<typeof parseAdvertisement>>["refs"][number] | undefined {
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

async function responseBytes(response: Response, limit: number, signal?: AbortSignal): Promise<Buffer> {
  if (!response.ok || !response.body) throw new Error(`GIT_REMOTE_HTTP_${response.status}`);
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      signal?.throwIfAborted();
      const next = await reader.read();
      if (next.done) break;
      total += next.value.byteLength;
      if (total > limit) throw new Error("GIT_PACK_INVALID");
      chunks.push(Buffer.from(next.value));
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks);
}

export class HttpGitTransport implements GitRemoteTransport {
  constructor(private readonly request: typeof fetch = fetch, private readonly maxPackBytes = 128 * 1024 * 1024) {}

  async fetch(url: string, auth: GitAuthMaterial | undefined, cacheRoot: string, signal?: AbortSignal): Promise<GitRemoteTransportResult> {
    const remote = canonicalRemote(url);
    const discoveryUrl = infoRefsUrl(remote.canonical, "git-upload-pack");
    const v2Discovery = await this.request(discoveryUrl, {
      method: "GET", headers: { accept: "application/x-git-upload-pack-advertisement", ...authHeaders(auth), "git-protocol": "version=2" }, redirect: "error", signal,
    });
    let discovery = v2Discovery;
    if (!discovery.ok && [400, 404, 405, 415].includes(discovery.status)) {
      discovery = await this.request(discoveryUrl, {
        method: "GET", headers: { accept: "application/x-git-upload-pack-advertisement", ...authHeaders(auth), "git-protocol": "version=1" }, redirect: "error", signal,
      });
    }
    let advertisement = parseAdvertisement(await responseBytes(discovery, 8 * 1024 * 1024, signal), "git-upload-pack");
    let selected = defaultRef(advertisement);
    let format: GitObjectFormatName;
    let wanted: { oid: string; name: string }[];
    let requestBody: Buffer;
    let requestHeaders: HeadersInit;
    let response: Response;
    if (advertisement.protocol === 2) {
      const commandCapabilities = capabilityNames(advertisement.capabilities);
      if (!commandCapabilities.has("ls-refs") || !commandCapabilities.has("fetch")) throw new Error("GIT_PROTOCOL_UNSUPPORTED");
      const lsRefs = await this.request(`${remote.canonical}/git-upload-pack`, {
        method: "POST",
        headers: { "content-type": "application/x-git-upload-pack-request", accept: "application/x-git-upload-pack-result", ...authHeaders(auth), "git-protocol": "version=2" },
        body: buildV2LsRefsRequest({ peel: true, symrefs: true, unborn: capabilityFeatures(advertisement.capabilities, "ls-refs").has("unborn"), refPrefixes: ["HEAD", "refs/heads/"] }),
        redirect: "error", signal,
      });
      try {
        const refs = parseV2LsRefsResponse(await responseBytes(lsRefs, 8 * 1024 * 1024, signal), advertisement.objectFormat);
        const v2Refs = refs.filter(ref => !ref.unborn && ref.oid).map(ref => ({ oid: ref.oid, name: ref.name, ...(ref.symrefTarget ? {} : {}) }));
        const symrefs = new Map(refs.filter(ref => ref.symrefTarget).map(ref => [ref.name, ref.symrefTarget!]));
        const listed: Awaited<ReturnType<typeof parseAdvertisement>> = { ...advertisement, refs: v2Refs, symrefs };
        selected = defaultRef(listed);
        advertisement = listed;
      } catch (error) {
        if (!lsRefs.ok) throw error;
        throw error;
      }
      if (!selected) throw new Error("GIT_REMOTE_REF_NOT_FOUND");
      format = advertisement.objectFormat ?? oidFormat(selected.oid);
      const advertised = advertisement.refs.filter(ref => ref.name.startsWith("refs/heads/") && oidPattern(format).test(ref.oid));
      wanted = advertised.length ? advertised : [selected];
      const fetchCapabilities = capabilityFeatures(advertisement.capabilities, "fetch").has("ofs-delta") ? ["ofs-delta"] : [];
      requestBody = buildV2FetchRequest({ wants: wanted.map(ref => ref.oid), capabilities: fetchCapabilities, objectFormat: format });
      requestHeaders = { "content-type": "application/x-git-upload-pack-request", accept: "application/x-git-upload-pack-result", ...authHeaders(auth), "git-protocol": "version=2" };
      response = await this.request(`${remote.canonical}/git-upload-pack`, { method: "POST", headers: requestHeaders, body: requestBody, redirect: "error", signal });
    } else {
      if (!selected) throw new Error("GIT_REMOTE_REF_NOT_FOUND");
      format = advertisement.objectFormat ?? oidFormat(selected.oid);
      const advertised = advertisement.refs.filter(ref => ref.name.startsWith("refs/heads/") && oidPattern(format).test(ref.oid));
      wanted = advertised.length ? advertised : [selected];
      requestBody = buildUploadPackRequest({ wants: wanted.map(ref => ref.oid), capabilities: ["multi_ack_detailed", "side-band-64k", "ofs-delta"], objectFormat: format });
      requestHeaders = { "content-type": "application/x-git-upload-pack-request", accept: "application/x-git-upload-pack-result", ...authHeaders(auth) };
      response = await this.request(`${remote.canonical}/git-upload-pack`, { method: "POST", headers: requestHeaders, body: requestBody, redirect: "error", signal });
    }
    if (!selected) throw new Error("GIT_REMOTE_REF_NOT_FOUND");
    const repository = await GitRepository.init(join(cacheRoot, "repo"), format === "sha256" ? SHA256_FORMAT : SHA1_FORMAT);
    const bytes = await responseBytes(response, this.maxPackBytes, signal);
    let pack: Buffer;
    if (bytes.subarray(0, 4).toString("ascii") === "PACK") pack = bytes;
    else if (advertisement.protocol === 2) {
      const parsed = parseV2FetchResponse(bytes);
      if (parsed.fatal) throw new Error("GIT_REMOTE_FETCH_REJECTED");
      pack = parsed.pack;
    }
    else {
      try {
        pack = parseUploadPackResponse(bytes).pack;
      } catch {
        // Upload-pack commonly prefixes side-band data with an unbanded NAK
        // packet. Ignore protocol status packets and decode the side-band
        // frames that carry the pack and progress stream.
        const packets = decodePktLines(bytes);
        pack = decodeSideBandPackets(packets.filter(packet => packet.kind !== "data" || [1, 2, 3].includes(packet.payload[0] as number))).pack;
      }
    }
    if (pack.subarray(0, 4).toString("ascii") !== "PACK") throw new Error("GIT_PACK_INVALID");
    await repository.importPack(pack);
    for (const ref of wanted) await repository.refs.update(ref.name, ref.oid, null);
    const checkout = join(cacheRoot, "checkout");
    await mkdir(checkout, { recursive: true });
    for (const [path, entry] of await repository.files(selected.oid)) {
      if (entry.kind === "gitlink") continue;
      const target = join(checkout, path);
      await mkdir(join(target, ".."), { recursive: true });
      await writeFile(target, entry.data ?? Buffer.alloc(0), { mode: entry.mode === "100755" ? 0o755 : 0o644 });
      if (entry.mode === "120000") await chmod(target, 0o644);
    }
    const sourceDigest = digestBytes(await repository.archive(selected.oid));
    return { revision: selected.oid, digest: sourceDigest, checkout, protocol: advertisement.protocol,
      repository, refs: new Map(wanted.map(ref => [ref.name, ref.oid])) };
  }

  async observe(url: string, auth: GitAuthMaterial | undefined, ref: string, signal?: AbortSignal): Promise<string | null> {
    const remote = canonicalRemote(url);
    if (!/^refs\/(heads|tags|remotes\/origin)\/[A-Za-z0-9._/-]+$/.test(ref)) throw new Error("GIT_REF_INVALID");
    const response = await this.request(infoRefsUrl(remote.canonical, "git-receive-pack"), {
      method: "GET", headers: { accept: "application/x-git-receive-pack-advertisement", ...authHeaders(auth), "git-protocol": "version=1" }, redirect: "error", signal,
    });
    const advertisement = parseAdvertisement(await responseBytes(response, 8 * 1024 * 1024, signal), "git-receive-pack");
    return advertisement.refs.find(item => item.name === ref)?.oid ?? null;
  }

  async push(url: string, auth: GitAuthMaterial | undefined, repository: GitRepository, ref: string, commit: string,
    expected: string | null, signal?: AbortSignal): Promise<GitPushResult> {
    const remote = canonicalRemote(url);
    const format = repository.format().name;
    if (!/^refs\/heads\/[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(ref) || !oidPattern(format).test(commit)
      || expected !== null && !oidPattern(format).test(expected)) throw new Error("GIT_REF_INVALID");
    const discoveryResponse = await this.request(infoRefsUrl(remote.canonical, "git-receive-pack"), {
      method: "GET", headers: { accept: "application/x-git-receive-pack-advertisement", ...authHeaders(auth), "git-protocol": "version=1" }, redirect: "error", signal,
    });
    const advertisement = parseAdvertisement(await responseBytes(discoveryResponse, 8 * 1024 * 1024, signal), "git-receive-pack", format);
    const current = advertisement.refs.find(item => item.name === ref)?.oid ?? null;
    if (current !== expected) throw new Error("GIT_REF_MOVED");
    const capabilities = capabilityNames(advertisement.capabilities);
    const reportStatus = capabilities.has("report-status-v2") ? "report-status-v2"
      : capabilities.has("report-status") ? "report-status" : undefined;
    if (!reportStatus) throw new Error("GIT_PROTOCOL_UNSUPPORTED");
    const requestedCapabilities = [reportStatus, ...["side-band-64k", "ofs-delta"].filter(capability => capabilities.has(capability))];
    const pack = await repository.exportPack([commit]);
    const oldOid = expected ?? "0".repeat(format === "sha256" ? 64 : 40);
    const body = buildReceivePackRequest([{ oldOid, newOid: commit, ref }], pack,
      requestedCapabilities, format);
    const response = await this.request(`${remote.canonical}/git-receive-pack`, {
      method: "POST",
      headers: { "content-type": "application/x-git-receive-pack-request", accept: "application/x-git-receive-pack-result", ...authHeaders(auth) },
      body, redirect: "error", signal,
    });
    const bytes = await responseBytes(response, this.maxPackBytes, signal);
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
    const status = parseReportStatus(report);
    if (status.unpack && status.unpack !== "ok") throw new Error("GIT_REMOTE_PUSH_REJECTED");
    const refStatus = status.refs.get(ref);
    if (refStatus !== "ok") throw new Error("GIT_REMOTE_PUSH_REJECTED");
    return { remoteOid: commit, ref, status: "ok" };
  }
}
