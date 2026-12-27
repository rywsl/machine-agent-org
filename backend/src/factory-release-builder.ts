import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { createBackup, restoreBackup, verifyBackup } from "./backup";
import { digestBytes, digestFileSync, SystemClock, type Clock } from "./legacy/foundation";
import { readConstitutionAuthority } from "./constitution-authority";
import { releaseManifest, revisionPattern, type ReleaseRegistration } from "./factory-releases";
import { candidatePath } from "./factory-source-candidates";
import { GitRepository } from "./git-core/repository";
import { isValidRefName } from "./git-core/types";
import { nativeHelper, runtimePath } from "./release-runtime";

export type SourceReleaseRegistration = ReleaseRegistration & {
  repository: string;
  podman: string;
  image: string;
  slots: string;
  factoryRoot: string;
  checkpoints: string;
  revisionProbe: string;
  readinessProbe: string;
  businessProbe: string;
  businessField: string;
  businessValue: string;
  sourceRef?: string;
  approvals?: string;
  allowForeman?: boolean;
  candidateRepository?: string;
  candidatePaths?: string[];
  candidateNonDataPaths?: string[];
};

const imagePattern = /^(?:sha256:[a-f0-9]{64}|[a-zA-Z0-9._:/-]+@sha256:[a-f0-9]{64})$/;
const sourceRefPattern = /^refs\/(?:heads|remotes)\/[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const gitRepository = (root: string) => new GitRepository(existsSync(join(root, ".git")) ? join(root, ".git") : root);

export function validateSourceRelease(reg: SourceReleaseRegistration) {
  const protectedPaths = [reg.inventory, reg.authority, reg.repository, reg.slots, reg.factoryRoot, reg.checkpoints,
    ...(reg.approvals ? [reg.approvals] : []), ...(reg.candidateRepository ? [reg.candidateRepository] : [])];
  if (Object.hasOwn(reg, "git") || ![...protectedPaths, reg.podman].every(path => typeof path === "string" && isAbsolute(path)) || nativeHelper.test(reg.podman)
      || (!reg.approvals && !reg.sourceRef) || (reg.sourceRef && (!sourceRefPattern.test(reg.sourceRef) || !isValidRefName(reg.sourceRef)))
      || (reg.allowForeman !== undefined && typeof reg.allowForeman !== "boolean")
      || (reg.candidateRepository && (!Array.isArray(reg.candidatePaths) || !reg.candidatePaths.length
        || reg.candidatePaths.some(path => typeof path !== "string" || !candidatePath(path))
        || (reg.candidateNonDataPaths !== undefined && (!Array.isArray(reg.candidateNonDataPaths)
          || reg.candidateNonDataPaths.some(path => typeof path !== "string" || !candidatePath(path))))))
      || !imagePattern.test(reg.image) || !reg.businessField || typeof reg.businessValue !== "string") throw new Error("source-release-registration-invalid");
  const roots = protectedPaths.map(path => realpathSync(path));
  for (const root of roots) for (const other of roots.filter(path => path !== root)) {
    const path = relative(root, other);
    if (!isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep)) throw new Error("source-release-path-overlap");
  }
  if (new Set(roots).size !== protectedPaths.length) throw new Error("source-release-path-overlap");
  return reg;
}

async function command(executable: string, args: string[], cwd: string, timeout: number) {
  const child = Bun.spawn([executable, ...args], {windowsHide: true,  cwd, stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout });
  const [status, output] = await Promise.all([child.exited, new Response(child.stdout).text()]);
  if (status !== 0) throw new Error("source-release-command-failed-" + status);
  return output.trim();
}

function sourceApproval(reg: SourceReleaseRegistration, revision: string) {
  const approval = reg.approvals && join(realpathSync(reg.approvals), revision + ".json");
  if (approval && existsSync(approval)) {
    if (!lstatSync(approval).isFile() || realpathSync(approval) !== approval) throw new Error("source-release-approval-invalid");
    const decision = JSON.parse(readFileSync(approval, "utf8"));
    if (decision.revision !== revision || decision.allowed !== true || decision.rollbackCompatible !== true) throw new Error("source-release-approval-refused");
    return { source: "protected-approval" };
  }
}

async function authorizeSource(reg: SourceReleaseRegistration, revision: string) {
  if (reg.sourceRef && await registeredCandidate(reg) === revision) {
    return { source: reg.sourceRef };
  }
  throw new Error("source-release-approval-required");
}

export async function registeredCandidate(reg: SourceReleaseRegistration) {
  if (!reg.sourceRef) return;
  try {
    return await gitRepository(reg.repository).resolve(reg.sourceRef, "commit");
  } catch { /* The registered source ref is absent or malformed. */ }
}

