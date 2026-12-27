import type { GitRepository } from "./git-core/repository";
import { GitCoreError, isValidRefName, type RefChange } from "./git-core/types";
import { advertiseUploadPackV2, serveUploadPackV2 } from "./git-core/protocol/upload-pack-v2";
import {
  encodeAdvertisement, encodePktLine, encodeSideBand, parseReceivePackCommands,
  parseUploadPackRequest, pktFlush, type GitAdvertisement,
} from "./git-core/protocol";

type Service = "git-receive-pack" | "git-upload-pack";
const invalid = (): never => { throw new GitCoreError("GIT_PROTOCOL_INVALID", "Invalid Git service request"); };
const line = (value: string) => encodePktLine(Buffer.from(value + "\n"));

async function advertise(repository: GitRepository, service: Service, protocol: 0 | 1) {
  const refs = await repository.refs.list();
  const advertisedRefs = [...refs].map(([name, oid]) => ({ name, oid }));
  const head = await repository.refs.head();
  const symrefs = new Map<string, string>();
  if (service === "git-upload-pack") {
    if (head.kind === "symbolic" && refs.has(head.ref)) {
      advertisedRefs.unshift({ name: "HEAD", oid: refs.get(head.ref)! });
      symrefs.set("HEAD", head.ref);
    } else if (head.kind === "detached") advertisedRefs.unshift({ name: "HEAD", oid: head.oid });
  }
  // Empty repositories still negotiate capabilities for the initial push.
  if (!advertisedRefs.length) advertisedRefs.push({ name: "capabilities^{}", oid: "0".repeat(repository.format().oidHexLength) });
  const capabilities = service === "git-upload-pack"
    ? new Set(["side-band-64k", "ofs-delta"])
    : new Set(["report-status", "report-status-v2", "ofs-delta", "atomic", "delete-refs"]);
  const advertisement: GitAdvertisement = {
    service, protocol, refs: advertisedRefs, capabilities, symrefs, shallow: new Set(), objectFormat: repository.format().name,
  };
  return encodeAdvertisement(advertisement);
}

async function uploadPack(repository: GitRepository, bytes: Uint8Array) {
  const request = parseUploadPackRequest(bytes, repository.format().name);
  const targets = new Set((await repository.refs.list()).values());
  if (request.wants.some(oid => !targets.has(oid))) return invalid();
  const frames = [line("NAK")];
  if (!request.done) return Buffer.concat(frames);
  const pack = await repository.exportPack(request.wants);
  if (!request.capabilities?.includes("side-band-64k")) return Buffer.concat([...frames, pack]);
  for (let offset = 0; offset < pack.length; offset += 65_500) {
    frames.push(encodeSideBand(1, pack.subarray(offset, offset + 65_500)));
  }
  return Buffer.concat([...frames, pktFlush()]);
}

async function receivePack(repository: GitRepository, bytes: Uint8Array) {
  const { commands, pack } = parseReceivePackCommands(bytes, repository.format().name);
  const capabilities = commands[0]?.options ?? [];
  const atomic = capabilities.includes("atomic");
  const zero = "0".repeat(repository.format().oidHexLength);
  if (!commands.length || new Set(commands.map(command => command.ref)).size !== commands.length) return invalid();
  if (capabilities.some(value => value.startsWith("object-format=") && value !== "object-format=" + repository.format().name)) return invalid();
  if (commands.some(({ ref }) => !isValidRefName(ref))) return invalid();
  // A delete-only request ends at the command flush, without a PACK header.
  if (pack.length) await repository.importPack(pack);
  const refs = await repository.refs.list();
  const changes: RefChange[] = [];
  const rejected = new Map<string, string>();
  for (const { oldOid, newOid, ref } of commands) {
    const expected = oldOid === zero ? null : oldOid;
    const next = newOid === zero ? null : newOid;
    if ((refs.get(ref) ?? null) !== expected || (!next && !expected)) {
      rejected.set(ref, "stale info");
    } else if (!/^refs\/(heads|tags)\/[a-zA-Z0-9][a-zA-Z0-9_./-]{0,159}$/.test(ref)
      || (ref.startsWith("refs/tags/") && (!!expected || !next)) || (!next && ref === "refs/heads/main")) {
      rejected.set(ref, "protected ref");
    } else {
      try {
        if (next) await repository.objects.read(next, ref.startsWith("refs/heads/") ? "commit" : undefined);
        if (expected && next && !await repository.isAncestor(expected, next)) rejected.set(ref, "non-fast-forward");
        else changes.push({ ref, next, expected });
      } catch { rejected.set(ref, "invalid object"); }
    }
  }
  if (atomic) {
    if (!rejected.size) {
      try { await repository.refs.transact(changes); }
      catch { for (const { ref } of changes) rejected.set(ref, "update failed"); }
    } else {
      for (const { ref } of changes) rejected.set(ref, "atomic push failed");
    }
  } else {
    for (const change of changes) {
      try { await repository.refs.transact([change]); }
      catch { rejected.set(change.ref, "update failed"); }
    }
  }
  if (!capabilities.some(value => value === "report-status" || value === "report-status-v2")) return Buffer.alloc(0);
  const statuses = commands.map(({ ref }) => line(rejected.has(ref) ? "ng " + ref + " " + rejected.get(ref) : "ok " + ref));
  return Buffer.concat([line("unpack ok"), ...statuses, pktFlush()]);
}

/** A request-scoped repository. The gateway publishes its snapshot only after validating grants and the SQL generation. */
export class GitSmartServer {
  constructor(private readonly repository: GitRepository) {}

  async service(service: Service, discovery: boolean, input?: Uint8Array, protocol: 0 | 1 | 2 = 0): Promise<Buffer> {
    const bytes = input ?? Buffer.alloc(0);
    if (protocol === 2 && service === "git-upload-pack") {
      return discovery ? advertiseUploadPackV2(this.repository.format()) : serveUploadPackV2(this.repository, bytes);
    }
    // Git push has no protocol-v2 command. Keep wire version separate from report-status-v2.
    if (discovery) return advertise(this.repository, service, protocol === 1 ? 1 : 0);
    return service === "git-upload-pack" ? uploadPack(this.repository, bytes) : receivePack(this.repository, bytes);
  }
}
