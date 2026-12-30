// A desktop projection starts with a complete, top-down 32-bit BMP. The
// negotiated delta keeps the BMP header and XORs only matching pixel layouts
// before WebSocket deflate, so unchanged desktop regions compress to zeros.
export const desktopFrameEncoding = "bmp-xor-v1";

// The native path admits either orientation of a 4K display. The square
// bound also keeps the existing 16,777,216 pixel capture limit intact.
export const desktopNativeEdge = 4096;
const maxBitmapBytes = 54 + desktopNativeEdge * desktopNativeEdge * 4;
const chunkMagic = 0x4d444631; // MDF1
const zeroMagic = 0x4d445a31; // MDZ1: one unchanged range of a delta
const chunkHeader = 20;
const chunkPayload = 1024 * 1024 - chunkHeader;

type Reference = { packet:Uint8Array; compare:(a:Uint8Array,b:Uint8Array)=>number };

// Each WebSocket message starts with the existing big-endian view generation.
// Native frames then carry magic, frame number, total BMP bytes and byte
// offset. The 4-byte generation is not included in the assembled bitmap.
export function* desktopFrameChunks(packet:Uint8Array, frame:number, reference?:Reference) {
  const total = packet.length - 4;
  if (total < 58 || total > maxBitmapBytes || !Number.isSafeInteger(frame) || frame < 1 || frame > 0xffffffff)
    throw new Error("invalid desktop frame");
  const base = reference && canDelta(packet,reference.packet) ? reference : undefined;
  for (let offset=0;offset<total;offset+=chunkPayload) {
    const count = Math.min(total-offset,chunkPayload);
    const data = packet.subarray(4+offset,4+offset+count);
    // Compare original bytes before allocating or XORing an unchanged range.
    // The sender supplies its native byte comparator; the browser only decodes.
    const prior = base?.packet.subarray(4+offset,4+offset+count);
    const zero = offset>0 && base && prior && base.compare(data,prior)===0;
    const part = new Uint8Array(chunkHeader + (zero ? 0 : count));
    const header = new DataView(part.buffer);
    part.set(packet.subarray(0,4));
    header.setUint32(4,zero ? zeroMagic : chunkMagic);
    header.setUint32(8,frame);
    header.setUint32(12,total);
    header.setUint32(16,offset);
    if (!zero) {
      part.set(data,chunkHeader);
      if (prior) {
        const output=part.subarray(chunkHeader);
        xorPixels(output,prior,offset===0);
        if (!offset) { output[0]=88; output[1]=68; }
      }
    }
    yield part;
  }
}

// Validate the first chunk before allocating from any wire-provided length.
// A delta has the same complete top-down DIB header as its keyframe.
function validBitmap(bytes:Uint8Array,total:number) {
  if (bytes.length < 54 || total < 58 || total > maxBitmapBytes ||
      !((bytes[0]===66 && bytes[1]===77) || (bytes[0]===88 && bytes[1]===68))) return false;
  const info = new DataView(bytes.buffer,bytes.byteOffset,54);
  const width = info.getInt32(18,true), height = -info.getInt32(22,true);
  return width > 0 && height > 0 && width <= desktopNativeEdge && height <= desktopNativeEdge &&
    total === 54 + width*height*4 && info.getUint32(2,true)===total &&
    info.getUint32(10,true)===54 && info.getUint32(14,true)===40 &&
    info.getUint16(26,true)===1 && info.getUint16(28,true)===32 &&
    info.getUint32(30,true)===0 && info.getUint32(34,true)===total-54;
}

/** One ordered reassembly buffer per visible subscription. Never expose a
 * partial BMP to the delta decoder, painter, or control acknowledgement. */
export class DesktopFrameReceiver {
  private next = 1;
  private pending?: {bytes:Uint8Array<ArrayBuffer>; offset:number};
  constructor(private readonly generation:number) {}

