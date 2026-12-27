import { gitPack, type GitObjects } from "../../machine-git-pack";
import { parseCommitBody, parseTagBody, parseTreeBody } from "../object-store";
import type { GitRepository } from "../repository";
import { GitCoreError, assertObjectId, type GitObjectFormat, type HeadState } from "../types";
import { encodeAdvertisement } from "./advertisement";
import { decodePktLines, encodePktLine, pktDelimiter, pktFlush, MAX_PAYLOAD_LENGTH } from "./pkt-line";
import { encodeSideBand } from "./side-band";

const invalid = (): never => { throw new GitCoreError("GIT_PROTOCOL_INVALID", "Invalid upload-pack command"); };
const line = (value: string) => encodePktLine(Buffer.from(value + "\n"));

export function advertiseUploadPackV2(format: GitObjectFormat): Buffer {
  return encodeAdvertisement({
    protocol: 2, objectFormat: format.name, refs: [], shallow: new Set(), symrefs: new Map(),
    capabilities: new Set(["agent=mao/1", "ls-refs=unborn", "fetch=shallow filter"]),
  });
}

function parseCommand(bytes: Uint8Array, format: GitObjectFormat) {
  const packets = decodePktLines(bytes);
  if (packets.pop()?.kind !== "flush") return invalid();
  let command = "", objectFormat = "", inArgs = false;
  const args: string[] = [];
  for (const packet of packets) {
    if (packet.kind === "delimiter" && !inArgs && command) {
      inArgs = true;
      continue;
    }
    if (packet.kind !== "data") return invalid();
    const text = packet.payload.toString("utf8").replace(/\n$/, "");
    if (!text || /[\0\r\n]/.test(text)) return invalid();
    if (inArgs) args.push(text);
    else if (!command && (text === "command=ls-refs" || text === "command=fetch")) command = text.slice(8);
    else if (!objectFormat && /^object-format=(sha1|sha256)$/.test(text)) objectFormat = text.slice(14);
    else if (!/^agent=[!-~]+$/.test(text)) return invalid();
  }
  if (!command || (objectFormat || "sha1") !== format.name) return invalid();
  return { command, args };
}

async function listRefs(repository: GitRepository, refs: Map<string, string>, head: HeadState, args: string[]) {
  const prefixes: string[] = [];
  const options = new Set<string>();
  for (const arg of args) {
    if (arg.startsWith("ref-prefix ")) {
      if (prefixes.length >= 256) return invalid();
      prefixes.push(arg.slice(11));
    } else if (["unborn", "symrefs", "peel"].includes(arg)) options.add(arg);
    else return invalid();
  }
  const matches = (name: string) => !prefixes.length || prefixes.some(prefix => name.startsWith(prefix));
  const frames: Buffer[] = [];
  if (matches("HEAD")) {
    const oid = head.kind === "detached" ? head.oid : refs.get(head.ref);
    if (oid || (head.kind === "unborn" && options.has("unborn"))) {
      const symref = head.kind !== "detached" && (options.has("symrefs") || !oid) ? " symref-target:" + head.ref : "";
      frames.push(line((oid ?? "unborn") + " HEAD" + symref));
    }
  }
  for (const [name, oid] of refs) {
    if (!matches(name)) continue;
    let target = oid;
    if (options.has("peel") && name.startsWith("refs/tags/")) {
      for (let n = 0; ; n++) {
        if (n > 64) return invalid();
        const object = await repository.objects.read(target);
        if (object.kind !== "tag") break;
        target = parseTagBody(object.body, repository.format()).oid;
      }
    }
    frames.push(line(oid + " " + name + (target === oid ? "" : " peeled:" + target)));
  }
  return Buffer.concat([...frames, pktFlush()]);
}

function fetchArguments(args: string[], format: GitObjectFormat) {
  const wants = new Set<string>(), haves = new Set<string>(), shallow = new Set<string>(), exclude = new Set<string>();
  let depth: number | undefined, since: number | undefined, blobLimit: number | undefined;
  let done = false, relative = false, includeTag = false;
  for (const arg of args) {
    if (done) return invalid();
    if (arg === "done") done = true;
    else if (arg === "include-tag") includeTag = true;
    else if (arg === "deepen-relative") relative = true;
    else if (arg.startsWith("want ")) wants.add(assertObjectId(arg.slice(5), format));
    else if (arg.startsWith("have ")) haves.add(assertObjectId(arg.slice(5), format));
    else if (arg.startsWith("shallow ")) shallow.add(assertObjectId(arg.slice(8), format));
    else if (depth === undefined && /^deepen [1-9][0-9]{0,9}$/.test(arg)) depth = Number(arg.slice(7));
    else if (since === undefined && /^deepen-since [0-9]{1,12}$/.test(arg)) since = Number(arg.slice(13));
    else if (arg.startsWith("deepen-not ") && arg.length > 11) exclude.add(arg.slice(11));
    else if (blobLimit === undefined && arg === "filter blob:none") blobLimit = 0;
    else if (blobLimit === undefined && /^filter blob:limit=[0-9]{1,12}$/.test(arg)) blobLimit = Number(arg.slice(18));
    else if (!["thin-pack", "no-progress", "ofs-delta"].includes(arg)) return invalid();
  }
  if (!wants.size || (depth !== undefined && (since !== undefined || exclude.size)) || (relative && !depth)) return invalid();
  return { wants, haves, shallow, exclude, depth, since, blobLimit, done, relative, includeTag };
}

