import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseAcceptanceReport } from "./acceptance-report";
import { assertNativeFreeExecutable, nativeFreeEnvironment, nativeFreeEvidence, nativeFreeSmokeFiles, spawnNativeFree } from "./verify-native-git-free";

test("native-free environment removes Git and SSH host configuration", () => {
  const env = nativeFreeEnvironment({
    PATH: "host-path",
    Path: "host-path",
    GIT_EXEC_PATH: "host-git",
    GIT_SSH_COMMAND: "ssh -i key",
    GIT_CONFIG_GLOBAL: "host-config",
    Git_Askpass: "host-askpass",
    GCM_INTERACTIVE: "host-manager",
    SSH_AUTH_SOCK: "host-agent",
    KEEP_ME: "yes",
  });
  expect(env.PATH).toBe("");
  expect(env.Path).toBe("");
  expect(env.GIT_EXEC_PATH).toBeUndefined();
  expect(env.GIT_SSH_COMMAND).toBeUndefined();
  expect(env.GIT_CONFIG_GLOBAL).toBeUndefined();
  expect(env.Git_Askpass).toBeUndefined();
  expect(env.GCM_INTERACTIVE).toBeUndefined();
  expect(env.SSH_AUTH_SOCK).toBeUndefined();
  expect(env.KEEP_ME).toBe("yes");
});

test("native-free launcher rejects Git and SSH executables", () => {
  expect(() => assertNativeFreeExecutable(["git", "status"])).toThrow("forbidden executable git");
  expect(() => assertNativeFreeExecutable(["ssh.exe", "host"])).toThrow("forbidden executable ssh.exe");
  expect(() => assertNativeFreeExecutable(["C:\\Program Files\\Git\\cmd\\GIT.CMD"])).toThrow("forbidden executable");
  expect(() => assertNativeFreeExecutable(["/usr/bin/git-credential-store"])).toThrow("forbidden executable");
  expect(() => assertNativeFreeExecutable([process.execPath, "-e", "0"])).not.toThrow();
});

test("native-free launcher can run a non-native command with an empty PATH", async () => {
  const child = spawnNativeFree([process.execPath, "-e", "process.exit(process.env.PATH === '' && process.env.Path === '' ? 0 : 1)"], { stdout: "pipe", stderr: "pipe" });
  await expect(child.exited).resolves.toBe(0);
});

test("native-free smoke rejects missing guards, caught launches, skipped cases and stale output copies", () => {
  const ready = ["guard-ready"];
  const cases = nativeFreeSmokeFiles.map(file => ({ file, name: "passed", passed: true }));
  expect(nativeFreeEvidence(0, ready, cases).ok).toBe(true);
  expect(nativeFreeEvidence(1, ready, cases).ok).toBe(false);
  expect(nativeFreeEvidence(0, [], cases).ok).toBe(false);
  expect(nativeFreeEvidence(0, [...ready, "native executable probe"], cases).ok).toBe(false);
  expect(nativeFreeEvidence(0, ready, cases.slice(1)).missing).toEqual([nativeFreeSmokeFiles[0]]);
  const stale = { ...cases[0], file: "output/old/" + cases[0].file };
  expect(nativeFreeEvidence(0, ready, [...cases, stale]).ok).toBe(false);
  for (const state of ["skipped", "error", "failure"]) {
    const xml = '<testcase name="other" file="' + cases[0].file + '"><' + state + '/></testcase>';
    expect(nativeFreeEvidence(0, ready, [...cases, ...parseAcceptanceReport(process.cwd(), xml)]).ok).toBe(false);
  }
});

test("native-free recorder fails on caught Git probes, wrappers and absolute helper paths without logging arguments", async () => {
  const directory = mkdtempSync(join(tmpdir(), "mao-test-native-free-"));
  try {
    const trace = join(directory, "trace.log");
    const imports = `
import { spawnSync as spawnNode } from "node:child_process";
`;
    const child = spawnNativeFree([process.execPath, "-e", imports + [
      'Bun.which("git")',
      'Bun.spawn({ cmd: ["C:/git/bin/SSH.EXE", "private-argument"] })',
      'Bun.spawnSync(["/usr/bin/git-credential-manager", "private-argument"])',
      'Bun.spawn(["/bin/sh", "-c", "git private-argument"])',
      'Bun.spawn(["/usr/bin/vm_stat"])',
      'spawnNode("git", ["private-argument"], { windowsHide: true })',
      'Bun.$`git private-argument`',
    ].map(code => "try { " + code + " } catch {}").join("\n") + "\nprocess.exitCode = 0;"],
    { stdout: "pipe", stderr: "pipe" }, trace);
    expect(await child.exited).toBe(1);
    expect(readFileSync(trace, "utf8").trim().split("\n")).toEqual([
      "guard-ready", "native executable probe", "native executable launch", "native executable launch",
      "unrecorded process launch", "unexpected macOS memory probe", "child_process launch", "shell launch",
    ]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("native-free recorder propagates into nested Bun evaluators with a replaced environment", async () => {
  const directory = mkdtempSync(join(tmpdir(), "mao-test-native-free-"));
  try {
    const trace = join(directory, "trace.log");
    const nested = `const child = Bun.spawnSync([process.execPath, "-e", 'Bun.which("git-lfs")'], {
      env: { ...process.env, PATH: "bad", GIT_SSH_COMMAND: "bad" }, windowsHide: true, stderr: "pipe"
    }); process.exitCode = child.exitCode;`;
    const child = spawnNativeFree([process.execPath, "-e", nested], { stdout: "pipe", stderr: "pipe" }, trace);
    expect(await child.exited).toBe(1);
    expect(readFileSync(trace, "utf8").trim().split("\n")).toEqual(["guard-ready", "guard-ready", "native executable probe"]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
