import { decodePktLine, decodePktLines, encodePktLine, pktDelimiter, pktFlush, PktLineDecoder, type PktLine } from "./pkt-line";
import { decodeSideBand, decodeSideBandPackets } from "./side-band";
import type { GitObjectFormatName } from "./advertisement";
import { GitCoreError, isValidRefName } from "../types";

export type FetchRequest = {
  wants: readonly string[];
  haves?: readonly string[];
  capabilities?: readonly string[];
  depth?: number;
  deepenSince?: number;
  deepenNot?: readonly string[];
  done?: boolean;
  objectFormat?: GitObjectFormatName;
};
export type ReceiveCommand = { oldOid: string; newOid: string; ref: string; options?: readonly string[] };
export type V2LsRefsRequest = {
  objectFormat?: GitObjectFormatName;
  peel?: boolean;
  symrefs?: boolean;
  unborn?: boolean;
  refPrefixes?: readonly string[];
};
export type V2LsRefsResult = {
  oid: string;
  name: string;
  peeled?: string;
  symrefTarget?: string;
  unborn?: boolean;
};
export type V2FetchResponse = {
  pack: Buffer;
  progress: Buffer[];
  fatal?: Buffer;
  sections: ReadonlyMap<string, readonly Buffer[]>;
};
const oid = (format: GitObjectFormatName = "sha1") => new RegExp(`^[0-9a-f]{${format === "sha256" ? 64 : 40}}$`, "i");
const protocolError = (message: string): never => { throw new Error(`git-protocol-smart-http-${message}`); };

export function infoRefsUrl(remote: string, service: "git-upload-pack" | "git-receive-pack"): string {
  const url = new URL(remote);
  if (url.protocol !== "http:" && url.protocol !== "https:") protocolError("remote");
  const path = url.pathname.replace(/\/+$/, "");
  if (!path.endsWith("/info/refs")) url.pathname = `${path}/info/refs`;
  url.search = `service=${service}`;
  url.hash = "";
  return url.href;
}

function v2Command(command: string, args: readonly string[] = [], capabilities: readonly string[] = []): Buffer {
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(command)) protocolError("v2-command");
  const capabilityLines = [...new Set(capabilities)].filter(Boolean).map(value => {
    if (!/^[A-Za-z0-9_-]+(?:=[ -~]+)?$/.test(value) || /[\u0000\n\r]/.test(value)) protocolError("v2-capability");
    return encodePktLine(Buffer.from(value + "\n"));
  });
  return Buffer.concat([
    encodePktLine(Buffer.from(`command=${command}\n`)),
    ...capabilityLines,
    pktDelimiter(),
    ...args.map(value => encodePktLine(Buffer.from(value.endsWith("\n") ? value : value + "\n"))),
    pktFlush(),
  ]);
}

export function buildV2LsRefsRequest(request: V2LsRefsRequest = {}): Buffer {
  const args: string[] = [];
  if (request.peel) args.push("peel");
  if (request.symrefs) args.push("symrefs");
  if (request.unborn) args.push("unborn");
  for (const prefix of request.refPrefixes ?? []) {
    if (!prefix || /[\u0000-\u001f\u007f]/.test(prefix)) protocolError("v2-ref-prefix");
    args.push(`ref-prefix ${prefix}`);
  }
  return v2Command("ls-refs", args, request.objectFormat ? ["object-format=" + request.objectFormat] : []);
}

export function buildV2FetchRequest(request: FetchRequest): Buffer {
  const format = request.objectFormat ?? (request.wants.some(id => id.length === 64) ? "sha256" : "sha1");
  if (!request.wants.length || request.wants.some(id => !oid(format).test(id))) protocolError("want");
  const args: string[] = [];
  const capabilities: string[] = [];
  if (request.objectFormat || format === "sha256") capabilities.push("object-format=" + format);
  for (const feature of new Set(request.capabilities)) {
    if (/^agent=[!-~]+$/.test(feature)) capabilities.push(feature);
    else if (["thin-pack", "no-progress", "include-tag", "ofs-delta", "wait-for-done"].includes(feature)) args.push(feature);
    else protocolError("v2-capability");
  }
  for (const id of request.wants) args.push(`want ${id}`);
  for (const id of request.haves ?? []) {
    if (!oid(format).test(id)) protocolError("have");
    args.push(`have ${id}`);
  }
  if (request.depth !== undefined) {
    if (request.deepenSince !== undefined || request.deepenNot?.length) protocolError("deepen-conflict");
    if (!Number.isSafeInteger(request.depth) || request.depth < 1) protocolError("depth");
    args.push(`deepen ${request.depth}`);
  }
  if (request.deepenSince !== undefined) {
    if (!Number.isSafeInteger(request.deepenSince) || request.deepenSince < 0) protocolError("deepen-since");
    args.push(`deepen-since ${request.deepenSince}`);
  }
  for (const value of request.deepenNot ?? []) {
    if (!value || /[\u0000-\u0020\u007f]/.test(value)) protocolError("deepen-not");
    args.push(`deepen-not ${value}`);
  }
  if (request.done !== false) args.push("done");
  return v2Command("fetch", args, capabilities);
}

