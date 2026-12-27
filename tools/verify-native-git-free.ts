import { basename } from "node:path";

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
]);

/** Remove host Git, SSH and helper configuration from a smoke-test process. */
export function nativeFreeEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const result = { ...source, PATH: "", Path: "", GIT_EXEC_PATH: "" };
  for (const key of Object.keys(result)) {
    if (key.startsWith("GIT_") || key === "SSH_AUTH_SOCK") delete result[key];
  }
  return result;
}

/** Reject a direct native Git or SSH launch before it reaches the host. */
export function assertNativeFreeExecutable(argv: readonly string[]): void {
  const executable = basename(argv[0] ?? "").toLowerCase();
  if (nativeGitExecutables.has(executable)) {
    throw new Error(`native-git-free: forbidden executable ${executable}`);
  }
}

/** Spawn an allowed smoke-test command with all host Git configuration removed. */
export function spawnNativeFree(argv: readonly string[], options: Omit<Bun.SpawnOptions, "env"> = {}) {
  assertNativeFreeExecutable(argv);
  return Bun.spawn([...argv], {
    ...options,
    env: nativeFreeEnvironment(),
    ...(process.platform === "win32" ? { windowsHide: true } : {}),
  });
}

if (import.meta.main) {
  const argv = Bun.argv.slice(2);
  if (!argv.length) {
    console.error("usage: bun run tools/verify-native-git-free.ts <command> [args...]");
    process.exitCode = 2;
  } else {
    const child = spawnNativeFree(argv, { stdout: "inherit", stderr: "inherit" });
    process.exitCode = await child.exited;
  }
}
