import { readFile } from "node:fs/promises";
import { readdir, stat } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { professorSkillContentDigest, type ImportedPstackFile, type PstackImport } from "./professor-skills";
import { canonicalBytes, digestBytes } from "./legacy/foundation";

const allowedRootFiles = new Set(["plugin.json", "README.md"]);
export const PROFESSOR_PSTACK_ROOT = "D:\\Desktop\\pstack-reference\\pstack" as const;
const allowedDirectories = new Set([".cursor-plugin", "agents", "automations", "docs", "skills"]);
const excludedSegments = new Set(["node_modules", ".git", "assets", "scripts"]);
const externalMarkers = [
  { marker: "cursor-team-kit", dependency: "cursor-team-kit" },
  { marker: "control-ui", dependency: "control-ui" },
  { marker: "control-cli", dependency: "control-cli" },
  { marker: "create-skill", dependency: "cursor-create-skill" },
  { marker: "Cursor automations", dependency: "cursor-automations" },
  { marker: "built-in `/autopilot`", dependency: "cursor-autopilot" },
];

function safeRelative(value: string): string {
  return value.split(sep).join("/");
}

function allowedPath(path: string): boolean {
  const normalized = safeRelative(path);
  const segments = normalized.split("/");
  if (!segments.length || segments.some(segment => !segment || segment === "." || segment === ".." || excludedSegments.has(segment))) return false;
  return segments.length === 1 ? allowedRootFiles.has(segments[0]) || allowedDirectories.has(segments[0]) : allowedDirectories.has(segments[0]);
}

function allowedFile(path: string): boolean {
  const normalized = safeRelative(path);
  if (!allowedPath(normalized)) return false;
  if (normalized === "plugin.json" || normalized === "README.md" || normalized === ".cursor-plugin/plugin.json") return true;
  if (normalized.startsWith("skills/") || normalized.startsWith("agents/") || normalized.startsWith("docs/") || normalized.startsWith("automations/")) {
    return /\.(?:md|json|ya?ml)$/i.test(normalized);
  }
  return false;
}

async function walk(root: string, current: string, output: string[], excluded: string[]): Promise<void> {
  const entries = await readdir(current, { withFileTypes: true });
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    const full = join(current, entry.name);
    const rel = safeRelative(relative(root, full));
    if (!allowedPath(rel) || !entry.isDirectory() && !allowedFile(rel)) {
      excluded.push(rel);
      if (entry.isDirectory()) continue;
      continue;
    }
    if (entry.isDirectory()) await walk(root, full, output, excluded);
    else if (entry.isFile()) output.push(rel);
  }
}

export async function importPstack(root: string): Promise<PstackImport> {
  const rootStat = await stat(root);
  if (!rootStat.isDirectory()) throw new Error("PSTACK_ROOT_INVALID");
  const paths: string[] = [];
  const excludedPaths: string[] = [];
  await walk(root, root, paths, excludedPaths);
  const files: ImportedPstackFile[] = [];
  const dependencySet = new Set<string>();
  for (const path of paths.sort()) {
    const content = await readFile(join(root, ...path.split("/")), "utf8");
    const digest = professorSkillContentDigest(content);
    files.push({ path, digest, size: Buffer.byteLength(content), content });
    for (const { marker, dependency } of externalMarkers) if (content.includes(marker)) dependencySet.add(dependency);
  }
  const plugin = files.find(file => file.path === "plugin.json");
  if (!plugin) throw new Error("PSTACK_PLUGIN_MANIFEST_MISSING");
  let manifest: Record<string, unknown>;
  try { manifest = JSON.parse(plugin.content) as Record<string, unknown>; } catch { throw new Error("PSTACK_PLUGIN_MANIFEST_INVALID"); }
  const pluginName = typeof manifest.name === "string" ? manifest.name : "";
  const pluginVersion = typeof manifest.version === "string" ? manifest.version : "";
  if (pluginName !== "pstack" || !pluginVersion) throw new Error("PSTACK_PLUGIN_MANIFEST_INVALID");
  const sourceDigest = digestBytes(canonicalBytes(files.map(file => [file.path, file.digest, file.size])));
  return { root, pluginName, pluginVersion, sourceDigest, files, externalDependencies: [...dependencySet].sort(), excludedPaths: [...new Set(excludedPaths)].sort() };
}

export type PstackSkillCandidate = {
  name: string;
  version: string;
  sourceRef: string;
  sourceDigest: string;
  content: string;
  scope: "platform";
};

export function pstackSkillCandidates(pack: PstackImport): PstackSkillCandidate[] {
  return pack.files.filter(file => /^skills\/[^/]+\/SKILL\.md$/i.test(file.path) || /^skills\/poteto-mode\/playbooks\/[^/]+\.md$/i.test(file.path))
    .map(file => ({
      name: file.path.replace(/^skills\//, "").replace(/\/SKILL\.md$/i, "").replace(/\.md$/i, "").replaceAll("/", "."),
      version: pack.pluginVersion,
      sourceRef: `${pack.root}#${file.path}`,
      sourceDigest: file.digest,
      content: file.content,
      scope: "platform" as const,
    }))
    .sort((left, right) => left.name.localeCompare(right.name));
}

export function pstackImportSummary(pack: PstackImport) {
  return { pluginName: pack.pluginName, pluginVersion: pack.pluginVersion, sourceDigest: pack.sourceDigest, fileCount: pack.files.length,
    skillFiles: pack.files.filter(file => file.path.startsWith("skills/") && file.path.endsWith("SKILL.md")).map(file => file.path),
    externalDependencies: pack.externalDependencies, excludedCount: pack.excludedPaths.length };
}