function v2Response(input: Uint8Array): PktLine[] {
  const packets = decodePktLines(input);
  if (packets.at(-1)?.kind === "response-end") packets.pop();
  if (packets.pop()?.kind !== "flush" || packets.some(p => p.kind !== "data" && p.kind !== "delimiter")) protocolError("v2-framing");
  return packets;
}

export function parseV2LsRefsResponse(input: Uint8Array, requestedFormat?: GitObjectFormatName): V2LsRefsResult[] {
  const result: V2LsRefsResult[] = [];
  const seen = new Set<string>();
  let format = requestedFormat;
  for (const packet of v2Response(input)) {
    if (packet.kind !== "data") protocolError("v2-ls-refs");
    const line = packet.payload.toString("utf8").replace(/\n$/, "");
    const fields = line.split(" ");
    const rawOid = fields.shift() ?? "";
    const name = fields.shift() ?? "";
    if (seen.has(name) || (name !== "HEAD" && !isValidRefName(name))) protocolError("v2-ls-refs");
    seen.add(name);
    const unborn = rawOid === "unborn";
    if (!unborn) {
      format ??= rawOid.length === 64 ? "sha256" : "sha1";
      if (!oid(format).test(rawOid)) protocolError("v2-ls-refs");
    } else if (name !== "HEAD") protocolError("v2-unborn");
    const item: V2LsRefsResult = { oid: unborn ? "" : rawOid.toLowerCase(), name, ...(unborn ? { unborn: true } : {}) };
    for (const attribute of fields) {
      if (attribute.startsWith("peeled:")) {
        if (unborn || item.peeled) protocolError("v2-peeled");
        const peeled = attribute.slice(7);
        if (!oid(format).test(peeled)) protocolError("v2-peeled");
        item.peeled = peeled.toLowerCase();
      } else if (attribute.startsWith("symref-target:")) {
        const target = attribute.slice(14);
        if (!isValidRefName(target) || item.symrefTarget) protocolError("v2-symref");
        item.symrefTarget = target;
      } else protocolError("v2-ls-refs-attribute");
    }
    if (unborn && !item.symrefTarget) protocolError("v2-unborn");
    result.push(item);
  }
  return result;
}

const fetchSections = ["acknowledgments", "shallow-info", "wanted-refs", "packfile-uris", "packfile"];

export function parseV2FetchResponse(input: Uint8Array): V2FetchResponse {
  const packets = v2Response(input);
  const sections = new Map<string, Buffer[]>();
  let previous = -1;
  for (let i = 0; i < packets.length;) {
    const header = packets[i++]!;
    const section = header.payload.toString("utf8").replace(/\n$/, "");
    const rank = fetchSections.indexOf(section);
    if (header.kind !== "data" || rank <= previous) protocolError("v2-section");
    previous = rank;
    if (section === "packfile") {
      const frames = packets.slice(i);
      if (!frames.length || frames.some(p => p.kind !== "data")) protocolError("v2-packfile");
      return { ...decodeSideBandPackets(frames), sections };
    }
    const values: Buffer[] = [];
    while (packets[i]?.kind === "data") values.push(packets[i++]!.payload);
    sections.set(section, values);
    if (i === packets.length && section === "acknowledgments" && values.length) {
      return { pack: Buffer.alloc(0), progress: [], sections };
    }
    if (packets[i++]?.kind !== "delimiter") protocolError("v2-section");
  }
  return protocolError("v2-packfile");
}

/** A final fetch (done) must deliver exactly one pack. Progress and fatal
 * packets never enter the object stream or get retained for logging. */
