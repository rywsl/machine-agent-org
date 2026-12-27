import { decodePktLines, encodePktLine, type PktLine } from "./pkt-line";

export type SideBand = 1 | 2 | 3;
export type SideBandFrame = { band: SideBand; payload: Buffer };

const sideBandError = (message: string): never => { throw new Error(`git-protocol-side-band-${message}`); };

export function encodeSideBand(band: SideBand, payload: Uint8Array): Buffer {
  if (band !== 1 && band !== 2 && band !== 3) sideBandError("band");
  return encodePktLine(Buffer.concat([Buffer.from([band]), Buffer.from(payload)]));
}

export function decodeSideBandPackets(packets: readonly PktLine[]): { pack: Buffer; progress: Buffer[]; fatal?: Buffer } {
  const pack: Buffer[] = [];
  const progress: Buffer[] = [];
  let fatal: Buffer | undefined;
  for (const packet of packets) {
    if (packet.kind !== "data") continue;
    if (!packet.payload.byteLength) sideBandError("empty");
    const band = packet.payload[0];
    const payload = packet.payload.subarray(1);
    if (band === 1) pack.push(payload);
    else if (band === 2) progress.push(payload);
    else if (band === 3) fatal = Buffer.concat([fatal ?? Buffer.alloc(0), payload]);
    else sideBandError("band");
  }
  return { pack: Buffer.concat(pack), progress, ...(fatal ? { fatal } : {}) };
}

export function decodeSideBand(input: Uint8Array): { pack: Buffer; progress: Buffer[]; fatal?: Buffer } {
  return decodeSideBandPackets(decodePktLines(input));
}
