import { chromeFramePoint } from "./chrome-projection";

type Button = "left" | "middle" | "right";
type Point = NonNullable<ReturnType<typeof chromeFramePoint>>;
type HeldKey = {key:string; code:string; keyCode:number};

/** Route events only while the physical pointer is over the fitted image.
 * Do not capture a pointer or install a global keyboard listener. */
export function bindDesktopEvents(canvas:HTMLCanvasElement, keyboard:HTMLTextAreaElement, send:(value:unknown)=>void) {
  const page = canvas.ownerDocument;
  const win = page.defaultView!;
  const scope = new AbortController();
  const options = {signal:scope.signal};
  const keys = new Map<string,HeldKey>();
  const buttons = new Set<Button>();
  const mask = () => (buttons.has("left") ? 1 : 0) | (buttons.has("right") ? 2 : 0) | (buttons.has("middle") ? 4 : 0);
  let inside = false;
  let last:Point | undefined;
  let delivered:Point | undefined;
  let move:number|undefined;
  const cancelMove = () => {
    if (move !== undefined) win.cancelAnimationFrame(move);
    move = undefined;
  };
  const sendMove = () => {
    move = undefined;
    if (!inside || !last) return;
    delivered = last;
    send({type:"mouse",action:"move",...last,buttons:mask()});
  };
  const flushMove = () => {
    if (move === undefined) return;
    cancelMove();
    sendMove();
  };
  // A short drag can finish before its animation frame. Preserve the final
  // in-bounds sample with the old button mask, before locate() replaces it.
  const finishMotion = () => {
    if (buttons.size && last && (last.x !== delivered?.x || last.y !== delivered?.y)) flushMove();
    else cancelMove();
  };
  const release = () => {
    finishMotion();
    inside = false;
    for (const button of buttons) {
      buttons.delete(button);
      send({type:"mouse",action:"up",...last,button,buttons:mask(),clickCount:1});
    }
    for (const key of keys.values()) send({type:"key",action:"up",...key,modifiers:0});
    keys.clear();
    last = undefined;
    delivered = undefined;
    keyboard.value = "";
    if (page.activeElement === keyboard) keyboard.blur();
  };
  const locate = (event:MouseEvent) => {
    const rect = canvas.getBoundingClientRect();
    if (page.hidden || event.clientX < rect.left || event.clientX >= rect.left+rect.width ||
        event.clientY < rect.top || event.clientY >= rect.top+rect.height) {
      release();
      return;
    }
    const point = chromeFramePoint(canvas,event.clientX,event.clientY);
    if (!point) return;
    last = point;
    if (!inside) {
      inside = true;
      keyboard.focus({preventScroll:true});
    }
    return point;
  };
  const motion = (event:PointerEvent) => {
    // Chord changes arrive as pointermove. A pointer entering the image
    // with a button already held outside must never start a remote drag.
    if (event.type === "pointermove" && event.button >= 0 && event.button <= 2) {
      const bit=event.button===0 ? 1 : event.button===2 ? 2 : 4;
      if (buttons.size && ((event.buttons ^ mask()) & bit)) return edge(event);
    }
    if (!event.isPrimary || !locate(event) || move !== undefined) return;
    move = win.requestAnimationFrame(sendMove);
  };
  const edge = (event:PointerEvent) => {
    if (!event.isPrimary || event.button < 0 || event.button > 2) return;
    const button:Button = event.button === 2 ? "right" : event.button === 1 ? "middle" : "left";
    const bit = button === "left" ? 1 : button === "right" ? 2 : 4;
    const down = event.type === "pointerdown" || (event.type === "pointermove" && !!(event.buttons & bit));
    if (buttons.has(button) === down) return;
    finishMotion();
    const point = locate(event);
    if (!point) return;
    event.preventDefault();
    delivered = point;
    if (down) {
      buttons.add(button);
      keyboard.focus({preventScroll:true});
    } else buttons.delete(button);
    send({type:"mouse",action:down ? "down" : "up",...point,button,buttons:mask(),clickCount:event.detail||1});
  };
  canvas.addEventListener("pointerenter",motion,options);
  canvas.addEventListener("pointermove",motion,options);
  canvas.addEventListener("pointerdown",edge,options);
  canvas.addEventListener("pointerup",edge,options);
  canvas.addEventListener("pointerleave",release,options);
  canvas.addEventListener("pointercancel",release,options);
  canvas.addEventListener("lostpointercapture",release,options);
  canvas.addEventListener("wheel",event=>{
    const point = locate(event);
    if (!point) return;
    event.preventDefault();
    const factor = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? canvas.clientHeight : 1;
    if (event.deltaX) send({type:"mouse",action:"wheel",...point,deltaX:event.deltaX*factor,deltaY:0});
    if (event.deltaY) send({type:"mouse",action:"wheel",...point,deltaX:0,deltaY:event.deltaY*factor});
  },{...options,passive:false});
  // Printable input goes through the textarea once, including composed text.
  const keyEvent = (event:KeyboardEvent) => {
    if (!inside || event.isComposing || event.keyCode === 229 || event.key === "Process") return;
    const down = event.type === "keydown";
    const id = event.code || String(event.keyCode);
    const held = keys.get(id);
    if (!down && !held) return;
    if (down && event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) return;
    if (down && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "v") return;
    if (!event.keyCode || event.keyCode >= 255) return;
    event.preventDefault();
    if (down) flushMove();
    const key = held ?? {key:event.key,code:event.code,keyCode:event.keyCode};
    if (down) keys.set(id,key); else keys.delete(id);
    send({type:"key",action:down ? "down" : "up",...key,
      modifiers:(event.altKey?1:0)|(event.ctrlKey?2:0)|(event.metaKey?4:0)|(event.shiftKey?8:0)});
  };
  keyboard.addEventListener("keydown",keyEvent,options);
  keyboard.addEventListener("keyup",keyEvent,options);
  keyboard.addEventListener("input",event=>{
    if ((event as InputEvent).isComposing) return;
    const text = keyboard.value;
    keyboard.value = "";
    if (inside && text) {
      flushMove();
      send({type:"text",text});
    }
  },options);
  keyboard.addEventListener("paste",event=>{
    const text = event.clipboardData?.getData("text/plain");
    if (inside && text) {
      event.preventDefault();
      flushMove();
      send({type:"clipboard",action:"paste",text});
    }
  },options);
  keyboard.addEventListener("blur",release,options);
  win.addEventListener("blur",release,options);
  win.addEventListener("pagehide",release,{...options,capture:true});
  page.addEventListener("visibilitychange",release,{...options,capture:true});
  return () => { scope.abort(); release(); };
}
