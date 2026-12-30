// A desktop projection starts with a complete, top-down 32-bit BMP. The
// negotiated delta keeps the BMP header and XORs only matching pixel layouts
// before WebSocket deflate, so unchanged desktop regions compress to zeros.
export const desktopFrameEncoding = "bmp-xor-v1";

function sameLayout(a:Uint8Array,b:Uint8Array) {
  if (a.byteLength !== b.byteLength || a.byteLength < 58) return false;
  for (let i=2;i<54;i++) if (a[i]!==b[i]) return false;
  return true;
}

function xorPixels(target:Uint8Array, reference:Uint8Array) {
  // Both packet headers are 4-byte aligned. The BMP pixels start at 54,
  // leaving two leading bytes before the first aligned word.
  target[54]^=reference[54];
  target[55]^=reference[55];
  const count = (target.byteLength-56) >>> 2;
  const dst=new Uint32Array(target.buffer,target.byteOffset+56,count);
  const src=new Uint32Array(reference.buffer,reference.byteOffset+56,count);
  for (let i=0;i<count;i++) dst[i]^=src[i];
  for (let i=56+count*4;i<target.length;i++) target[i]^=reference[i];
}

/** Reuse the acknowledged packet as scratch. The new full frame becomes the
 * next baseline and is never changed while a client could still be reading it. */
export function encodeDesktopPacket(current:Uint8Array, previous?:Uint8Array) {
  if (!previous || previous===current || !sameLayout(current.subarray(4),previous.subarray(4))) return current;
  for (let i=0;i<4;i++) if (current[i]!==previous[i]) return current;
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
