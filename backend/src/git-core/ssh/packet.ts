import { randomBytesForTransport } from "../../legacy/foundation";
import { sshErrorCodes, SshTransportError } from "./errors";

export type SshPacket = { payload: Buffer; padding: Buffer };

const MAX_PACKET = 1024 * 1024;

export function encodeSshPacket(payload: Uint8Array, blockSize = 8, padding?: Uint8Array): Buffer {
  if (blockSize < 8 || blockSize % 8 !== 0 || payload.length > MAX_PACKET) {
    throw new SshTransportError(sshErrorCodes.protocol, "invalid SSH packet size");
  }
  const minimum = 1 + payload.length + 4;
  let paddingLength = blockSize - (minimum % blockSize);
  if (paddingLength < 4) paddingLength += blockSize;
  const pad = padding ? Buffer.from(padding) : Buffer.from(randomBytesForTransport(paddingLength));
  if (pad.length !== paddingLength) throw new SshTransportError(sshErrorCodes.protocol, "invalid SSH padding");
  const packetLength = 1 + payload.length + pad.length;
  const result = Buffer.alloc(4 + packetLength);
  result.writeUInt32BE(packetLength, 0);
  result[4] = pad.length;
  Buffer.from(payload).copy(result, 5);
  pad.copy(result, 5 + payload.length);
  return result;
}


export function decodeSshPacket(input: Uint8Array, maxPacket = MAX_PACKET): { packet: SshPacket; rest: Buffer<ArrayBuffer> } | undefined {
  const bytes = Buffer.from(input);
  if (bytes.length < 4) return undefined;
  const packetLength = bytes.readUInt32BE(0);
  if (packetLength < 5 || packetLength > maxPacket) throw new SshTransportError(sshErrorCodes.protocol, "invalid SSH packet length");
  if (bytes.length < 4 + packetLength) return undefined;
  const paddingLength = bytes[4]!;
  if (paddingLength < 4 || paddingLength >= packetLength) throw new SshTransportError(sshErrorCodes.protocol, "invalid SSH padding length");
  const payloadLength = packetLength - 1 - paddingLength;
  return {
    packet: { payload: bytes.subarray(5, 5 + payloadLength), padding: bytes.subarray(5 + payloadLength, 4 + packetLength) },
    rest: bytes.subarray(4 + packetLength),
  };
}

export class SshPacketDecoder {
  private pending = Buffer.alloc(0);
  constructor(private readonly maxPacket = MAX_PACKET) {}
  push(chunk: Uint8Array): SshPacket[] {
    this.pending = Buffer.concat([this.pending, Buffer.from(chunk)]);
    const packets: SshPacket[] = [];
    for (;;) {
      const decoded = decodeSshPacket(this.pending, this.maxPacket);
      if (!decoded) return packets;
      packets.push(decoded.packet);
      this.pending = decoded.rest;
    }
  }
  finish() {
    if (this.pending.length) throw new SshTransportError(sshErrorCodes.protocol, "truncated SSH packet");
  }
}
