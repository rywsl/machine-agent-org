import { tr } from "../translations";
import { documentLocale } from "../locale";
// The received bitmap can have a different aspect ratio from the requested view.
// Size the canvas element itself so its hit area matches the visible page.
export function fitChromeFrame(canvas: HTMLCanvasElement, width: number, height: number) {
  const scale = Math.min(width / canvas.width, height / canvas.height);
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
  ready: () => void, onError:(error:string)=>void) {
  const context=canvas.getContext("2d",{alpha:false})!;
  // Keep the previous frame fitted while waiting for a new subscription.
  fitChromeFrame(canvas, width, height);
  let latest: {bytes:Uint8Array<ArrayBuffer>; painted:()=>void} | undefined;
  let busy=false, closed=false;
  const paint=async () => {
    busy=true;
    try {
      while (!closed && latest) {
        const frame=latest;
        latest=undefined;
        const bitmap=await createImageBitmap(new Blob([frame.bytes]));
        try {
          if (closed) return;
          if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
            if (canvas.width !== bitmap.width) canvas.width=bitmap.width;
            if (canvas.height !== bitmap.height) canvas.height=bitmap.height;
            fitChromeFrame(canvas, canvas.parentElement?.clientWidth || width, canvas.parentElement?.clientHeight || height);
          }
          context.drawImage(bitmap,0,0);
          ready();
          frame.painted();
        } finally { bitmap.close(); }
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