  receive(packet:Uint8Array<ArrayBuffer>):{bytes:Uint8Array<ArrayBuffer>; desktopFrame?:number}|undefined {
    const header = new DataView(packet.buffer,packet.byteOffset,packet.byteLength);
    if (packet.length < 8 || header.getUint32(0)!==this.generation) throw new Error("stale desktop frame");
    const magic = header.getUint32(4);
    if (magic!==chunkMagic && magic!==zeroMagic) {
      // Older MAO servers ignore desktopNative and send a single BMP or XD.
      const bytes = packet.subarray(4);
      if (this.pending || this.next!==1 || !validBitmap(bytes,bytes.length)) throw new Error("invalid desktop bitmap");
      return {bytes};
    }
    if (packet.length < chunkHeader) throw new Error("missing desktop header");
    const frame = header.getUint32(8), total = header.getUint32(12), offset = header.getUint32(16);
    const data = packet.subarray(chunkHeader);
    const count = Math.min(total-offset,chunkPayload);
    if (frame!==this.next || offset!==(this.pending?.offset ?? 0) || offset>=total ||
        data.length!==(magic===zeroMagic ? 0 : count)) throw new Error("unexpected desktop chunk");
    // A zero marker cannot begin a frame, replace a keyframe range or specify
    // a skip length. It consumes precisely the next range in the zeroed buffer.
    if (magic===zeroMagic && (!this.pending || this.pending.bytes[0]!==88 || this.pending.bytes[1]!==68))
      throw new Error("unexpected desktop zero chunk");
    if (!this.pending) {
      if (!validBitmap(data,total)) throw new Error("invalid desktop header");
      this.pending = {bytes:new Uint8Array(total),offset:0};
    }
    const pending = this.pending;
    if (pending.bytes.length!==total) throw new Error("inconsistent desktop frame size");
    if (magic!==zeroMagic) pending.bytes.set(data,offset);
    pending.offset+=count;
    if (pending.offset!==total) return;
    this.pending=undefined;
    this.next++;
    return {bytes:pending.bytes,desktopFrame:frame};
  }
}

function sameLayout(a:Uint8Array,b:Uint8Array) {
  if (a.byteLength !== b.byteLength || a.byteLength < 58) return false;
  for (let i=2;i<54;i++) if (a[i]!==b[i]) return false;
  return true;
}

function canDelta(current:Uint8Array,previous:Uint8Array) {
  if (previous===current || !sameLayout(current.subarray(4),previous.subarray(4))) return false;
  for (let i=0;i<4;i++) if (current[i]!==previous[i]) return false;
  return true;
}

function xorPixels(target:Uint8Array, reference:Uint8Array, first=true) {
  // Continuations start on word boundaries. The first two BMP pixel bytes
  // precede the first aligned word and must be processed separately.
  if (first) {
    target[54]^=reference[54];
    target[55]^=reference[55];
  }
  const start=first ? 56 : 0;
  const count = (target.byteLength-start) >>> 2;
  const dst=new Uint32Array(target.buffer,target.byteOffset+start,count);
  const src=new Uint32Array(reference.buffer,reference.byteOffset+start,count);
  for (let i=0;i<count;i++) dst[i]^=src[i];
  for (let i=start+count*4;i<target.length;i++) target[i]^=reference[i];
}

/** Reuse the acknowledged packet as scratch. The new full frame becomes the
 * next baseline and is never changed while a client could still be reading it. */
export function encodeDesktopPacket(current:Uint8Array, previous?:Uint8Array) {
  if (!previous || !canDelta(current,previous)) return current;
  const output = previous.subarray(4);
  xorPixels(output,current.subarray(4));
  output[0]=88; output[1]=68; // XD
  return previous;
}

/** Apply before ACK and before dropping obsolete frames from the paint queue. */
export function decodeDesktopBitmap(bytes:Uint8Array, previous?:Uint8Array) {
  if (bytes[0]===66 && bytes[1]===77) return true;
  if (bytes[0]!==88 || bytes[1]!==68 || !previous || !sameLayout(bytes,previous)) return false;
  xorPixels(bytes,previous);
  bytes[0]=66; bytes[1]=77;
  return true;
}
