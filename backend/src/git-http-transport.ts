import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { GitRepository } from "./git-core/repository";
import { parseAdvertisement } from "./git-core/protocol/advertisement";
import { buildUploadPackRequest, parseUploadPackResponse } from "./git-core/protocol/smart-http";
import { decodePktLines } from "./git-core/protocol/pkt-line";
import { decodeSideBandPackets } from "./git-core/protocol/side-band";
import { infoRefsUrl } from "./git-core/protocol/smart-http";
import type { GitAuthMaterial } from "./git-credentials";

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
    const headers = { accept: "application/x-git-upload-pack-advertisement", ...authHeaders(auth), "git-protocol": "version=1" };
    const discovery = await this.request(infoRefsUrl(remote.canonical, "git-upload-pack"), { method: "GET", headers, redirect: "error", signal });
    const advertisement = parseAdvertisement(await responseBytes(discovery, 8 * 1024 * 1024, signal), "git-upload-pack");
    const selected = defaultRef(advertisement);
    if (!selected) throw new Error("GIT_REMOTE_REF_NOT_FOUND");
    const advertised = advertisement.refs.filter(ref => ref.name.startsWith("refs/heads/") && /^[0-9a-f]{40}$/i.test(ref.oid));
    const wanted = advertised.length ? advertised : [selected];
    const repository = await GitRepository.init(join(cacheRoot, "repo"));
    const request = buildUploadPackRequest({ wants: wanted.map(ref => ref.oid), capabilities: ["multi_ack_detailed", "side-band-64k", "ofs-delta"] });
    const response = await this.request(`${remote.canonical}/git-upload-pack`, { method: "POST", headers: { "content-type": "application/x-git-upload-pack-request", accept: "application/x-git-upload-pack-result", ...authHeaders(auth) }, body: request, redirect: "error", signal });
    const bytes = await responseBytes(response, this.maxPackBytes, signal);
    let pack: Buffer;
    if (bytes.subarray(0, 4).toString("ascii") === "PACK") pack = bytes;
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
    return { revision: selected.oid, digest: `sha256:${selected.oid}`, checkout, protocol: advertisement.protocol,
      repository, refs: new Map(wanted.map(ref => [ref.name, ref.oid])) };
  }
}
