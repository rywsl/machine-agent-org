import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parseAcceptanceReport, type AcceptanceCase } from "./acceptance-report";
import { withoutExternalTestEnvironment } from "./test-environment";
import { testTimeoutArg } from "./test-timeout";

const root = resolve(import.meta.dir, "..");
const recorder = join(import.meta.dir, "verify-native-git-free-preload.ts");

/** Executables that must never be started by the production runtime. */
export const nativeGitExecutables = new Set([
  "git",
  "git.exe",
  "git-lfs",
  "git-lfs.exe",
  "ssh",
  "ssh.exe",
  "git-credential",
  "git-credential.exe",
  "git-credential-manager",
  "git-credential-manager.exe",
  "git-credential-manager-core",
  "git-credential-manager-core.exe",
  "ssh-agent",
  "ssh-add",
  "ssh-keygen",
  "ssh-keyscan",
]);

/** Remove host Git, SSH and helper configuration from a smoke-test process. */
export function nativeFreeEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const result = { ...source };
  for (const key of Object.keys(result)) {
    if (/^(?:PATH$|GIT_|SSH_|GCM_|MAO_NATIVE_FREE_TRACE$)/i.test(key)) delete result[key];
  }
  return { ...result, PATH: "", Path: "" };
}

/** Reject a direct native Git or SSH launch before it reaches the host. */
export function assertNativeFreeExecutable(argv: readonly string[]): void {
  const executable = basename((argv[0] ?? "").replaceAll("\\", "/")).toLowerCase();
  const name = executable.replace(/\.(exe|cmd|bat|com)$/, "");
  if (nativeGitExecutables.has(name) || /^git-/.test(name)) {
    throw new Error(`native-git-free: forbidden executable ${executable}`);
  }
}

/** Bun needs the test preloads after the subcommand. A preload before 'test' runs a script named 'test'. */
export function guardedBunCommand(argv: readonly string[]): string[] {
  assertNativeFreeExecutable(argv);
  if (argv[0] !== process.execPath && argv[0] !== "bun" && argv[0] !== "bun.exe") {
    throw new Error("native-git-free: the smoke recorder requires Bun");
  }
  const args = argv.slice(1);
  while (args[0] === "--no-env-file" || args[0] === "--no-install") args.shift();
  const head = [process.execPath, "--no-env-file", "--no-install"];
  if (args[0] === "test") {
    args.shift();
    head.push("test", "--preload", join(import.meta.dir, "test-windows.ts"));
  }
  return [...head, "--preload", recorder, ...args];
}

/** Spawn a guarded Bun process without any host Git configuration. */
export function spawnNativeFree(argv: readonly string[], options: Omit<Bun.SpawnOptions, "env"> = {}, trace?: string) {
  return Bun.spawn(guardedBunCommand(argv), {
    ...options,
    env: {
      ...nativeFreeEnvironment(withoutExternalTestEnvironment(process.env)),
      ...(trace ? { MAO_NATIVE_FREE_TRACE: trace } : {}),
    },
    ...(process.platform === "win32" ? { windowsHide: true } : {}),
  });
}

// Keep exact paths. Bare file names also match stale copies inside output/.
export const nativeFreeSmokeFiles = [
  "git-native-free-smoke",
  "git-core",
  "git-sha256-pack",
  "git-sha256-signature",
  "git-protocol",
  "git-protocol-v2",
  "git-identities",
  "git-lfs",
  "source-fetcher",
  "git-http-transport",
  "git-http-transport-v2",
  "git-sha256-http",
  "git-gateway-v2",
  "git-gateway-format",
  "git-manager-migration",
  "host-git",
  "host-git-network",
  "git-ssh",
  "git-ssh-tcp",
  "git-ssh-git-transport",
  "git-ssh-policy",
  "git-connections-ssh",
  "registry-native-free",
  "backup-native-free",
  "factory-release-native-free",
  "git-runtime-native-free",
].map(name => "backend/tests/" + name + ".test.ts");

