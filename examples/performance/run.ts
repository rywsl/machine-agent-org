// Offline development example. All host programs, sources and arguments are fixed here.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { cpus, hostname, release, tmpdir, totalmem } from "node:os";
import { join } from "node:path";

const dir = import.meta.dir;
const hash = (value: string | Uint8Array) => new Bun.CryptoHasher("sha256").update(value).digest("hex");
const digest = (value: unknown) => "sha256:" + hash(JSON.stringify(value));
const native = process.platform === "win32" ? "motion.dll" : "libmotion.so";
if (!["win32", "linux"].includes(process.platform) || process.arch !== "x64") throw Error("unsupported target");
const rustc = Bun.which("rustc"), python = Bun.which(process.platform === "win32" ? "python" : "python3");
if (!rustc || !python) throw Error("rustc and Python are required for this external experiment");
const compilerFlags = ["--crate-type=cdylib", "--edition=2021", "-Copt-level=3", "-Ccodegen-units=1", "-Cpanic=abort"];
const sources = Object.fromEntries(["motion.rs", "python_host.py", "bun_host.ts", "worker.ts", "run.ts",
  "managed.ts", "../../backend/src/performance-benchmark.ts"]
  .map(name => [name, hash(readFileSync(join(dir, name)))]));
const workspace = mkdtempSync(join(tmpdir(), "mao-perf-"));
const env: Record<string, string> = {};
for (const key of ["PATH","SYSTEMROOT","WINDIR","TEMP","TMP","HOME","USERPROFILE","RUSTUP_HOME","CARGO_HOME",
  "ProgramFiles","ProgramFiles(x86)","ProgramData","LOCALAPPDATA","APPDATA","PATHEXT"]) {
  if (process.env[key]) env[key] = process.env[key]!;
}
function run(argv: string[], rejectPin = false) {
  const result = Bun.spawnSync(argv, { cwd: workspace, env, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    windowsHide: true, timeout: 60_000 });
  const error = result.stderr.toString();
  if (rejectPin) {
    assert.ok(result.exitCode !== 0 && error.includes("artifact_pin"), "pin rejection missing");
    return "";
  }
  if (result.exitCode !== 0) throw Error("development host failed " + error.slice(0, 1200));
  return result.stdout.toString().trim();
}
function summary(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  assert.ok(values.every(x => Number.isFinite(x) && x >= 0) && sorted.length >= 11);
  const pct = (n: number) => sorted[Math.ceil(n * sorted.length) - 1];
  const avgMs = sorted.reduce((a, b) => a + b, 0) / sorted.length;
  return { samples: sorted.length, p50Ms: pct(.5), p95Ms: pct(.95), p99Ms: pct(.99),
    throughputPerSecond: 1000 / avgMs, avgMs };
}
function compare(base: ReturnType<typeof summary>, trial: ReturnType<typeof summary>) {
  const speedup = base.p50Ms / trial.p50Ms;
  const improvementPct = 100 * (1 - 1 / speedup);
  const retainBaseline = improvementPct < 15 || trial.p95Ms > base.p95Ms;
  return { speedup, improvementPct, retainBaseline, reason: improvementPct < 15 ? "below_minimum_median_improvement" :
    retainBaseline ? "tail_latency_increased" : "eligible_for_review" };
}
function checkout() {
  const root = join(dir, "../../.git");
  try {
    const head = readFileSync(join(root, "HEAD"), "utf8").trim();
    return head.startsWith("ref: ") ? readFileSync(join(root, head.slice(5)), "utf8").trim() : head;
  } catch { return null; }
}