const dataLayer = /(?:^|\/)(?:migrations?|schema|storage[^/]*|sqlite|async-db|db|sql|state-database|backup|platform-backup|providers)(?:\.[^/]+|\/|$)/i;

async function authorizeCandidate(reg: SourceReleaseRegistration, revision: string, expected?: string) {
  const repository = reg.candidateRepository;
  if (!repository || !expected || !reg.candidateNonDataPaths?.length) return;
  const git = gitRepository(repository);
  const refs = await git.refs.list("refs/candidates");
  if (![...refs.values()].includes(revision)) return;
  const commit = await git.readCommit(revision);
  if (commit.parents.length !== 1 || commit.parents[0] !== expected) throw new Error("candidate-base-changed");
  const paths = (await git.diffTree(expected, revision)).map(change => change.path);
  if (!paths.length || paths.some(path => !candidatePath(path) || dataLayer.test(path) || /(?:^|\/)tests?\/|\.test\.|^spec\//.test(path)
    || !reg.candidateNonDataPaths!.some(prefix => path === prefix || path.startsWith(prefix + "/")))) {
    throw new Error("candidate-compatibility-receipt-required");
  }
  return { source: "registered-source-workspace", repository };
}

// The isolated build and the sealed slot must carry the same runtime source trees.
const runtimeTrees = ["deploy", "spec", "tools", "shared", "prompts", "skills"] as const;
const compile = [
  "set -eu",
  "mkdir /tmp/mao-source",
  "tar -xf /input/source.tar -C /tmp/mao-source",
  "cd /tmp/mao-source",
  "cp -R /opt/mao-release-cache /tmp/mao-install-cache",
  "BUN_INSTALL_CACHE_DIR=/tmp/mao-install-cache bun install --frozen-lockfile --ignore-scripts",
  "bun run verify:bun",
  "bun run build:web",
  "mkdir -p /tmp/mao-runtime/frontend /tmp/mao-runtime/apps/interactive-interface",
  "cp package.json bun.lock /tmp/mao-runtime/",
  "cp frontend/package.json /tmp/mao-runtime/frontend/",
  "cp apps/interactive-interface/package.json /tmp/mao-runtime/apps/interactive-interface/",
  "(cd /tmp/mao-runtime && BUN_INSTALL_CACHE_DIR=/tmp/mao-install-cache bun install --frozen-lockfile --ignore-scripts --production --linker hoisted --filter machine-agent-org-ui)",
  "bun --no-env-file --no-install tools/stage-control-plane.ts /tmp/mao-runtime /output",
  // Resolve the candidate's own imports and skill mirrors before leaving the container.
  "cd /output",
  "bun --no-env-file --no-install tools/prompt-index.ts --check",
  "bun --no-env-file --no-install backend/src/cli.ts --help >/dev/null",
].join("\n");

// Check the actual candidate before publication. Existing release inventories
// must remain readable so a rollback can still select the prior revision.
export function checkBunReleaseArtifacts(files: readonly { path: string }[]) {
  const paths = new Set(files.map(file => file.path));
  for (const path of paths) {
    if (/(?:^|\/)node(?:js)?(?:\.exe)?$/i.test(path)) throw new Error("source-release-node-runtime: " + path);
    if (nativeHelper.test(path)) throw new Error("source-release-native-helper: " + path);
    if (!runtimePath(path)) throw new Error("source-release-development-file: " + path);
  }
  for (const name of ["native-release.ts", "container-launchers.mjs", "zcode-bun.mjs",
    "deepseek-bun.mjs", "deepseek-ptc.mjs", "deepseek-ptc-types.mjs"]) {
    if (!paths.has("deploy/harness/" + name)) throw new Error("source-release-harness-entry-missing: " + name);
  }
  for (const path of ["shared/locales.ts", "shared/api-messages.ts", "backend/src/prompt-resources.ts", "prompts/manifest.yaml",
    "skills/mao-factory/SKILL.md", "skills/mao-foreman/SKILL.md", "skills/mao-operator/SKILL.md"]) {
    if (!paths.has(path)) throw new Error("source-release-resource-missing: " + path);
  }
}

export function stageArtifacts(input: string, output: string, dependencies = input) {
  const files: Array<{ path: string; digest: string }> = [];
  let bytes = 0;
  function copy(path: string) {
    const source = join(path === "node_modules" || path.startsWith("node_modules/") ? dependencies : input, path);
    const stat = lstatSync(source);
    if (stat.isFile() && nativeHelper.test(path)) throw new Error("source-release-native-helper: " + path);
    if (!runtimePath(path)) return;
    if (stat.isSymbolicLink() || (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1))
      || realpathSync(source) !== source) throw new Error("source-release-artifact-invalid");
    const target = join(output, path);
    if (stat.isDirectory()) {
      mkdirSync(target);
      for (const name of readdirSync(source).sort()) {
        if (!/^[A-Za-z0-9._@+-]+$/.test(name)) throw new Error("source-release-artifact-invalid");
        copy(path + "/" + name);
      }
      return;
    }
    bytes += stat.size;
    if (files.length >= 20_000 || bytes > 1024 ** 3) throw new Error("source-release-artifact-limit");
    copyFileSync(source, target, constants.COPYFILE_EXCL);
    files.push({ path, digest: digestFileSync(target) });
  }
  mkdirSync(join(output, "frontend"));
  for (const path of ["backend", ...runtimeTrees, "node_modules", "package.json", "bun.lock"]) copy(path);
  copy("frontend/dist");
  checkBunReleaseArtifacts(files);
  return files;
}