/** Exit status alone cannot prove that the preload ran or that every selected file was exercised. */
export function nativeFreeEvidence(exitCode: number, events: string[], cases: AcceptanceCase[]) {
  const missing = nativeFreeSmokeFiles.filter(file => !cases.some(result => result.file === file && result.passed));
  const blocked = events.filter(event => event !== "guard-ready");
  const guardedProcesses = events.length - blocked.length;
  const ok = exitCode === 0 && guardedProcesses > 0 && !blocked.length && !missing.length
    && cases.every(result => result.passed && nativeFreeSmokeFiles.includes(result.file));
  return { ok, exitCode, guardedProcesses, blocked, missing, cases };
}

export async function runNativeFreeSmoke() {
  const temp = mkdtempSync(join(tmpdir(), "mao-native-free-"));
  const trace = join(temp, "trace.log");
  const report = join(temp, "report.xml");
  const startedAt = new Date().toISOString();
  try {
    const ci = process.env.GITHUB_ACTIONS === "true";
    const child = spawnNativeFree([process.execPath, "test", testTimeoutArg(), "--reporter=junit",
      "--reporter-outfile=" + report, ...nativeFreeSmokeFiles.map(path => "./" + path)],
      { cwd: root, stdout: "inherit", stderr: ci ? "pipe" : "inherit" }, trace);
    const diagnostic = ci && child.stderr instanceof ReadableStream ? watchSmokeProgress(child.stderr) : undefined;
    const [exitCode] = await Promise.all([child.exited, diagnostic]);
    const events: string[] = existsSync(trace) ? readFileSync(trace, "utf8").trim().split("\n") : [];
    const cases = existsSync(report) ? parseAcceptanceReport(root, readFileSync(report, "utf8")) : [];
    return {
      startedAt, completedAt: new Date().toISOString(), platform: process.platform, arch: process.arch,
      bun: Bun.version, uid: process.getuid?.(), command: "bun run tools/verify-native-git-free.ts",
      ...nativeFreeEvidence(exitCode, events, cases),
    };
  } finally {
    rmSync(temp, { recursive: true, force: true, maxRetries: 4 });
  }
}

/** Report a stalled file even if a CI runner stops before JUnit is flushed. */
async function watchSmokeProgress(stderr: ReadableStream<Uint8Array>) {
  const reader = stderr.getReader();
  const decoder = new TextDecoder();
  let tail = "";
  let active = "";
  let alarm: ReturnType<typeof setTimeout> | undefined;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      const text = decoder.decode(chunk.value, { stream: true });
      process.stderr.write(text);
      const lines = (tail + text).split(/\r?\n/);
      tail = lines.pop()!.slice(-512);
      for (const line of lines) {
        const file = line.trim().replace(/^::group::/, "").replaceAll("\\", "/").replace(/:$/, "");
        if (nativeFreeSmokeFiles.includes(file)) active = file;
        if (!active) continue;
        if (line.startsWith("(fail)")) console.error("::error file=" + active + "::Native-free Git test failed");
        if (alarm) clearTimeout(alarm);
        alarm = setTimeout(() => console.error("::warning file=" + active + "::No Git test progress for 90 seconds"), 90_000);
      }
    }
  } finally {
    if (alarm) clearTimeout(alarm);
    reader.releaseLock();
  }
}

if (import.meta.main) {
  const argv = Bun.argv.slice(2);
  if (!argv.length || (argv.length === 2 && argv[0] === "--receipt")) {
    const result = await runNativeFreeSmoke();
    if (process.env.GITHUB_ACTIONS === "true") {
      console.log("::" + (result.ok ? "notice" : "error") + "::Git smoke on " + result.platform + "/" + result.arch
        + " passed " + result.cases.filter(item => item.passed).length + " of " + result.cases.length
        + ", missing files " + result.missing.length + ", blocked launches " + result.blocked.length);
    }
    const receipt = JSON.stringify(result, null, 2);
    if (argv[1]) await Bun.write(argv[1], receipt + "\n");
    console.log(receipt);
    process.exitCode = result.ok ? 0 : 1;
  } else if (argv[0].startsWith("--")) {
    console.error("usage: bun run tools/verify-native-git-free.ts [--receipt <file> | bun <args...>]");
    process.exitCode = 2;
  } else {
    const child = spawnNativeFree(argv, { stdout: "inherit", stderr: "inherit" });
    process.exitCode = await child.exited;
  }
}
