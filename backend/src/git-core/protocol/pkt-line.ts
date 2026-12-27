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
  private pending: Buffer = Buffer.alloc(4);
  private used = 0;
  private packetsSeen = 0;
  private raw = false;
  constructor(private readonly maxPackets = 100_000) {}

  push(chunk: Uint8Array): PktLine[] {
    const packets: PktLine[] = [];
    for (const packet of this.frames(chunk)) {
      if (packet.kind === "raw-pack") return packetError("length");
      packets.push(packet);
    }
    return packets;
  }

  /** Keep at most one partial frame. Legacy upload-pack may switch from
   * pkt-line ACKs to raw PACK bytes at an exact packet boundary. */
  *frames(chunk: Uint8Array, allowRawPack = false): Generator<PktLine | { kind: "raw-pack"; payload: Buffer }> {
    const bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    let offset = 0;
    while (offset < bytes.length) {
      if (this.raw) {
        const end = Math.min(bytes.length, offset + MAX_PACKET_LENGTH);
        yield { kind: "raw-pack", payload: bytes.subarray(offset, end) };
        offset = end;
        continue;
      }
      const take = Math.min(bytes.length - offset, this.pending.length - this.used);
      bytes.copy(this.pending, this.used, offset, offset + take);
      this.used += take;
      offset += take;
      if (this.used < this.pending.length) continue;
      if (this.used === 4) {
        const header = this.pending.toString("latin1");
        if (allowRawPack && header === "PACK") {
          this.raw = true;
          this.used = 0;
          yield { kind: "raw-pack", payload: this.pending };
          continue;
        }
        if (!/^[0-9a-f]{4}$/i.test(header)) packetError("length");
        const length = Number.parseInt(header, 16);
        if (length > MAX_PACKET_LENGTH || length === 3) packetError("length");
        if (length > 4) {
          const frame = Buffer.allocUnsafe(length);
          this.pending.copy(frame);
          this.pending = frame;
          continue;
        }
      }
      if (++this.packetsSeen > this.maxPackets) packetError("too-many-packets");
      const { packet } = decodePktLine(this.pending);
      this.pending = Buffer.alloc(4);
      this.used = 0;
      yield packet;
    }
  }

  finish(): void {
    if (this.used) packetError("truncated");
  }
}