export async function prepareSourceRelease(reg: SourceReleaseRegistration, revision: string, anchorVersion: number, clock: Clock = new SystemClock(),
  expected?: string, runContainer: typeof command = command) {
  if (!revisionPattern.test(revision)) throw new Error("source-release-commit-invalid");
  const authority = readConstitutionAuthority(reg.authority, anchorVersion);
  const approval = sourceApproval(reg, revision);
  const checkpoint = join(reg.checkpoints, revision + "-" + process.pid + "-" + clock.now().getTime());
  const captureCheckpoint = async () => {
    await createBackup({ root: reg.factoryRoot, by: "host-release" }, checkpoint);
    if (!(await verifyBackup(checkpoint)).ok) throw new Error("release-checkpoint-invalid");
    const scratch = mkdtempSync(join(reg.checkpoints, ".restore-"));
    try { await restoreBackup(checkpoint, join(scratch, "factory")); }
    finally { rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
    readConstitutionAuthority(reg.authority, authority.entries.length);
  };
  try {
    const saved = releaseManifest(reg, revision);
    await captureCheckpoint();
    return { ...saved, checkpoint };
  } catch (error) {
    if (!(error instanceof Error) || error.message !== "release-attestation-missing") throw error;
  }
  const localCandidate = approval ? undefined : await authorizeCandidate(reg, revision, expected);
  const verification = approval ?? localCandidate ?? await authorizeSource(reg, revision);
  if (await runContainer(reg.podman, ["info", "--format", "{{.Host.Security.Rootless}}"], reg.repository, 15_000) !== "true") {
    throw new Error("source-release-rootless-container-required");
  }
  const request = mkdtempSync(join(reg.slots, ".build-"));
  const output = join(request, "output");
  const staged = join(request, "sealed");
  const directory = join(reg.slots, revision);
  mkdirSync(output, { mode: 0o777 });
  mkdirSync(staged, { mode: 0o750 });
  try {
    const source = join(request, "source.tar");
    const resolveCommit = async (repository: string) => gitRepository(repository).resolve(revision + "^{commit}");
    let repository = localCandidate?.repository ?? reg.repository;
    let object = await resolveCommit(repository).catch(() => "");
    if (!object && approval && reg.candidateRepository) {
      repository = reg.candidateRepository;
      object = await resolveCommit(repository);
    }
    if (object !== revision) throw new Error("source-release-commit-mismatch");
    const archive = await gitRepository(repository).archive(object, { symlink: "reject", gitlink: "reject" });
    writeFileSync(source, archive, { mode: 0o600, flag: "wx" });
    await runContainer(reg.podman, ["run", "--rm", "--pull=never", "--network=none", "--cap-drop=all", "--security-opt=no-new-privileges",
      "--read-only", "--pids-limit=512", "--tmpfs=/tmp:rw,exec,size=8g",
      "--mount", `type=bind,source=${source},destination=/input/source.tar,ro`,
      "--mount", `type=bind,source=${output},destination=/output`,
      "--entrypoint", "/bin/sh", reg.image, "-c", compile], reg.repository, 1_800_000);
    const files = stageArtifacts(realpathSync(output), staged);
    await captureCheckpoint();
    // Publication must still have the original authorization after the isolated build.
    const currentApproval = sourceApproval(reg, revision);
    if (approval && !currentApproval) throw new Error("source-release-approval-required");
    if (localCandidate) {
      if (!await authorizeCandidate(reg, revision, expected)) throw new Error("source-release-approval-required");
    } else if (!approval) await authorizeSource(reg, revision);
    renameSync(staged, directory);
    writeFileSync(join(reg.inventory, revision + ".json"), JSON.stringify({ revision, directory, checkpoint, files,
      verified: true, rollbackCompatible: true, authorityVersion: authority.entries.length,
      verification: { source: verification.source, archiveDigest: digestBytes(archive) } }), { encoding: "utf8", flag: "wx", mode: 0o640, flush: true });
    return releaseManifest(reg, revision);
  } finally { rmSync(request, { recursive: true, force: true }); }
}