export async function* uploadPackChunks(chunks: AsyncIterable<Uint8Array>, protocol: 0 | 1 | 2) {
  const decoder = new PktLineDecoder();
  let section = -1, expectSection = true;
  let raw = false, banded = false, flushed = false, ended = false;
  for await (const chunk of chunks) {
    for (const packet of decoder.frames(chunk, protocol !== 2)) {
      if (flushed) {
        if (protocol !== 2 || ended || packet.kind !== "response-end") protocolError("fetch-trailing");
        ended = true;
        continue;
      }
      if (packet.kind === "raw-pack") {
        if (banded) protocolError("fetch-mixed");
        raw = true;
        yield packet.payload;
        continue;
      }
      if (protocol === 2 && fetchSections[section] !== "packfile") {
        if (expectSection && packet.kind === "data") {
          const next = fetchSections.indexOf(packet.payload.toString("utf8").replace(/\n$/, ""));
          if (next <= section) protocolError("v2-section");
          section = next;
          expectSection = false;
        } else if (!expectSection && packet.kind === "delimiter") expectSection = true;
        else if (packet.kind !== "data") protocolError("v2-section");
        continue;
      }
      if (packet.kind === "flush") {
        flushed = true;
        continue;
      }
      if (packet.kind !== "data") protocolError("fetch-framing");
      if (protocol !== 2 && !banded && /^(?:NAK|ACK [0-9a-f]+(?: (?:continue|common|ready))?)\n?$/.test(packet.payload.toString("latin1"))) continue;
      banded = true;
      switch (packet.payload[0]) {
        case 1: yield packet.payload.subarray(1); break;
        case 2: break;
        case 3: throw new GitCoreError("GIT_REMOTE_FETCH_REJECTED", "GIT_REMOTE_FETCH_REJECTED");
        default: protocolError("fetch-band");
      }
    }
  }
  decoder.finish();
  if (!raw && (!banded || !flushed)) protocolError("fetch-truncated");
}

export function buildUploadPackRequest(request: FetchRequest): Buffer {
  const format = request.objectFormat ?? (request.wants.some(id => id.length === 64) ? "sha256" : "sha1");
  if (!request.wants.length || request.wants.some(id => !oid(format).test(id))) protocolError("want");
  const capabilities = [...new Set(request.capabilities ?? [])].filter(Boolean);
  const lines: Buffer[] = [];
  request.wants.forEach((id, index) => lines.push(encodePktLine(Buffer.from(`want ${id}${index === 0 && capabilities.length ? " " + capabilities.join(" ") : ""}\n`))));
  if (request.depth !== undefined) {
    if (!Number.isSafeInteger(request.depth) || request.depth < 1) protocolError("depth");
    lines.push(encodePktLine(Buffer.from(`deepen ${request.depth}\n`)));
  }
  if (request.deepenSince !== undefined) {
    if (!Number.isSafeInteger(request.deepenSince) || request.deepenSince < 0) protocolError("deepen-since");
    lines.push(encodePktLine(Buffer.from(`deepen-since ${request.deepenSince}\n`)));
  }
  for (const value of request.deepenNot ?? []) if (value) lines.push(encodePktLine(Buffer.from(`deepen-not ${value}\n`)));
  lines.push(pktFlush());
  for (const id of request.haves ?? []) {
    if (!oid(format).test(id)) protocolError("have");
    lines.push(encodePktLine(Buffer.from(`have ${id}\n`)));
  }
  if (request.done !== false) lines.push(encodePktLine(Buffer.from("done\n")));
  return Buffer.concat(lines);
}

export function parseUploadPackRequest(input: Uint8Array, requestedFormat?: GitObjectFormatName): FetchRequest {
  const packets = decodePktLines(input);
  const wants: string[] = [], haves: string[] = [], capabilities: string[] = [], deepenNot: string[] = [];
  let depth: number | undefined, deepenSince: number | undefined, done = false, phase: "want" | "have" = "want";
  for (const packet of packets) {
    if (packet.kind === "flush") { phase = "have"; continue; }
    if (packet.kind !== "data") continue;
    const line = packet.payload.toString("utf8").replace(/\n$/, "");
    if (line.startsWith("want ")) {
      if (phase !== "want") protocolError("want-phase");
      const fields = line.slice(5).split(" ");
      const id = fields.shift()!;
      const format = requestedFormat ?? (id.length === 64 ? "sha256" : "sha1");
      if (!oid(format).test(id)) protocolError("want");
      requestedFormat ??= format;
      wants.push(id.toLowerCase()); capabilities.push(...fields);
    } else if (line.startsWith("have ")) {
      if (phase !== "have" || !requestedFormat || !oid(requestedFormat).test(line.slice(5))) protocolError("have");
      haves.push(line.slice(5).toLowerCase());
    } else if (line.startsWith("deepen ")) {
      depth = Number(line.slice(7));
      if (!Number.isSafeInteger(depth) || depth < 1) protocolError("depth");
    } else if (line.startsWith("deepen-since ")) {
      deepenSince = Number(line.slice(13));
      if (!Number.isSafeInteger(deepenSince) || deepenSince < 0) protocolError("deepen-since");
    } else if (line.startsWith("deepen-not ")) deepenNot.push(line.slice(11));
    else if (line === "done") done = true;
    else protocolError("command");
  }
  if (!wants.length) protocolError("empty-wants");
  return { wants, haves, capabilities: [...new Set(capabilities)], ...(depth === undefined ? {} : { depth }), ...(deepenSince === undefined ? {} : { deepenSince }), deepenNot, done };
}

