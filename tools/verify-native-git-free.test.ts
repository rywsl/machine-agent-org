import { expect, test } from "bun:test";
import { assertNativeFreeExecutable, nativeFreeEnvironment, spawnNativeFree } from "./verify-native-git-free";

test("native-free environment removes Git and SSH host configuration", () => {
  const env = nativeFreeEnvironment({
    PATH: "host-path",
    Path: "host-path",
    GIT_EXEC_PATH: "host-git",
    GIT_SSH_COMMAND: "ssh -i key",
    GIT_CONFIG_GLOBAL: "host-config",
    SSH_AUTH_SOCK: "host-agent",
    KEEP_ME: "yes",
  });
  expect(env.PATH).toBe("");
  expect(env.Path).toBe("");
  expect(env.GIT_EXEC_PATH).toBeUndefined();
  expect(env.GIT_SSH_COMMAND).toBeUndefined();
  expect(env.GIT_CONFIG_GLOBAL).toBeUndefined();
  expect(env.SSH_AUTH_SOCK).toBeUndefined();
  expect(env.KEEP_ME).toBe("yes");
});

test("native-free launcher rejects Git and SSH executables", () => {
  expect(() => assertNativeFreeExecutable(["git", "status"])).toThrow("forbidden executable git");
  expect(() => assertNativeFreeExecutable(["ssh.exe", "host"])).toThrow("forbidden executable ssh.exe");
  expect(() => assertNativeFreeExecutable([process.execPath, "-e", "0"])).not.toThrow();
});

test("native-free launcher can run a non-native command with an empty PATH", async () => {
  const child = spawnNativeFree([process.execPath, "-e", "process.exit(process.env.PATH === '' ? 0 : 1)"], { stdout: "pipe", stderr: "pipe" });
  await expect(child.exited).resolves.toBe(0);
});
