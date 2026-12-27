import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { GitRepository } from "../git-core/repository";
import { GitCoreError, isReservedGitPathPart } from "../git-core/types";
import { FactoryError } from "./errors";

/** Used only with a fresh, private staging directory. */
export function registryTarget(stage: string, path: string, seen: Set<string>): string {
  const parts = path.split("/");
  const identity = process.platform === "win32" || process.platform === "darwin" ? path.normalize("NFC").toLowerCase() : path;
  if (seen.has(identity) || parts.some(part => !part || part === "." || part === ".." || part.toLowerCase() === ".git"
    || /[\\:\0]/.test(part) || process.platform === "win32" && (/[<>"|?*\x00-\x1f]|[. ]$/.test(part) || isReservedGitPathPart(part)))) {
    throw new FactoryError("EPOCH_CORRUPT", "Registry 文件清单路径无效", { path });
  }
  seen.add(identity);
  return join(stage, ...parts);
}

/** Read immutable Git blobs directly. Never consult the worktree, index or external filters. */
export async function extractRegistryCommit(repository: GitRepository, commit: string, stage: string): Promise<void> {
  const files = await repository.checkoutFiles(commit).catch((error: unknown) => {
    if (error instanceof GitCoreError && error.code === "GIT_ARCHIVE_PATH_INVALID") {
      throw new FactoryError("EPOCH_CORRUPT", "Registry 包含不安全的路径", { commit });
    }
    throw error;
  });
  const seen = new Set<string>();
  for (const [path, file] of files) {
    if (file.kind !== "blob" || !file.data) throw new FactoryError("EPOCH_CORRUPT", "Registry 只允许普通文件", { path });
    const destination = registryTarget(stage, path, seen);
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, file.data, { flag: "wx", mode: 0o600 });
  }
}
