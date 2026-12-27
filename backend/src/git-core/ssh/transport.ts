import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { GitRemote, GitSshSigner, SshHostKeyPolicy } from "../../git-credentials";
import { sshErrorCodes, SshTransportError } from "./errors";
import { requireHostKey, type SshHostKey } from "./host-key";
import { TcpSshSessionFactory, type SshExecDuplexOptions, type SshExecDuplexResult, type SshSession as ClientSshSession } from "./client";
import { parseAdvertisement, type GitAdvertisement } from "../protocol/advertisement";
import { buildReceivePackRequest, buildUploadPackRequest, parseReportStatus, parseUploadPackResponse } from "../protocol/smart-http";
import { decodePktLine, decodePktLines, encodePktLine, pktDelimiter, pktFlush, pktResponseEnd, PktLineDecoder, type PktLine } from "../protocol/pkt-line";
import { decodeSideBandPackets } from "../protocol/side-band";
import { GitRepository } from "../repository";
import { SHA1_FORMAT, SHA256_FORMAT, type GitObjectFormatName } from "../types";
import { digestBytes } from "../../legacy/foundation";

export type SshExecCommand = "git-upload-pack" | "git-receive-pack";

export function sshGitExecCommand(command: SshExecCommand, repositoryPath: string): string {
  if (!/^\/[A-Za-z0-9._~!$&'()*+,;=:@%\/-]+$/.test(repositoryPath) || repositoryPath.includes("//") || repositoryPath.includes("..")) {
    throw new SshTransportError(sshErrorCodes.commandInvalid, "invalid SSH Git repository path");
  }
  return command + " '" + repositoryPath.replace(/'/g, "'\\''") + "'";
}

export type SshTransportSession = ClientSshSession;

export interface SshSessionFactory {
  connect(remote: GitRemote, signer: GitSshSigner, hostKeyPolicy: SshHostKeyPolicy, signal?: AbortSignal): Promise<SshTransportSession>;
}

export type SshGitTransportOptions = { factory?: SshSessionFactory; tcp?: boolean };

export type SshGitAdvertisement = GitAdvertisement;
export type SshGitFetchResult = {
  revision: string;
  digest: string;
  checkout: string;
  protocol: number;
  repository?: GitRepository;
  refs?: ReadonlyMap<string, string>;
};
export type SshGitPushResult = { remoteOid: string; ref: string; status: "ok" };

class PacketQueue {
  private readonly packets: PktLine[] = [];
  private readonly waiters: Array<(packet: PktLine | null) => void> = [];
  private ended = false;
  push(packet: PktLine): void {
    const waiter = this.waiters.shift();
    if (waiter) waiter(packet);
    else this.packets.push(packet);
  }
  end(): void {
    this.ended = true;
    while (this.waiters.length) this.waiters.shift()!(null);
  }
  async next(): Promise<PktLine | null> {
    if (this.packets.length) return this.packets.shift()!;
    if (this.ended) return null;
    return new Promise(resolve => this.waiters.push(resolve));
  }
}

function encodePackets(packets: readonly PktLine[]): Buffer {
  return Buffer.concat(packets.map(packet => {
    if (packet.kind === "data") return encodePktLine(packet.payload);
    if (packet.kind === "flush") return pktFlush();
    if (packet.kind === "delimiter") return pktDelimiter();
    if (packet.kind === "response-end") return pktResponseEnd();
    return Buffer.from("0004", "ascii");
  }));
}

function formatForAdvertisement(advertisement: GitAdvertisement): GitObjectFormatName {
  return advertisement.objectFormat ?? (advertisement.refs.some(ref => ref.oid.length === 64) ? "sha256" : "sha1");
}

function oidZero(format: GitObjectFormatName): string { return "0".repeat(format === "sha256" ? 64 : 40); }

function defaultRef(advertisement: GitAdvertisement): GitAdvertisement["refs"][number] | undefined {
  const symbolic = advertisement.symrefs.get("HEAD");
  if (symbolic) {
    const ref = advertisement.refs.find(item => item.name === symbolic);
    if (ref) return ref;
  }
  for (const name of ["refs/heads/main", "refs/heads/master"]) {
    const ref = advertisement.refs.find(item => item.name === name);
    if (ref) return ref;
  }
  return advertisement.refs.filter(ref => ref.name.startsWith("refs/heads/")).sort((a, b) => a.name.localeCompare(b.name))[0];
}

function protocolError(message: string): never { throw new SshTransportError(sshErrorCodes.protocol, message); }

async function interactiveAdvertisement(
  session: SshTransportSession,
  command: SshExecCommand,
  repositoryPath: string,
  requestFactory: (advertisement: GitAdvertisement) => Uint8Array | undefined | Promise<Uint8Array | undefined>,
  signal?: AbortSignal,
): Promise<{ advertisement: GitAdvertisement; raw: Buffer; result: SshExecDuplexResult }> {
  if (!session.execDuplex) throw new SshTransportError(sshErrorCodes.unsupported, "SSH session duplex is not available in this build");
  const queue = new PacketQueue();
  const decoder = new (class {
    private readonly decoder = new PktLineDecoder();
    push(chunk: Uint8Array) { for (const packet of this.decoder.push(chunk)) queue.push(packet); }
    finish() { try { this.decoder.finish(); } catch { /* session error is authoritative */ } queue.end(); }
  })();
  let advertisement: GitAdvertisement | undefined;
  let raw = Buffer.alloc(0);
  let requestFailure: unknown;
  const stdin = async function* (): AsyncGenerator<Uint8Array> {
    const packets: PktLine[] = [];
    for (;;) {
      const packet = await queue.next();
      if (!packet) return;
      packets.push(packet);
      if (packet.kind !== "flush") continue;
      try {
        const parsed = parseAdvertisement(encodePackets(packets), command === "git-upload-pack" ? "git-upload-pack" : "git-receive-pack");
        if (!parsed.refs.length && parsed.protocol !== 2) continue;
        advertisement = parsed;
        raw = encodePackets(packets);
        try {
          const request = await requestFactory(parsed);
          if (request) yield request;
        } catch (error) {
          requestFailure = error;
          throw error;
        }
        return;
      } catch (error) {
        if (error instanceof Error && /empty|truncated|pkt-line/.test(error.message)) continue;
        throw error;
      }
    }
  };
  let result: SshExecDuplexResult;
  try {
    result = await session.execDuplex(sshGitExecCommand(command, repositoryPath), { signal, stdin: stdin(),
      onStdout: chunk => decoder.push(chunk), onStderr: () => undefined });
  } catch (error) {
    decoder.finish();
    if (requestFailure !== undefined) throw requestFailure;
    if (!advertisement) throw error;
    result = { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), exitStatus: 1 };
  }
  decoder.finish();
  if (!advertisement) protocolError("SSH Git server did not send an advertisement");
  return { advertisement, raw, result };
}

function requireRemoteCommand(command: SshExecCommand, repositoryPath: string): string {
  return sshGitExecCommand(command, repositoryPath);
}

/** Contract-only transport boundary. KEX and encrypted channel implementation are supplied by a later transport stage. */
export class SshGitTransport {
  constructor(private readonly options: SshGitTransportOptions = {}) {}

  async verifyHostKey(policy: SshHostKeyPolicy, hostKey: SshHostKey): Promise<void> {
    await requireHostKey(policy, hostKey);
  }

  private factory(): SshSessionFactory {
    const factory = this.options.factory ?? (this.options.tcp ? new TcpSshSessionFactory() : undefined);
    if (!factory) throw new SshTransportError(sshErrorCodes.unsupported, "SSH transport is not available in this build");
    return factory;
  }

  async exec(remote: GitRemote, signer: GitSshSigner, hostKeyPolicy: SshHostKeyPolicy, command: SshExecCommand, signal?: AbortSignal) {
    const factory = this.factory();
    const session = await factory.connect(remote, signer, hostKeyPolicy, signal);
    try { return await session.exec(sshGitExecCommand(command, remote.repositoryPath), signal); }
    finally { await session.close(); }
  }

  async discover(remote: GitRemote, signer: GitSshSigner, hostKeyPolicy: SshHostKeyPolicy,
    command: SshExecCommand = "git-upload-pack", signal?: AbortSignal): Promise<SshGitAdvertisement> {
    const session = await this.factory().connect(remote, signer, hostKeyPolicy, signal);
    try {
      const result = await interactiveAdvertisement(session, command, remote.repositoryPath, () => undefined, signal);
      return result.advertisement;
    } finally { await session.close(); }
  }

  async fetch(remote: GitRemote, signer: GitSshSigner, hostKeyPolicy: SshHostKeyPolicy,
    cacheRoot: string, signal?: AbortSignal): Promise<SshGitFetchResult> {
    const session = await this.factory().connect(remote, signer, hostKeyPolicy, signal);
    try {
      let selected: GitAdvertisement["refs"][number] | undefined;
      const result = await interactiveAdvertisement(session, "git-upload-pack", remote.repositoryPath, advertisement => {
        selected = defaultRef(advertisement);
        if (!selected) protocolError("SSH Git remote has no branch refs");
        const format = formatForAdvertisement(advertisement);
        const wanted = advertisement.refs.filter(ref => ref.name.startsWith("refs/heads/"));
        const capabilities = new Set([...advertisement.capabilities].map(value => value.split("=", 1)[0]!));
        return buildUploadPackRequest({
          wants: (wanted.length ? wanted : [selected]).map(ref => ref.oid),
          capabilities: ["multi_ack_detailed", "side-band-64k", "ofs-delta"].filter(value => capabilities.has(value)),
          objectFormat: format,
        });
      }, signal);
      if (!selected) protocolError("SSH Git remote has no default ref");
      const format = formatForAdvertisement(result.advertisement);
      const response = Buffer.from(result.result.stdout).subarray(result.raw.length);
      let pack: Buffer;
      if (response.subarray(0, 4).toString("ascii") === "PACK") pack = response;
      else try {
        pack = parseUploadPackResponse(response).pack;
      } catch {
        try {
          const packets = decodePktLines(response);
          const side = decodeSideBandPackets(packets.filter(packet => packet.kind !== "data" || [1, 2, 3].includes(packet.payload[0] as number)));
          if (side.fatal) throw new SshTransportError(sshErrorCodes.protocol, "GIT_REMOTE_FETCH_REJECTED");
          pack = side.pack;
        } catch (error) {
          if (error instanceof SshTransportError) throw error;
          const first = decodePktLine(response).next;
          if (response.subarray(first, first + 4).toString("ascii") !== "PACK") throw new SshTransportError(sshErrorCodes.protocol, "GIT_PACK_INVALID");
          pack = response.subarray(first);
        }
      }
      if (pack.subarray(0, 4).toString("ascii") !== "PACK") protocolError("GIT_PACK_INVALID");
      const repository = await GitRepository.init(join(cacheRoot, "repo"), format === "sha256" ? SHA256_FORMAT : SHA1_FORMAT);
      await repository.importPack(pack);
      const heads = result.advertisement.refs.filter(ref => ref.name.startsWith("refs/heads/"));
      const refs = new Map<string, string>();
      for (const ref of (heads.length ? heads : [selected])) {
        refs.set(ref.name, ref.oid);
        await repository.refs.update(ref.name, ref.oid, null);
      }
      const checkout = join(cacheRoot, "checkout");
      await mkdir(checkout, { recursive: true });
      for (const [path, entry] of await repository.files(selected.oid)) {
        if (entry.kind === "gitlink") continue;
        const target = join(checkout, path);
        await mkdir(join(target, ".."), { recursive: true });
        await writeFile(target, entry.data ?? Buffer.alloc(0), { mode: entry.mode === "100755" ? 0o755 : 0o644 });
        if (entry.mode === "120000") await chmod(target, 0o644);
      }
      return { revision: selected.oid, digest: digestBytes(await repository.archive(selected.oid)), checkout,
        protocol: result.advertisement.protocol, repository, refs };
    } finally { await session.close(); }
  }

  async observe(remote: GitRemote, signer: GitSshSigner, hostKeyPolicy: SshHostKeyPolicy,
    ref: string, signal?: AbortSignal): Promise<string | null> {
    if (!/^refs\/(heads|tags|remotes\/origin)\/[A-Za-z0-9._/-]+$/.test(ref)) throw new SshTransportError(sshErrorCodes.protocol, "GIT_REF_INVALID");
    const advertisement = await this.discover(remote, signer, hostKeyPolicy, "git-receive-pack", signal);
    return advertisement.refs.find(item => item.name === ref)?.oid ?? null;
  }

  async push(remote: GitRemote, signer: GitSshSigner, hostKeyPolicy: SshHostKeyPolicy,
    repository: GitRepository, ref: string, commit: string, expected: string | null, signal?: AbortSignal): Promise<SshGitPushResult> {
    const format = repository.format().name as GitObjectFormatName;
    if (!/^refs\/heads\/[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(ref)) throw new SshTransportError(sshErrorCodes.protocol, "GIT_REF_INVALID");
    const oidPattern = new RegExp(`^[0-9a-f]{${format === "sha256" ? 64 : 40}}$`, "i");
    if (!oidPattern.test(commit) || expected !== null && !oidPattern.test(expected)) throw new SshTransportError(sshErrorCodes.protocol, "GIT_REF_INVALID");
    const session = await this.factory().connect(remote, signer, hostKeyPolicy, signal);
    try {
      const result = await interactiveAdvertisement(session, "git-receive-pack", remote.repositoryPath, async advertisement => {
        const current = advertisement.refs.find(item => item.name === ref)?.oid ?? null;
        if (current !== expected) throw new SshTransportError(sshErrorCodes.protocol, "GIT_REF_MOVED");
        const report = advertisement.capabilities.has("report-status-v2") ? "report-status-v2"
          : advertisement.capabilities.has("report-status") ? "report-status" : undefined;
        if (!report) throw new SshTransportError(sshErrorCodes.unsupported, "GIT_PROTOCOL_UNSUPPORTED");
        const pack = await repository.exportPack([commit]);
        return buildReceivePackRequest([{ oldOid: expected ?? oidZero(format), newOid: commit, ref }], pack,
          [report, ...["side-band-64k", "ofs-delta"].filter(capability => advertisement.capabilities.has(capability))], format);
      }, signal);
      const response = result.result.stdout.subarray(result.raw.length);
      let report = response;
      try {
        const side = decodeSideBandPackets(decodePktLines(response));
        if (side.fatal) throw new SshTransportError(sshErrorCodes.protocol, "GIT_REMOTE_PUSH_REJECTED");
        if (side.pack.length || side.progress.length) report = side.pack;
      } catch (error) {
        if (error instanceof SshTransportError) throw error;
      }
      const status = parseReportStatus(report);
      if (status.unpack && status.unpack !== "ok" || status.refs.get(ref) !== "ok") {
        throw new SshTransportError(sshErrorCodes.protocol, "GIT_REMOTE_PUSH_REJECTED");
      }
      return { remoteOid: commit, ref, status: "ok" };
    } finally { await session.close(); }
  }
}
