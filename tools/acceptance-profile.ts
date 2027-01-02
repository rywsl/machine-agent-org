import type { TestManifestEntry } from "./test-manifest";

export type AcceptanceProfile = "full" | "fast";

// This matrix launches its own runtime workers and is intentionally kept in
// the full profile even though its source is otherwise pure-looking.
const fastExcludedPaths = new Set([
  "backend/tests/harness-matrix.test.ts",
  "backend/tests/admit-runtime.test.ts",
  "backend/tests/dynamic-map-literal.test.ts",
  "backend/tests/dynamic-map.test.ts",
  "backend/tests/dynamic-plan.test.ts",
  "backend/tests/dynamic-subline.test.ts",
  "backend/tests/dynamic-switch.test.ts",
  "backend/tests/dynamic-until.test.ts",
  "backend/tests/legacy-contract.test.ts",
  "backend/tests/legacy-gate.test.ts",
  "backend/tests/legacy-scheduler.test.ts",
]);

/** Select manifest entries for the requested local acceptance profile. */
export function acceptsAcceptanceProfile(entry: TestManifestEntry, profile: AcceptanceProfile): boolean {
  if (profile === "full") return true;
  if (fastExcludedPaths.has(entry.path)) return false;
  return entry.tags.includes("pure") || entry.tags.includes("process-isolated");
}
