import { tr } from "../translations";
import { documentLocale } from "../locale";

export const desktopZoomOptions = ["fit", 100, 125, 150] as const;
export type DesktopZoom = typeof desktopZoomOptions[number];

// The received bitmap can have a different aspect ratio from the requested view.
// Size the canvas element itself so its hit area matches the visible page.
export function fitChromeFrame(canvas: HTMLCanvasElement, width: number, height: number, zoom: DesktopZoom = "fit") {
  const scale = zoom === "fit" ? Math.min(width / canvas.width, height / canvas.height) : zoom / 100;
  canvas.style.width = `${canvas.width * scale}px`;
  canvas.style.height = `${canvas.height * scale}px`;
}

export function chromeFramePoint(canvas: HTMLCanvasElement, x: number, y: number): {normalized:true;x:number;y:number} | undefined {
  const box = canvas.getBoundingClientRect();
  if (!box.width || !box.height) return;
  // A captured drag can end in the margin. Release it at the nearest page edge.
  return {
    normalized: true,
    x: Math.max(0, Math.min(box.width - 1, x - box.left)) / box.width,
    y: Math.max(0, Math.min(box.height - 1, y - box.top)) / box.height,
  };
}

export function displayChromeFrame(canvas: HTMLCanvasElement, width: number, height: number,
  ready: () => void, onError:(error:string)=>void, desktopZoom?:()=>DesktopZoom) {
  const context=canvas.getContext("2d",{alpha:false})!;
  // Keep the previous frame fitted while waiting for a new subscription.
  fitChromeFrame(canvas, width, height, desktopZoom?.());
  let direct=!!desktopZoom && typeof VideoFrame!=="undefined";
  const draw=(source:ImageBitmap|VideoFrame,w:number,h:number)=>{
    if (canvas.width!==w || canvas.height!==h) {
      if (canvas.width!==w) canvas.width=w;
      if (canvas.height!==h) canvas.height=h;
      fitChromeFrame(canvas,canvas.parentElement?.clientWidth || width,canvas.parentElement?.clientHeight || height,desktopZoom?.());
    }
    context.drawImage(source,0,0);
  };
  // The desktop receiver has already validated and reconstructed a top-down
  // 32-bit BMP. Keep its backing store for the next XOR instead of transferring it.
  const drawDesktop=(bytes:Uint8Array<ArrayBuffer>)=>{
    if (!direct || bytes.length<58 || bytes[0]!==66 || bytes[1]!==77) return false;
    const header=new DataView(bytes.buffer,bytes.byteOffset,54);
    const w=header.getInt32(18,true),h=-header.getInt32(22,true);
    if (w<=0 || h<=0 || bytes.length!==54+w*h*4) return false;
    let video:VideoFrame|undefined;
    try {
      video=new VideoFrame(bytes.subarray(54),{format:"BGRX",codedWidth:w,codedHeight:h,timestamp:0});
      draw(video,w,h);
      return true;
    } catch {
      // Some WebCodecs implementations expose VideoFrame without BGRX support.
      direct=false;
      return false;
    } finally { video?.close(); }
  };
  let latest: {bytes:Uint8Array<ArrayBuffer>; painted:()=>void} | undefined;
  let busy=false, closed=false;
  const paint=async () => {
    busy=true;
    try {
      while (!closed && latest) {
        const frame=latest;
        latest=undefined;
        if (!drawDesktop(frame.bytes)) {
          const bitmap=await createImageBitmap(new Blob([frame.bytes]));
          try {
            if (closed) return;
            draw(bitmap,bitmap.width,bitmap.height);
          } finally { bitmap.close(); }
        }
        ready();
        frame.painted();
      }
    } finally { busy=false; }
  };
  return {
    receive(bytes:Uint8Array<ArrayBuffer>, ack:()=>void, painted:()=>void) {
      latest={bytes,painted};
      // Acknowledging on enqueue keeps the transport independent from image
      // decode and paint latency. The receiver deliberately retains only the
      // newest frame, so a fast CrossDesk stream cannot build an unbounded
      // queue while the browser is painting a previous frame.
      ack();
      if (!busy) void paint().catch(() => { onError(tr(documentLocale(), "画面解码失败")); });
    },
    close() { closed=true; latest=undefined; }
  };
}