/** Only the closure of authoritative refs is visible, including for lazy object requests. */
function selectObjects(objects: GitObjects, refs: Map<string, string>, request: ReturnType<typeof fetchArguments>, format: GitObjectFormat) {
  const { wants, depth, relative, shallow, since, blobLimit } = request;
  const selected: GitObjects = new Map(), boundary = new Set<string>();
  const excluded = new Set<string>();
  const exclusions: string[] = [];
  for (const name of request.exclude) {
    const oid = refs.get(name) ?? refs.get("refs/heads/" + name) ?? refs.get("refs/tags/" + name);
    if (!oid) return invalid();
    exclusions.push(oid);
  }
  while (exclusions.length) {
    const id = exclusions.pop()!;
    if (excluded.has(id)) continue;
    excluded.add(id);
    const object = objects.get(id);
    if (object?.kind === "tag") exclusions.push(parseTagBody(object.body, format).oid);
    else if (object?.kind === "commit") {
      for (const parent of parseCommitBody(object.body, format).parents) exclusions.push(parent);
    }
    else return invalid();
  }
  const queue = [...wants].map(id => ({ id, level: relative && shallow.size ? 0 : 1 }));
  const parents = new Map<string, string[]>();
  for (let i = 0; i < queue.length; i++) {
    const { id, level } = queue[i]!;
    if (selected.has(id) || excluded.has(id)) continue;
    const object = objects.get(id);
    if (!object) return invalid();
    if (object.kind === "commit") {
      const commit = parseCommitBody(object.body, format);
      if (since !== undefined && Number(commit.committer.split(" ").at(-2)) < since) continue;
      let next = level + 1;
      if (relative && level === 0) next = shallow.has(id) ? 1 : 0;
      if (!depth || level < depth) for (const parent of commit.parents) queue.push({ id: parent, level: next });
      parents.set(id, commit.parents);
      queue.push({ id: commit.tree, level });
    } else if (object.kind === "tree") {
      for (const entry of parseTreeBody(object.body, format)) if (entry.kind !== "gitlink") queue.push({ id: entry.oid, level });
    } else if (object.kind === "tag") {
      queue.push({ id: parseTagBody(object.body, format).oid, level });
    } else if (blobLimit !== undefined && object.body.length >= blobLimit && !wants.has(id)) continue;
    selected.set(id, object);
  }
  if (!selected.size) return invalid();
  for (const [id, links] of parents) if (links.some(link => !selected.has(link))) boundary.add(id);
  if (request.includeTag) {
    for (const [name, id] of refs) {
      if (!name.startsWith("refs/tags/")) continue;
      const tag = objects.get(id);
      if (tag?.kind === "tag" && selected.has(parseTagBody(tag.body, format).oid)) selected.set(id, tag);
    }
  }
  return { selected, boundary };
}

async function fetchObjects(repository: GitRepository, refs: Map<string, string>, args: string[]) {
  const format = repository.format();
  const request = fetchArguments(args, format);
  const objects = await repository.objects.reachable([...refs.values()]);
  for (const want of request.wants) if (!objects.has(want)) return invalid();
  const frames: Buffer[] = [];
  if (!request.done) {
    frames.push(line("acknowledgments"));
    for (const id of request.haves) if (objects.get(id)?.kind === "commit") frames.push(line("ACK " + id));
    if (frames.length === 1) frames.push(line("NAK"));
    return Buffer.concat([...frames, pktFlush()]);
  }
  const { selected, boundary } = selectObjects(objects, refs, request, format);
  // In a shallow/filtered clone a "have" need not imply the full graph. A
  // complete client can reuse its known commit, tree and blob closure.
  if (request.haves.size && !request.shallow.size && !request.depth && request.since === undefined
    && !request.exclude.size && request.blobLimit === undefined) {
    const common = [...request.haves].filter(id => objects.get(id)?.kind === "commit");
    if (common.length) {
      const known = await repository.objects.reachable(common);
      for (const id of known.keys()) if (!request.wants.has(id)) selected.delete(id);
    }
  }
  if (request.depth || request.since !== undefined || request.exclude.size) {
    frames.push(line("shallow-info"));
    for (const id of boundary) if (!request.shallow.has(id)) frames.push(line("shallow " + id));
    for (const id of request.shallow) if (selected.has(id) && !boundary.has(id)) frames.push(line("unshallow " + id));
    frames.push(pktDelimiter());
  }
  const pack = gitPack(selected, format);
  frames.push(line("packfile"));
  for (let offset = 0; offset < pack.length; offset += MAX_PAYLOAD_LENGTH - 1) {
    frames.push(encodeSideBand(1, pack.subarray(offset, offset + MAX_PAYLOAD_LENGTH - 1)));
  }
  return Buffer.concat([...frames, pktFlush()]);
}

/** One stateless upload-pack request. Receive-pack uses its separate legacy wire format. */
export async function serveUploadPackV2(repository: GitRepository, bytes: Uint8Array) {
  const { command, args } = parseCommand(bytes, repository.format());
  const refs = await repository.refs.list();
  return command === "ls-refs"
    ? listRefs(repository, refs, await repository.refs.head(), args)
    : fetchObjects(repository, refs, args);
}
