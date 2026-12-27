import { appendFileSync } from "node:fs";
import { assertNativeFreeExecutable, guardedBunCommand, nativeFreeEnvironment } from "./verify-native-git-free";

// This preload is test-only. A caught error must still invalidate the whole run.
const trace = process.env.MAO_NATIVE_FREE_TRACE;
let failed = false;
process.on("exit", () => { if (failed) process.exitCode = 1; });
function record(event: string) {
  if (trace) appendFileSync(trace, event + "\n");
}
function blocked(reason: string): never {
  failed = true;
  process.exitCode = 1;
  record(reason);
  // GitHub check annotations should name the rule, never untrusted process arguments.
  if (process.env.GITHUB_ACTIONS === "true") console.error("::error::native-git-free: " + reason);
  throw new Error("native-git-free: " + reason);
}

if (process.env.PATH !== "" || process.env.Path !== "" ||
  Object.keys(process.env).some(key => /^(GIT_|SSH_|GCM_)/i.test(key))) blocked("unsafe child environment");
const which = Bun.which.bind(Bun);
for (const tool of ["git", "git-lfs", "ssh", "git-credential", "git-credential-manager"]) {
  if (which(tool)) blocked("native executable available");
}
Bun.which = ((name: string, options?: Parameters<typeof Bun.which>[1]) => {
  try { assertNativeFreeExecutable([name]); }
  catch { blocked("native executable probe"); }
  return which(name, options);
}) as typeof Bun.which;

// These fixtures need no system binaries. A shell or executable wrapper could
// hide the real target, so only another instrumented Bun process may run.
type Options = { env?: NodeJS.ProcessEnv; [key: string]: unknown };
type Command = string[] | (Options & { cmd: string[] });
for (const name of ["spawn", "spawnSync"] as const) {
  const spawn = Bun[name].bind(Bun) as (...args: unknown[]) => unknown;
  const guarded = (command: Command, options?: Options) => {
    const argv = Array.isArray(command) ? command : command.cmd;
    const settings = Array.isArray(command) ? options : command;
    try { assertNativeFreeExecutable(argv); }
    catch { blocked("native executable launch"); }
    if (argv[0] === "/usr/bin/vm_stat") blocked("unexpected macOS memory probe");
    if (argv[0] !== process.execPath) blocked("unrecorded process launch");
    const env = nativeFreeEnvironment(settings?.env);
    if (trace) env.MAO_NATIVE_FREE_TRACE = trace;
    const cmd = guardedBunCommand(argv);
    if (Array.isArray(command)) return spawn(cmd, { ...settings, env, windowsHide: true });
    return spawn({ ...settings, cmd, env, windowsHide: true });
  };
  Object.assign(Bun, { [name]: guarded });
}

// Bun's shell and child_process can bypass Bun.spawn (including by absolute path).
Bun.$ = new Proxy(Bun.$, {
  apply() { blocked("shell launch"); },
  get(target, key, receiver) {
    if (key === "env" || key === "cwd") blocked("shell launch");
    return Reflect.get(target, key, receiver);
  },
});
const childProcess = require("node:child_process");
childProcess.ChildProcess.prototype.spawn = () => blocked("child_process launch");
for (const method of ["exec", "execSync", "execFile", "execFileSync", "spawn", "spawnSync", "fork"]) {
  childProcess[method] = () => blocked("child_process launch");
}
record("guard-ready");