function experiment() {
  const createdAt = new Date().toISOString();
  const compiler = run([rustc!, "--version"]);
  const before = performance.now();
  run([rustc!, ...compilerFlags, join(dir, "motion.rs"), "-o", native]);
  const compilationMs = performance.now() - before;
  const binary = readFileSync(join(workspace, native));
  const pin = hash(binary);
  let state = 42;
  const frame = () => Uint8Array.from({ length: 512 * 512 }, () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state >>> 24;
  });
  const first = frame(), second = frame();
  writeFileSync(join(workspace, "first.gray"), first);
  writeFileSync(join(workspace, "second.gray"), second);
  const datasetDigest = "sha256:" + hash(Buffer.concat([first, second]));
  const environment = { os: process.platform + "-" + release(), arch: process.arch, cpu: cpus()[0].model,
    logicalCores: cpus().length, memoryBytes: totalmem(), gpu: "unused", compiler, compilerFlags, bun: Bun.version,
    python: run([python!, "-I", "-B", "--version"]), hostId: hash(hostname()).slice(0, 16) };
  const snapshot = {
    projectId: "motion-example", repositoryId: "machine_agent_org", baseCommit: checkout(), sources,
    sourceDigest: digest(sources), artifactDigest: "sha256:" + pin, artifactBytes: binary.length,
    capabilityId: "motion.sad", abi: 1, environment: "development", environmentRevision: digest(environment),
    machineRevision: digest([environment, pin]), actorPrincipalId: "script:offline-motion", datasetDigest,
    workload: "paired 512 x 512 uint8 frames read from local files, absolute difference sum and JSON result",
    concurrency: 1, maxPixels: 16 * 1024 * 1024, childTimeoutMs: 60000,
  };
  const hosts = {
    python: [python!, "-I", "-B", join(dir, "python_host.py")],
    bun: [process.execPath, "--no-env-file", join(dir, "bun_host.ts")],
  };
  const experiments = Object.fromEntries(Object.entries(hosts).map(([language, command]) => {
    run([...command, "once", "0".repeat(64)], true);
    const measured = JSON.parse(run([...command, "benchmark", pin]));
    const values = measured.samplesMs as Record<string, number[]>;
    values.coldBaseline = [];
    values.coldCandidate = [];
    for (let i = 0; i < 11; i++) {
      const modes = i % 2 === 0 ? ["baseline", "once"] : ["once", "baseline"];
      for (const mode of modes) {
        const tick = performance.now();
        const result = run([...command, mode, pin]);
        const elapsed = performance.now() - tick;
        assert.equal(result, measured.result);
        values[mode === "baseline" ? "coldBaseline" : "coldCandidate"].push(elapsed);
      }
    }
    const stats = Object.fromEntries(Object.entries(values).map(([k, v]) => [k, summary(v)]));
    return [language, { ...measured, pinRejected: true, errorRate: 0, stats,
      comparisons: { kernel: compare(stats.baselineKernel, stats.rustKernel),
        endToEnd: compare(stats.baseline, stats.candidate), cold: compare(stats.coldBaseline, stats.coldCandidate),
        isolatedPerRequest: compare(stats.baseline, stats.coldCandidate) } }];
  }));
  assert.equal(experiments.python.result, experiments.bun.result);
  assert.equal(hash(binary), hash(readFileSync(join(workspace, native))));
  assert.equal(datasetDigest, "sha256:" + hash(Buffer.concat(["first.gray", "second.gray"]
    .map(name => readFileSync(join(workspace, name))))));
  const runSnapshotDigest = digest(snapshot);
  const managed = JSON.parse(run([process.execPath, "--no-env-file", join(dir, "managed.ts"), pin,
    JSON.stringify({ snapshot, environment, runSnapshotDigest })]));
  return { createdAt, snapshot, runSnapshotDigest, environment, compilationMs, experiments, managed };
}

const evidence = (() => {
  try { return experiment(); }
  finally { rmSync(workspace, { recursive: true, force: true, maxRetries: 5 }); }
})();
assert.ok(!existsSync(workspace));
console.log(JSON.stringify({ ...evidence, receipt: { status: "completed", runSnapshotDigest: evidence.runSnapshotDigest,
  evidenceDigest: digest(evidence), workspaceRemoved: true } }));
