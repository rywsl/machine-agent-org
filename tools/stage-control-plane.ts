import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stageArtifacts } from "../backend/src/factory-release-builder";

// The package manager may use cache hardlinks and launcher symlinks. Materialize
// them inside the isolated build before the host verifies the sealed tree.
export function stageControlPlane(source: string, production: string, output: string) {
  const modules = mkdtempSync(join(tmpdir(), "mao-production-"));
  try {
    cpSync(join(production, "node_modules"), join(modules, "node_modules"), { recursive: true, dereference: true });
    mkdirSync(output, { recursive: true });
    return stageArtifacts(realpathSync(source), realpathSync(output), realpathSync(modules));
  } finally { rmSync(modules, { recursive: true, force: true, maxRetries: 4 }); }
}

if (import.meta.main) {
  const [, , production, output] = process.argv;
  if (!production || !output || process.argv.length !== 4) throw new Error("Expected a production dependency root and a fresh output directory");
  const files = stageControlPlane(process.cwd(), production, output);
  console.log(JSON.stringify({ files: files.length }));
}
