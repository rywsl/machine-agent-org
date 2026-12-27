import type { GitObject, GitObjects } from "../machine-git-pack";

export type ObjectId = string;
export type GitObjectKind = GitObject["kind"];
export type GitObjectFormatName = "sha1" | "sha256";

export type GitObjectFormat = {
  name: GitObjectFormatName;
  oidBytes: 20 | 32;
  oidHexLength: 40 | 64;
  hashAlgorithm: "sha1" | "sha256";
  packChecksumBytes: 20 | 32;
};

export type RefName = string;
export type HeadState = { kind: "symbolic"; ref: RefName } | { kind: "detached"; oid: ObjectId } | { kind: "unborn"; ref: RefName };
export type RefChange = { ref: RefName; next: ObjectId | null; expected: ObjectId | null };

export type CommitObject = {
  id: ObjectId;
  tree: ObjectId;
  parents: ObjectId[];
  author: string;
  committer: string;
  headers: Array<[string, string]>;
  message: Uint8Array;
  body: Buffer;
};

export type TreeEntryKind = "tree" | "blob" | "symlink" | "gitlink";
export type TreeEntry = { name: string; mode: string; oid: ObjectId; kind: TreeEntryKind };
export type FileEntry = TreeEntry & { path: string; data?: Uint8Array };
export type TreeChange = {
  path: string;
  before?: FileEntry;
  after?: FileEntry;
  status: "added" | "deleted" | "modified" | "mode-changed";
};

export type HistoryOptions = { limit?: number; firstParent?: boolean };
export type CommitNode = { id: ObjectId; tree: ObjectId; parents: ObjectId[]; author: string; message: Uint8Array };
export type RevisionSpec = string;
export type CommitInput = {
  tree: ObjectId;
  parents?: readonly ObjectId[];
  author: string;
  committer?: string;
  message: Uint8Array | string;
  headers?: readonly [string, string][];
};
export type ArchiveOptions = {
  format?: "ustar";
  prefix?: string;
  maxBytes?: number;
  maxFileBytes?: number;
  maxFiles?: number;
  symlink?: "materialize-file" | "preserve" | "reject";
  gitlink?: "directory" | "reject";
};
export type BundleOptions = {
  refs?: ReadonlyMap<RefName, ObjectId>;
  includeHead?: boolean;
  version?: 2 | 3;
  prerequisites?: readonly ObjectId[];
};
export type BundleImportOptions = {
  /** Default object-only import keeps SQL-owned projection refs independent. */
  publishRefs?: boolean;
  expectedRefs?: ReadonlyMap<RefName, ObjectId | null>;
};
export type PackOptions = { maxBytes?: number; storage?: "loose" | "packed" };
export type FsckReceipt = { objects: number; refs: number };
export type BundleReceipt = { refs: Map<RefName, ObjectId>; objects: GitObjects; prerequisites: Set<ObjectId> };
export type PackReceipt = { objects: GitObjects; bytes: number };

export const SHA1_FORMAT: GitObjectFormat = { name: "sha1", oidBytes: 20, oidHexLength: 40, hashAlgorithm: "sha1", packChecksumBytes: 20 };
export const SHA256_FORMAT: GitObjectFormat = { name: "sha256", oidBytes: 32, oidHexLength: 64, hashAlgorithm: "sha256", packChecksumBytes: 32 };

export function isObjectId(value: unknown, format: GitObjectFormat = SHA1_FORMAT): value is ObjectId {
  return typeof value === "string" && new RegExp(`^[0-9a-f]{${format.oidHexLength}}$`).test(value);
}

export function isValidRefName(value: unknown): value is RefName {
  if (typeof value !== "string" || !/^refs\/[A-Za-z0-9][A-Za-z0-9._\/-]{0,249}$/.test(value)) return false;
  if (value.includes("//") || value.endsWith("/") || value.includes("..")) return false;
  return value.split("/").every(part => !part.startsWith(".") && !part.endsWith(".")
    && !part.endsWith(".lock") && !isReservedGitPathPart(part));
}

export const isReservedGitPathPart = (part: string) => /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part);

export function assertObjectId(value: unknown, format: GitObjectFormat = SHA1_FORMAT): ObjectId {
  if (!isObjectId(value, format)) throw new GitCoreError("GIT_OBJECT_INVALID", `invalid ${format.name} Git object id`);
  return value;
}

export function assertRefName(value: unknown): RefName {
  if (!isValidRefName(value)) throw new GitCoreError("GIT_REF_INVALID", "invalid Git ref name");
  return value;
}

export class GitCoreError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "GitCoreError";
  }
}
