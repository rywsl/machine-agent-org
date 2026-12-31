// This module is embedded as text. Only the worker thread ever holds native
// pointers. Replies contain structured data and optionally a transferred buffer.
export function serveCrossDeskLibrary(ffi) {
  const abi = {
    mao_computer_use_runtime_create: { args: ["cstring"], returns: "ptr" },
    mao_computer_use_runtime_request: { args: ["ptr", "cstring"], returns: "ptr" },
    mao_computer_use_runtime_free_response: { args: ["ptr"], returns: "void" },
    mao_computer_use_runtime_destroy: { args: ["ptr"], returns: "void" },
  };
  const binaryAbi = {
    mao_computer_use_runtime_capture_bgrx32: { args: ["ptr", "cstring", "ptr", "u32"], returns: "ptr" },
  };
  let library, binary, handle;
  let cleaned = false;

  function cleanup() {
    if (cleaned) return;
    cleaned = true;
    const nativeHandle = handle;
    handle = undefined;
    try {
      if (nativeHandle && library) library.symbols.mao_computer_use_runtime_destroy(nativeHandle);
    } catch {}
    try { binary?.close(); } catch {}
    binary = undefined;
    try { library?.close(); } catch {}
    library = undefined;
  }

  function readResponse(pointer) {
    if (!pointer) throw new Error("missing response");
    try {
      const text = ffi.CString(pointer);
      if (typeof text !== "string" || text.length > 96 * 1024 * 1024) throw new Error("invalid response");
      const reply = JSON.parse(text);
      if (typeof reply?.ok !== "boolean" || (reply.epoch !== undefined && !Number.isSafeInteger(reply.epoch)))
        throw new Error("invalid metadata");
      return reply;
    } finally {
      library.symbols.mao_computer_use_runtime_free_response(pointer);
    }
  }

  function capture(encoded, width, height) {
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1 ||
        width > 16384 || height > 16384 || width * height > 16777216) throw new Error("invalid capture bounds");
    const pixels = new Uint8Array(width * height * 4);
    const reply = readResponse(binary.symbols.mao_computer_use_runtime_capture_bgrx32(
      handle, encoded, ffi.ptr(pixels), pixels.byteLength));
    if (!reply.ok) return reply;
    if (reply.format !== "bgrx32" || !Number.isSafeInteger(reply.width) || !Number.isSafeInteger(reply.height) ||
        reply.width < 1 || reply.height < 1 || reply.width > width || reply.height > height)
      throw new Error("invalid capture geometry");
    reply.pixels = pixels.subarray(0, reply.width * reply.height * 4);
    return reply;
  }

  function request(path, message) {
    const encoded = JSON.stringify(message);
    if (encoded.length > 256 * 1024) throw new Error("oversized request");
    if (!handle) {
      if (message.op !== "bind") throw new Error("missing bind");
      library ??= ffi.dlopen(path, abi);
      handle = library.symbols.mao_computer_use_runtime_create(encoded);
      if (!handle) throw new Error("missing handle");
    }
    if (binary && message.op === "capture" && !message.structure && !message.checkboxes &&
        message.width !== undefined && message.height !== undefined &&
        (message.format === undefined || message.format === "bgrx32"))
      return capture(encoded, message.width, message.height);

    const reply = readResponse(library.symbols.mao_computer_use_runtime_request(handle, encoded));
    // Old DLLs only provide the JSON ABI. Probe no unknown symbols there:
    // failed dlopen calls on Windows can retain a reference to the module.
    if (reply.ok && message.op === "bind" && reply.captureBgrx32 === true)
      binary ??= ffi.dlopen(path, binaryAbi);
    return reply;
  }

  self.onmessage = ({data}) => {
    if (data === null) {
      cleanup();
      self.postMessage("closed");
      return;
    }
    try {
      const reply = request(data.path, data.message);
      if (reply.pixels instanceof Uint8Array) self.postMessage(reply, [reply.pixels.buffer]);
      else self.postMessage(reply);
    } catch {
      self.postMessage(null);
    }
  };
}
