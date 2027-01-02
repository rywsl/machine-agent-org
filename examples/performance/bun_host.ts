import { dlopen, ptr, suffix } from "bun:ffi";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import assert from "node:assert/strict";

const maxPixels = 16 * 1024 * 1024;
const warmup = 8, samples = 25, iterations = 5;
type Kernel = (a: Uint8Array, b: Uint8Array) => number;

export function typescriptSad(a: Uint8Array, b: Uint8Array) {
  if (a.length !== b.length || a.length > maxPixels) throw Error("frame_length");
  let score = 0;
  for (let i = 0; i < a.length; i++) score += Math.abs(a[i] - b[i]);
  return score;
}

export function load(pin: string) {
  const path = resolve(suffix === "dll" ? "motion.dll" : "libmotion.so");
  if (new Bun.CryptoHasher("sha256").update(readFileSync(path)).digest("hex") !== pin) throw Error("artifact_pin");
  const lib = dlopen(path, {
    motion_abi: { args: [], returns: "u32" },
    motion_sad: { args: ["ptr", "u32", "ptr", "u32"], returns: "u32" },
  });
  if (lib.symbols.motion_abi() !== 1) { lib.close(); throw Error("abi_version"); }
  let closed = false;
  return {
    rustSad(a: Uint8Array, b: Uint8Array) {
      if (closed) throw Error("unloaded");
      if (a.length > maxPixels || b.length > maxPixels) throw Error("frame_length");
      const value = lib.symbols.motion_sad(a.length ? ptr(a) : null, a.length, b.length ? ptr(b) : null, b.length);
      if (value === 0xffffffff) throw Error("frame_length");
      return value;
    },
    close() { if (!closed) lib.close(); closed = true; },
  };
}

function verify(rustSad: Kernel) {
  let state = 42;
  const data = (length: number) => Uint8Array.from({ length }, () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state >>> 24;
  });
  for (const fn of [typescriptSad, rustSad]) {
    assert.equal(fn(data(0), data(0)), 0);
    assert.equal(fn(Uint8Array.of(0), Uint8Array.of(255)), 255);
    assert.equal(fn(Uint8Array.of(0, 127, 255), Uint8Array.of(255, 126, 0)), 511);
    assert.throws(() => fn(data(1), data(0)), /frame_length/);
    const tooBig = new Uint8Array(maxPixels + 1);
    assert.throws(() => fn(tooBig, tooBig), /frame_length/);
  }
  for (let n = 0; n <= 256; n++) {
    const a = data(n + 1).subarray(1), b = data(n);
    assert.equal(typescriptSad(a, b), rustSad(a, b));
  }
  const maxScore = maxPixels * 255;
  assert.equal(rustSad(new Uint8Array(maxPixels), new Uint8Array(maxPixels).fill(255)), maxScore);
  return { golden: 3, differential: 257, maxScore };
}

function frames() { return [readFileSync("first.gray"), readFileSync("second.gray")] as const; }
function serialize(pixels: number, sad: number) {
  return JSON.stringify({ pixels, sad, changed: sad > 30 * pixels });
}
export function pipeline(kernel: Kernel) {
  const [a, b] = frames();
  return serialize(a.length, kernel(a, b));
}

// Measure the application phases separately from the uninstrumented benchmark.
function profile() {
  let readMs = 0, kernelMs = 0, serializeMs = 0;
  for (let i = 0; i < 40; i++) {
    const start = performance.now();
    const [a, b] = frames();
    const read = performance.now();
    const score = typescriptSad(a, b);
    const compute = performance.now();
    const json = serialize(a.length, score);
    const end = performance.now();
    assert.ok(json.length);
    if (i >= 8) {
      readMs += read - start;
      kernelMs += compute - read;
      serializeMs += end - compute;
    }
  }
  return { tool: "phase timers", function: "typescriptSad", iterations: 32, readMs, cumulativeMs: kernelMs,
    serializeMs, profiledTotalMs: readMs + kernelMs + serializeMs };
}

async function threadSamples(pin: string, a: Uint8Array, b: Uint8Array, expected: number) {
  const worker = new Worker(new URL("./worker.ts", import.meta.url).href);
  const values: number[] = [];
  try {
    for (let i = -warmup; i < samples; i++) {
      const start = performance.now();
      const result = await new Promise<number>((resolve, reject) => {
        worker.onmessage = message => resolve(message.data);
        worker.onerror = reject;
        worker.postMessage({ a, b, pin });
      });
      const elapsed = performance.now() - start;
      assert.equal(result, expected);
      if (i >= 0) values.push(elapsed);
    }
    await new Promise<void>((resolve, reject) => {
      worker.onmessage = () => resolve();
      worker.onerror = reject;
      worker.postMessage(null);
    });
    return values;
  } finally { worker.terminate(); }
}

async function benchmark(pin: string) {
  const [a, b] = frames(), score = typescriptSad(a, b);
  const expected = pipeline(typescriptSad);
  const phases = profile();
  const before = performance.now();
  const extension = load(pin);
  const loadMs = performance.now() - before;
  const { rustSad } = extension;
  try {
    const checks = verify(rustSad);
    const empty = new Uint8Array(0);
    const operations: Record<string, [() => number | string, number | string, number]> = {
      baselineKernel: [() => typescriptSad(a, b), score, iterations],
      rustKernel: [() => rustSad(a, b), score, iterations],
      baseline: [() => pipeline(typescriptSad), expected, iterations],
      candidate: [() => pipeline(rustSad), expected, iterations],
      copied: [() => rustSad(new Uint8Array(a), new Uint8Array(b)), score, iterations],
      serialized: [() => {
        const pair = JSON.parse(JSON.stringify([a.toString("base64"), b.toString("base64")]));
        return rustSad(Buffer.from(pair[0], "base64"), Buffer.from(pair[1], "base64"));
      }, score, iterations],
      emptyCall: [() => rustSad(empty, empty), 0, 10_000],
    };
    const samplesMs: Record<string, number[]> = {};
    const cpu = process.cpuUsage(), start = performance.now();
    for (let epoch = -warmup; epoch < samples; epoch++) {
      const names = Object.keys(operations);
      if (epoch % 2 === 0) names.reverse();
      for (const name of names) {
        const [operation, reference, count] = operations[name];
        const tick = performance.now();
        for (let n = 0; n < count; n++) {
          if (operation() !== reference) throw Error("divergence " + name);
        }
        const elapsed = (performance.now() - tick) / count;
        if (epoch >= 0) (samplesMs[name] ??= []).push(elapsed);
      }
    }
    samplesMs.worker = await threadSamples(pin, a, b, score);
    const used = process.cpuUsage(cpu);
    const report = {
      runtime: "Bun " + Bun.version, profile: phases, checks, loadMs, samplesMs, warmup, iterations,
      result: expected, cpuMs: (used.user + used.system) / 1000, elapsedMs: performance.now() - start,
      rssBytes: process.memoryUsage().rss, peakRssBytes: process.resourceUsage().maxRSS * 1024,
    };
    extension.close();
    assert.throws(() => rustSad(a, b), /unloaded/);
    assert.equal(pipeline(typescriptSad), expected);
    return report;
  } finally { extension.close(); }
}

if (import.meta.main) {
  const [, , mode, pin] = process.argv;
  if (mode === "benchmark") console.log(JSON.stringify(await benchmark(pin)));
  else if (mode === "once") {
    const extension = load(pin);
    try { console.log(pipeline(extension.rustSad)); } finally { extension.close(); }
  } else if (mode === "baseline") console.log(pipeline(typescriptSad));
  else throw Error("unknown operation");
}
