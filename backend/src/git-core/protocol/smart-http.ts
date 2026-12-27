import { decodePktLine, decodePktLines, encodePktLine, encodePktLines, pktFlush, type PktLine } from "./pkt-line";
import { decodeSideBand } from "./side-band";
import type { GitAdvertisement, GitObjectFormatName } from "./advertisement";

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
    const decoded = decodePktLine(bytes, offset);
    const packet = decoded.packet;
    offset = decoded.next;
    packets.push(packet);
    if (packet.kind === "flush") break;
  }
  const commands: ReceiveCommand[] = [];
  for (const packet of packets) {
    if (packet.kind !== "data") continue;
    const text = packet.payload.toString("utf8").replace(/\n$/, "");
    const firstNul = text.indexOf("\0");
    const commandText = firstNul < 0 ? text : text.slice(0, firstNul);
    const fields = commandText.split(" ");
    const [oldOid, newOid, ref] = fields;
    const format = requestedFormat ?? (newOid?.length === 64 ? "sha256" : "sha1");
    if (fields.length !== 3 || !oid(format).test(oldOid) || !oid(format).test(newOid) || !ref?.startsWith("refs/")) protocolError("commands");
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
  for (const packet of decodePktLines(input)) {
    if (packet.kind !== "data") continue;
    const line = packet.payload.toString("utf8").replace(/\n$/, "");
    if (line.startsWith("unpack ")) { options.set("unpack", line.slice(7)); continue; }
    const [status, ref, ...rest] = line.split(" ");
    if (status === "ok" || status === "ng") { if (!ref?.startsWith("refs/")) protocolError("status-ref"); refs.set(ref, status === "ok" ? "ok" : `ng ${rest.join(" ")}`); }
    else if (line.startsWith("option ")) { const [key, ...value] = line.slice(7).split(" "); options.set(key, value.join(" ")); }
  }
  return { unpack: options.get("unpack"), refs, options };
}
