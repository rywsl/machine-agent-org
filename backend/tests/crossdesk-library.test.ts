import { expect, test } from "bun:test";
import { startCrossDeskLibrary } from "../src/crossdesk-library";
import workerSource from "../src/crossdesk-library-worker.mjs" with { type: "text" };

test("desktop DLL shutdown retires queued commands and is idempotent even before bind", async () => {
  const pipe = startCrossDeskLibrary("unused");
  const queued = pipe.send("bind", {});
  const closed = pipe.close();
  await expect(queued).rejects.toMatchObject({code:"CROSSDESK_UNAVAILABLE"});
  await Promise.all([closed,pipe.close(),pipe.exited]);
  await expect(pipe.send("list_displays", {})).rejects.toMatchObject({code:"CROSSDESK_UNAVAILABLE"});
});

test("desktop DLL shutdown after a failed dispatch still releases its worker", async () => {
  const pipe = startCrossDeskLibrary("unused");
  await expect(pipe.send("list_displays", {})).rejects.toMatchObject({code:"CROSSDESK_UNAVAILABLE"});
  await expect(pipe.send("bind", {uncloneable: () => {}})).rejects.toMatchObject({code:"CROSSDESK_UNAVAILABLE"});
  await pipe.exited;
  await pipe.close();
});

// Exercise the same worker module with in-memory C ABI stubs. No display is
// selected, and no native library or external program is needed.
function fixture(binary: boolean, closeThrows = false) {
  const fake = `
    let created = 0, destroyed = 0, pending = 0, libraries = 0, gate;
    self.addEventListener("message", event => { gate = event.data?.message?.gate; });
    serveCrossDeskLibrary({
      ptr: pixels => pixels,
      CString: response => JSON.stringify(response),
      dlopen(path, abi) {
        const fast = !!abi.mao_computer_use_runtime_capture_bgrx32;
        if (fast && !${binary}) throw new Error("old ABI cannot load a binary symbol");
        libraries++;
        return {
          close() {
            if (${closeThrows}) throw new Error("simulated native close failure");
            if (--libraries === 0 && (pending || created !== 1 || destroyed !== 1)) throw new Error("leak");
          },
          symbols: {
            mao_computer_use_runtime_create() { return ++created; },
            mao_computer_use_runtime_destroy() { destroyed++; },
            mao_computer_use_runtime_free_response() { pending--; },
            mao_computer_use_runtime_request(handle, encoded) {
              if (gate) {
                self.postMessage("waiting");
                if (Atomics.wait(gate,0,0,2000) === "timed-out") throw new Error("blocked the event loop");
              }
              pending++;
              const {op} = JSON.parse(encoded);
              return op === "bind" ? {ok:true, captureBgrx32:${binary}} : {ok:true,pixels:"AQIDBA=="};
            },
            mao_computer_use_runtime_capture_bgrx32(handle, encoded, pixels, capacity) {
              const {width, height} = JSON.parse(encoded);
              if (capacity !== width * height * 4 || pixels.byteLength !== capacity) throw new Error("capacity");
              pending++;
              if (width === 3) return {ok:false,error:"display_unavailable"};
              pixels.set([1,2,3,4]);
              return {ok:true,format:"bgrx32",width:width === 4 ? 5 : 1,height:1,frame:7,epoch:1};
            }
          }
        };
      }
    });
  `;
  const url = URL.createObjectURL(new Blob([workerSource,fake], {type:"application/javascript"}));
  const worker = new Worker(url);
  function send(message: Record<string,unknown> | null) {
    return new Promise<any>((resolve,reject) => {
      worker.onerror = event => reject(Error(event.message));
      worker.onmessage = event => {
        if (event.data === "waiting" && message?.gate instanceof Int32Array) {
          Atomics.store(message.gate,0,1);
          Atomics.notify(message.gate,0);
        } else resolve(event.data);
      };
      worker.postMessage(message && {path:"fixture",message});
    });
  }
  return {
    send,
    close: async () => {
      try { expect(await send(null)).toBe("closed"); }
      finally { worker.terminate(); URL.revokeObjectURL(url); }
    },
  };
}

test("desktop DLL synchronous work leaves the Bun event loop available", async () => {
  const worker = fixture(false);
  const gate = new Int32Array(new SharedArrayBuffer(4));
  try {
    await expect(worker.send({op:"bind",gate})).resolves.toMatchObject({ok:true});
    expect(Atomics.load(gate,0)).toBe(1);
  } finally { await worker.close(); }
});

test("desktop DLL worker transfers only valid bounded frames and never replays capture errors", async () => {
  const worker = fixture(true);
  try {
    await expect(worker.send({op:"bind"})).resolves.toMatchObject({ok:true});
    const capture = {op:"capture",width:2,height:2,format:"bgrx32"};
    const reply = await worker.send(capture);
    expect(reply).toMatchObject({ok:true,width:1,height:1,frame:7,epoch:1});
    expect(reply.pixels).toBeInstanceOf(Uint8Array);
    expect([...reply.pixels]).toEqual([1,2,3,4]);
    await expect(worker.send({...capture,width:3})).resolves.toEqual({ok:false,error:"display_unavailable"});
    await expect(worker.send({...capture,width:4})).resolves.toBeNull();
    await expect(worker.send({...capture,width:16385})).resolves.toBeNull();
    await expect(worker.send({...capture,width:8192,height:8192})).resolves.toBeNull();
    await expect(worker.send({...capture,structure:true})).resolves.toMatchObject({pixels:"AQIDBA=="});
    await expect(worker.send({op:"capture"})).resolves.toMatchObject({pixels:"AQIDBA=="});
  } finally { await worker.close(); }
});

test("desktop DLL worker uses only the original JSON ABI for legacy libraries", async () => {
  const worker = fixture(false);
  try {
    await expect(worker.send({op:"bind"})).resolves.toMatchObject({ok:true});
    await expect(worker.send({op:"capture",width:2,height:2})).resolves.toMatchObject({pixels:"AQIDBA=="});
  } finally { await worker.close(); }
});

test("desktop DLL teardown acknowledges even when a native close reports an error", async () => {
  const worker = fixture(true, true);
  try {
    await expect(worker.send({op:"bind"})).resolves.toMatchObject({ok:true});
  } finally {
    // cleanup is idempotent and swallows native close failures so the host can
    // retire the worker without leaving the DLL mapped.
    await worker.close();
  }
});
