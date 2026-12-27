/** Only ship entrypoints used by operators and their local dependencies. */
export const runtimeTools = [
  "tools/start.ts",
  "tools/constitution-authority.ts",
  "tools/dsh-mcu-perception-mcp.ts",
  "tools/execution-node.ts",
  "tools/execution-update.ts",
  "tools/management-cutover.ts",
  "tools/management-inventory.ts",
  "tools/management-retention.ts",
  "tools/measure-control-plane.ts",
  "tools/prompt-index.ts",
];

/** Match executable names only, including platform-specific launcher suffixes. */
export const nativeHelper = /(?:^|[\\/])(?:git(?:-[\w-]+)?|ssh(?:-[\w-]+)?|scp|sftp|plink|tortoiseplink|gpg2?|gpg-agent)(?:\.(?:exe|bat|cmd|com|ps1|sh))?$/i;

export function runtimePath(path: string): boolean {
  if (path.startsWith("tools/")) return runtimeTools.includes(path);
  if (path.startsWith("backend/") && !/^backend\/(?:src|runtime|mrl)(?:\/|$)/.test(path)) return false;
  return !/(?:^|\/)(?:tests?|fixtures?|__tests__|__fixtures__|\.git)(?:\/|$)|\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(path);
}