export function buildReceivePackRequest(commands: readonly ReceiveCommand[], pack: Uint8Array, capabilities: readonly string[] = [], objectFormat: GitObjectFormatName = commands.some(command => command.newOid.length === 64) ? "sha256" : "sha1"): Buffer {
  if (!commands.length || commands.some(command => !oid(objectFormat).test(command.oldOid) || !oid(objectFormat).test(command.newOid) || !command.ref.startsWith("refs/"))) protocolError("commands");
  const lines: Buffer[] = [];
  commands.forEach((command, index) => {
    const capabilityText = index === 0 && capabilities.length ? `\0${capabilities.join(" ")}` : "";
    const optionText = command.options?.length ? `\0${command.options.join("\0")}` : "";
    lines.push(encodePktLine(Buffer.from(`${command.oldOid} ${command.newOid} ${command.ref}${capabilityText}${optionText}\n`)));
  });
  lines.push(pktFlush(), Buffer.from(pack));
  return Buffer.concat(lines);
}

export function parseReceivePackCommands(input: Uint8Array, requestedFormat?: GitObjectFormatName): { commands: ReceiveCommand[]; pack: Buffer; objectFormat?: GitObjectFormatName } {
  const bytes = Buffer.from(input);
  const packets: PktLine[] = [];
  let offset = 0;
  while (offset < bytes.length) {
    if (packets.length >= 100_000) protocolError("commands-limit");
    const decoded = decodePktLine(bytes, offset);
    const packet = decoded.packet;
    if (packet.kind !== "data" && packet.kind !== "flush") protocolError("commands-framing");
    offset = decoded.next;
    packets.push(packet);
    if (packet.kind === "flush") break;
  }
  if (packets.at(-1)?.kind !== "flush") protocolError("commands-framing");
  const commands: ReceiveCommand[] = [];
  for (const packet of packets) {
    if (packet.kind !== "data") continue;
    const text = packet.payload.toString("utf8").replace(/\n$/, "");
    const firstNul = text.indexOf("\0");
    const commandText = firstNul < 0 ? text : text.slice(0, firstNul);
    const fields = commandText.split(" ");
    const [oldOid, newOid, ref] = fields;
    const format = requestedFormat ?? (newOid?.length === 64 ? "sha256" : "sha1");
    if (fields.length !== 3 || !oid(format).test(oldOid) || !oid(format).test(newOid) || !isValidRefName(ref)) protocolError("commands");
    requestedFormat ??= format;
    const options = firstNul < 0
      ? []
      : text.slice(firstNul + 1).split("\0").flatMap((value: string) => value.split(" ")).filter(Boolean);
    commands.push({ oldOid, newOid, ref, options });
  }
  return { commands, pack: bytes.subarray(offset) };
}

export function parseUploadPackResponse(input: Uint8Array): { pack: Buffer; progress: Buffer[]; fatal?: Buffer } {
  return decodeSideBand(input);
}

export function parseReportStatus(input: Uint8Array): { unpack?: string; refs: Map<string, string>; options: Map<string, string> } {
  const refs = new Map<string, string>(), options = new Map<string, string>();
  const packets = decodePktLines(input);
  if (packets.pop()?.kind !== "flush") protocolError("status-framing");
  for (const packet of packets) {
    if (packet.kind !== "data") protocolError("status-framing");
    const line = packet.payload.toString("utf8").replace(/\n$/, "");
    if (/[\r\n\0]/.test(line)) protocolError("status-framing");
    if (!options.has("unpack")) {
      if (!line.startsWith("unpack ") || line.length <= 7) protocolError("status-unpack");
      options.set("unpack", line.slice(7));
      continue;
    }
    const [status, ref, ...rest] = line.split(" ");
    if (status === "ok" || status === "ng") {
      if (!isValidRefName(ref) || refs.has(ref) || (status === "ok" && rest.length)) protocolError("status-ref");
      refs.set(ref, status === "ok" ? "ok" : `ng ${rest.join(" ")}`);
    } else if (status === "option" && refs.size && ref && ref !== "unpack") options.set(ref, rest.join(" "));
    else protocolError("status-line");
  }
  if (!options.has("unpack")) protocolError("status-unpack");
  return { unpack: options.get("unpack"), refs, options };
}
