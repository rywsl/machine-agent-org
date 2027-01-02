import { readFileSync } from "node:fs";
import { relative } from "node:path";

/** Resource labels used by the acceptance scheduler. */
export type TestResourceTag =
  | "pure"
  | "sqlite"
  | "archive"
  | "process"
  | "process-isolated"
  | "network"
  | "realtime"
  | "global-mock"
  | "large-io"
  | "external";

export type TestResourceLock =
  | "archive-io"
  | "child-process"
  | "process-isolated"
  | "file-sqlite"
  | "loopback"
  | "wall-clock"
  | "global-mock"
  | "large-io";

export type TestExecutionLane = "fast" | "archive-heavy" | "child-process" | "process-isolated" | "file-sqlite" | "loopback" | "timed" | "global-mock";
/** Kept as a compatibility alias for callers that used the earlier name. */
export type TestExecutionPool = TestExecutionLane;

export type TestManifestOverride = {
  tags?: readonly TestResourceTag[];
  locks?: readonly TestResourceLock[];
  lane?: TestExecutionLane;
  capacity?: number;
  weight?: number;
};

export type TestManifestEntry = {
  /** Repository-relative path, normalized to forward slashes. */
  path: string;
  tags: TestResourceTag[];
  locks: TestResourceLock[];
  lane: TestExecutionLane;
  /** Compatibility alias for older scheduler prototypes. */
  pool: TestExecutionPool;
  /** Static scheduling weight. Historical timing may replace this value later. */
  weight: number;
  /** Maximum number of entries sharing the most restrictive lock. */
  capacity: number;
};

export type TestManifestInput = { path: string; source?: string; external?: boolean; override?: TestManifestOverride };

type InferredTestResourceTag = Exclude<TestResourceTag, "pure" | "external" | "process-isolated">;

const externalMarker = /^\/\/\s*@external-acceptance-file\b/m;

