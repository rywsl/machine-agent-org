import { existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";

/** Native Git resolver for explicit interoperability fixtures only. Production code must use GitRepository. */
export function resolveGitExecutable(): string {
  const executable = Bun.which("git") ?? "git";
  if (process.platform !== "win32" || basename(dirname(executable)).toLowerCase() !== "cmd") return executable;
  const installation = dirname(dirname(executable));
  return ["mingw64", "mingw32"].map((platform) => join(installation, platform, "bin", "git.exe")).find(existsSync) ?? executable;
}

export const resolveExternalGitExecutable = resolveGitExecutable;
