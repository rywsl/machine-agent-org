export const MAX_PACKET_LENGTH = 65_520;
export const MAX_PAYLOAD_LENGTH = MAX_PACKET_LENGTH - 4;

export type PktLineKind = "data" | "flush" | "delimiter" | "response-end" | "empty";
export type PktLine = { kind: PktLineKind; payload: Buffer };

const packetError = (message: string): never => { throw new Error(`git-protocol-pkt-line-${message}`); };

export function encodePktLine(payload: Uint8Array): Buffer {
  if (payload.byteLength > MAX_PAYLOAD_LENGTH) packetError("too-large");
  const length = (payload.byteLength + 4).toString(16).padStart(4, "0");
  const output = Buffer.alloc(payload.byteLength + 4);
  Buffer.from(length, "ascii").copy(output, 0);
  Buffer.from(payload).copy(output, 4);
  return output;
}

export const pktFlush = () => Buffer.from("0000", "ascii");
export const pktDelimiter = () => Buffer.from("0001", "ascii");
export const pktResponseEnd = () => Buffer.from("0002", "ascii");
export const pktEmpty = () => Buffer.from("0004", "ascii");

export function decodePktLine(input: Uint8Array, offset = 0): { packet: PktLine; next: number } {
  if (!Number.isInteger(offset) || offset < 0 || offset > input.byteLength) packetError("offset");
  if (input.byteLength - offset < 4) packetError("truncated-header");
  // A pack contains thousands of frames. Copying the whole input for every
  // frame makes both time and retained memory quadratic in the pack size.
  const bytes = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  const header = bytes.toString("latin1", offset, offset + 4);
  if (!/^[0-9a-f]{4}$/i.test(header)) packetError("length");
  const length = Number.parseInt(header, 16);
  if (length === 0) return { packet: { kind: "flush", payload: Buffer.alloc(0) }, next: offset + 4 };
  if (length === 1) return { packet: { kind: "delimiter", payload: Buffer.alloc(0) }, next: offset + 4 };
  if (length === 2) return { packet: { kind: "response-end", payload: Buffer.alloc(0) }, next: offset + 4 };
  if (length === 4) return { packet: { kind: "empty", payload: Buffer.alloc(0) }, next: offset + 4 };
  if (length < 4 || length > MAX_PACKET_LENGTH) packetError("length");
  const end = offset + length;
  if (end > input.byteLength) packetError("truncated-payload");
  return { packet: { kind: "data", payload: bytes.subarray(offset + 4, end) }, next: end };
}

export function decodePktLines(input: Uint8Array, options: { maxPackets?: number; allowTrailing?: boolean } = {}): PktLine[] {
  const maxPackets = options.maxPackets ?? 100_000;
  const packets: PktLine[] = [];
  let offset = 0;
  while (offset < input.byteLength) {
    if (packets.length >= maxPackets) packetError("too-many-packets");
    const decoded = decodePktLine(input, offset);
    packets.push(decoded.packet);
    offset = decoded.next;
  }
  if (!options.allowTrailing && offset !== input.byteLength) packetError("trailing-data");
  return packets;
}

export function encodePktLines(packets: readonly (Uint8Array | PktLineKind)[]): Buffer {
  const chunks: Buffer[] = [];
  for (const packet of packets) {
    if (typeof packet !== "string") chunks.push(encodePktLine(packet));
    else if (packet === "flush") chunks.push(pktFlush());
    else if (packet === "delimiter") chunks.push(pktDelimiter());
    else if (packet === "response-end") chunks.push(pktResponseEnd());
    else if (packet === "empty") chunks.push(pktEmpty());
    else packetError("kind");
  }
  return Buffer.concat(chunks);
}

export class PktLineDecoder {
  private pending = Buffer.alloc(0);
  private packetsSeen = 0;
  constructor(private readonly maxPackets = 100_000) {}

  push(chunk: Uint8Array): PktLine[] {
    if (!chunk.byteLength) return [];
    this.pending = Buffer.concat([this.pending, Buffer.from(chunk)]);
    const output: PktLine[] = [];
    while (this.pending.byteLength >= 4) {
      const length = Number.parseInt(this.pending.toString("ascii", 0, 4), 16);
      if (!Number.isFinite(length)) packetError("length");
      const total = length <= 4 ? 4 : length;
      if (length > MAX_PACKET_LENGTH || length < 0) packetError("length");
      if (this.pending.byteLength < total) break;
      const decoded = decodePktLine(this.pending, 0);
      output.push(decoded.packet);
      this.pending = this.pending.subarray(decoded.next);
      if (++this.packetsSeen > this.maxPackets) packetError("too-many-packets");
    }
    return output;
  }

  finish(): void {
    if (this.pending.byteLength) packetError("truncated");
  }
}