const sourcePatterns: Record<InferredTestResourceTag, RegExp[]> = {
  sqlite: [
    /\b(?:SqliteStore|SQLite|sqlite|Bun\.SQL|StateDatabase|openAsyncBusinessStore)\b/i,
    /(?:FACTORY_DB_PATH|MAO_SQLITE_DSN|storage[-_]providers?|async[-_]db|legacy[-_]authority)/i,
  ],
  archive: [
    /\b(?:writeBusinessTar|writeBusinessZip|createBusinessPackage|extractBusiness|captureProfessorDevelopmentArchive|restoreProfessorDevelopmentArchive|exportPack|importPack)\b/i,
  ],
  process: [
    /\b(?:Bun\.spawn(?:Sync)?|child_process|execDuplex|LocalProvider|startOwnedLocal|runCommand)\b/i,
    /\b(?:\.exited|spawnSync|spawn)\s*\(/i,
  ],
  network: [
    /\b(?:startServer|startAsyncServer|Bun\.serve|WebSocket)\b/i,
    /(?<![.\w])fetch\s*\(/i,
  ],
  realtime: [
    /\b(?:setTimeout|setInterval|heartbeat|waitForWake|AbortSignal\.timeout|sleep)\b/i,
    /\b(?:eventStream|reader\.read)\b/i,
  ],
  "global-mock": [
    /\bglobalThis\.(?:fetch|window|document)\b/i,
    /\b(?:spyOn|mock)\s*\(/i,
    /\b(?:process\.env|Bun\.env)\s*=/i,
  ],
  "large-io": [
    /\b(?:writeBusinessTar|writeBusinessZip|createBusinessPackage|exportPack|importPack)\b/i,
    /new\s+Uint8Array\(\s*(?:8|128)\s*\*\s*1024/i,
    /Array\.from\(\{\s*length:\s*[0-9]{3,}/i,
  ],
};

export const testResourceCapacity: Readonly<Record<TestResourceLock, number>> = {
  "archive-io": 1,
  "child-process": 1,
  "process-isolated": 3,
  "file-sqlite": 2,
  loopback: 2,
  "wall-clock": 1,
  "global-mock": 1,
  "large-io": 1,
};

const tagLocks: Record<Exclude<TestResourceTag, "pure" | "external">, TestResourceLock[]> = {
  sqlite: ["file-sqlite"],
  archive: ["archive-io"],
  process: ["child-process"],
  "process-isolated": ["process-isolated"],
  network: ["loopback"],
  realtime: ["wall-clock"],
  "global-mock": ["global-mock"],
  "large-io": ["large-io"],
};

const lanePriority: Array<[TestExecutionLane, TestResourceTag]> = [
  ["global-mock", "global-mock"],
  ["archive-heavy", "archive"],
  ["archive-heavy", "large-io"],
  ["process-isolated", "process-isolated"],
  ["child-process", "process"],
  ["timed", "realtime"],
  ["file-sqlite", "sqlite"],
  ["loopback", "network"],
];

/**
 * Process-only tests with an explicit private temporary root. Keep this list
 * conservative. New entries require a source audit because a child process can
 * still share host state even when the test itself creates a temp directory.
 */
const processIsolatedPaths = new Set([
  "backend/tests/a2a-mailboxes.test.ts",
  "backend/tests/dynamic-map-literal.test.ts",
  "backend/tests/dynamic-map.test.ts",
  "backend/tests/dynamic-plan.test.ts",
  "backend/tests/dynamic-subline.test.ts",
  "backend/tests/dynamic-switch.test.ts",
  "backend/tests/dynamic-until.test.ts",
  "backend/tests/operator-tools.test.ts",
  "backend/tests/admit-runtime.test.ts",
  "backend/tests/legacy-contract.test.ts",
  "backend/tests/legacy-gate.test.ts",
  "backend/tests/legacy-scheduler.test.ts",
]);

function normalizePath(path: string): string {
  return path.replaceAll("\\", "/").replace(/^\.\//, "");
}

function staticWeight(path: string, tags: readonly TestResourceTag[]): number {
  const normalized = normalizePath(path);
  if (normalized.endsWith("/harness-matrix.test.ts")) return 100;
  if (normalized.endsWith("/backup.test.ts")) return 80;
  if (normalized.endsWith("/m17-witness.test.ts")) return 45;
  if (normalized.endsWith("/objective-authority.test.ts")) return 35;
  if (normalized.endsWith("/changesets.test.ts")) return 30;
  if (normalized.endsWith("/foreman.test.ts")) return 25;
  if (normalized.endsWith("/business-package.test.ts") || normalized.endsWith("/business-package-bundle.test.ts") || normalized.endsWith("/business-package-web.test.ts")) return 18;
  if (normalized.endsWith("/business-runtime.test.ts")) return 15;
  if (normalized.includes("/legacy-")) return 8;
  if (tags.includes("archive") || tags.includes("large-io")) return 8;
  if (tags.includes("process") || tags.includes("realtime")) return 6;
  if (tags.includes("sqlite") || tags.includes("network")) return 4;
  return 1;
}

/** Classify one test source without reading from disk. */
export function classifyTestSource(
  path: string,
  source = "",
  externalOrOptions: boolean | TestManifestOverride & { external?: boolean } = false,
  override?: TestManifestOverride,
): TestManifestEntry {
  const options = typeof externalOrOptions === "boolean" ? { external: externalOrOptions, override } : { external: externalOrOptions.external, override: externalOrOptions };
  const normalized = normalizePath(path);
  const effectiveOverride = options.override;
  const text = `${normalized}\n${source}`;
  const tags: TestResourceTag[] = [];
  if (options.external || externalMarker.test(source)) tags.push("external");
  for (const tag of Object.keys(sourcePatterns) as Array<InferredTestResourceTag>) {
    const input = tag === "archive" || tag === "realtime" || tag === "large-io" ? source : text;
    if (sourcePatterns[tag].some(pattern => pattern.test(input))) tags.push(tag);
  }
  if (tags.length === (tags.includes("external") ? 1 : 0)) tags.push("pure");

  const isolatedProcess = !effectiveOverride?.tags
    && !effectiveOverride?.locks
    && !effectiveOverride?.lane
    && tags.length === 1
    && tags[0] === "process"
    && processIsolatedPaths.has(normalized);
  const derivedTags = isolatedProcess ? ["process-isolated" as const] : tags;
  const selectedTags = effectiveOverride?.tags
    ? [...new Set([...effectiveOverride.tags, ...(tags.includes("external") ? ["external" as const] : [])])]
    : derivedTags;
  const locks = [...new Set(effectiveOverride?.locks ?? selectedTags.flatMap(tag => tagLocks[tag as keyof typeof tagLocks] ?? []))];
  const capacity = effectiveOverride?.capacity !== undefined
    ? Math.max(1, Math.trunc(effectiveOverride.capacity))
    : locks.length ? Math.min(...locks.map(lock => testResourceCapacity[lock])) : 8;
  const lane = effectiveOverride?.lane ?? lanePriority.find(([, tag]) => selectedTags.includes(tag))?.[0] ?? "fast";
  const weight = effectiveOverride?.weight === undefined ? staticWeight(normalized, selectedTags) : Math.max(1, Math.trunc(effectiveOverride.weight));
  return { path: normalized, tags: selectedTags, locks, lane, pool: lane, capacity, weight };
}

/** Classify a set of files while preserving the input order. */
export function classifyTestFiles(files: readonly TestManifestInput[]): TestManifestEntry[] {
  return files.map(file => classifyTestSource(file.path, file.source ?? "", file.external ?? false, file.override));
}

/** Read and classify repository files. Paths may be absolute or relative to root. */
export function loadTestManifest(root: string, files: readonly string[]): TestManifestEntry[] {
  return files.map(file => {
    const absolute = file.startsWith("./") ? file.slice(2) : file;
    const path = absolute.startsWith(root) ? relative(root, absolute) : absolute;
    return classifyTestSource(path, readFileSync(file, "utf8"));
  });
}

