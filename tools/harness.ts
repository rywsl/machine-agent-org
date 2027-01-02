import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { API } from "../frontend/typescript-api";
import { runMrlConformance } from "./mrl-conformance";
import { exactBunTestPath } from "./acceptance-paths";
import { acceptanceProblems, acceptanceRoots, activePolicyProblems, inspectSpecifications, parseAcceptanceReport } from "./spec-consistency";
import { listFiles } from "../backend/mrl/factory/paths";
import { misplacedExternalAcceptanceMarkers, unmarkedExternalCommandTests } from "./external-acceptance-paths";
import { withoutExternalTestEnvironment } from "./test-environment";
import { nativeGitPolicyProblems } from "./native-git-policy";
import { classifyTestSource, type TestExecutionLane, type TestManifestEntry } from "./test-manifest";
import { assertExactShardCoverage, runLockAwareShards } from "./test-scheduler";
import { acceptsAcceptanceProfile, type AcceptanceProfile } from "./acceptance-profile";
import { testTimeoutArg } from "./test-timeout";

const root = fileURLToPath(new URL("..", import.meta.url));
const decoder = new TextDecoder();

function run(label: string, argv: string[], quiet = false): void {
  const output = quiet ? "pipe" : "inherit";
  const result = Bun.spawnSync(argv, {
    cwd: root,
    stdout: output,
    stderr: output,
    ...(process.platform === "win32" ? { windowsHide: true } : {}),
  });
  if (quiet && result.exitCode !== 0) {
    process.stdout.write(decoder.decode(result.stdout));
    process.stderr.write(decoder.decode(result.stderr));
  }
  if (result.exitCode !== 0) throw new Error(`${label} exit=${result.exitCode}`);
}

async function runAsync(label: string, argv: string[], quiet = false): Promise<void> {
  const output = quiet ? "pipe" : "inherit";
  const child = Bun.spawn(argv, {
    cwd: root,
    stdout: output,
    stderr: output,
    ...(process.platform === "win32" ? { windowsHide: true } : {}),
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    quiet ? new Response(child.stdout).text() : Promise.resolve(""),
    quiet ? new Response(child.stderr).text() : Promise.resolve(""),
  ]);
  if (exitCode !== 0) {
    if (quiet) {
      process.stdout.write(stdout);
      process.stderr.write(stderr);
    }
    throw new Error(`${label} exit=${exitCode}`);
  }
}

async function runParallelStages(stages: Array<{ label: string; run: () => Promise<void> }>): Promise<void> {
  const results = await Promise.allSettled(stages.map(stage => Promise.resolve().then(stage.run)));
  const failures = results.flatMap((result, index) => result.status === "rejected"
    ? [`${stages[index].label}: ${result.reason instanceof Error ? result.reason.message : String(result.reason)}`]
    : []);
  if (failures.length) throw new Error(failures.join("\n"));
}

function reportProblems(problems: string[]): void {
  if (problems.length) throw new Error(problems.join("\n"));
}

type AcceptanceFile = {
  absolutePath: string;
  bunPath: string;
  manifest: TestManifestEntry;
};

type AcceptanceShard = {
  files: AcceptanceFile[];
  lane: TestExecutionLane;
  locks: string[];
};

type AcceptanceShardResult = AcceptanceShard & {
  count: number;
  durationMs: number;
};

function acceptanceFiles(root: string): AcceptanceFile[] {
  return acceptanceRoots.flatMap((directory) => listFiles(join(root, directory)))
    .filter((file) => file.endsWith(".test.ts"))
    .filter((file) => !/^\/\/\s*@external-acceptance-file\b/m.test(readFileSync(file, "utf8")))
    .map((file) => ({
      absolutePath: file,
      bunPath: exactBunTestPath(root, file, acceptanceRoots),
      manifest: classifyTestSource(relative(root, file).replaceAll("\\", "/"), readFileSync(file, "utf8")),
    }))
    .sort((left, right) => left.bunPath.localeCompare(right.bunPath));
}

function workerCount(): number {
  // The scheduler limits archive, process, clock and file-backed SQLite lanes
  // independently. This value primarily controls the fast and bounded lanes.
  const defaultWorkers = 4;
  const configured = Number.parseInt(process.env.MAO_VERIFY_WORKERS ?? String(defaultWorkers), 10);
  return Number.isFinite(configured) ? Math.max(1, Math.min(15, configured)) : defaultWorkers;
}

function laneCapacity(lane: TestExecutionLane, workers: number): number {
  if (lane === "fast") return workers;
  if (lane === "process-isolated") return Math.min(3, workers);
  if (lane === "file-sqlite" || lane === "loopback") return Math.min(2, workers);
  return 1;
}

function splitAcceptanceFiles(files: AcceptanceFile[], count: number): AcceptanceFile[][] {
  const shards = Array.from({ length: Math.min(count, files.length) }, () => [] as AcceptanceFile[]);
  const weights = shards.map(() => 0);
  const ordered = [...files].sort((left, right) => right.manifest.weight - left.manifest.weight);
  for (const file of ordered) {
    let target = 0;
    for (let index = 1; index < weights.length; index += 1) {
      if (weights[index] < weights[target]) target = index;
    }
    shards[target].push(file);
    weights[target] += file.manifest.weight;
  }
  return shards.filter((shard) => shard.length > 0);
}

function acceptanceShards(files: AcceptanceFile[], workers: number): AcceptanceShard[] {
  const byLane = new Map<TestExecutionLane, AcceptanceFile[]>();
  for (const file of files) {
    const group = byLane.get(file.manifest.lane) ?? [];
    group.push(file);
    byLane.set(file.manifest.lane, group);
  }
  const shards: AcceptanceShard[] = [];
  for (const [lane, entries] of byLane) {
    for (const shard of splitAcceptanceFiles(entries, laneCapacity(lane, workers))) {
      shards.push({
        files: shard,
        lane,
        locks: [...new Set(shard.flatMap(file => file.manifest.locks))].sort(),
      });
    }
  }
  return shards;
}

function profileAcceptanceFile(file: AcceptanceFile, profile: AcceptanceProfile): boolean {
  return acceptsAcceptanceProfile(file.manifest, profile);
}

async function runAcceptanceShard(shard: AcceptanceShard, report: string, json: boolean, index: number, env: NodeJS.ProcessEnv): Promise<AcceptanceShardResult> {
  const started = performance.now();
  const args = [
    process.execPath,
    "test",
    "--preload",
    join(root, "tools/test-windows.ts"),
    // Acceptance files are selected explicitly above. Ignore generated output
    // copies so stale evidence cannot be discovered as a second test source.
    "--path-ignore-patterns=output/**",
    // Leave room for concurrent archive and restore I/O. Explicit test timeouts still take precedence.
    testTimeoutArg(),
    // Keep files within one shard serial. Bun's default file-level
    // concurrency lets process-wide mocks and shared host resources race.
    // Shards still run in parallel as separate processes.
    "--max-concurrency=1",
    "--reporter=junit",
    `--reporter-outfile=${report}`,
    // The ./ prefix makes Bun run these exact files instead of treating bare paths as filename filters.
    ...shard.files.map(file => file.bunPath),
  ];
  const quiet = json;
  const shardEnv = {
    ...env,
    MAO_TEST_LANE: shard.lane,
    MAO_TEST_LOCKS: shard.locks.join(","),
  };
  const child = Bun.spawn(args, {
    cwd: root,
    env: shardEnv,
    stdout: quiet ? "pipe" : "inherit",
    stderr: quiet ? "pipe" : "inherit",
    ...(process.platform === "win32" ? { windowsHide: true } : {}),
  });
  const stdout = quiet ? new Response(child.stdout).text() : Promise.resolve("");
  const stderr = quiet ? new Response(child.stderr).text() : Promise.resolve("");
  const [exitCode, [out, err]] = await Promise.all([child.exited, Promise.all([stdout, stderr])]);
  if (exitCode !== 0 && quiet) {
    process.stdout.write(out);
    process.stderr.write(err);
  }
  if (exitCode !== 0) throw new Error(`Bun 验收分片 ${index + 1} (${shard.lane}) exit=${exitCode}`);
  return { ...shard, count: shard.files.length, durationMs: Math.round(performance.now() - started) };
}

async function acceptance(spec: Awaited<ReturnType<typeof inspectSpecifications>>, json: boolean, profile: AcceptanceProfile = "full") {
  const directory = mkdtempSync(join(tmpdir(), "mao-acceptance-"));
  try {
    const isolatedEnv = withoutExternalTestEnvironment(process.env);
    const env = isolatedEnv;
    // The default unit and acceptance suite is self-contained. Browser,
    // CrossDesk, Git, database-server and other host integrations are registered
    // separately and never enter these shards.
    const allFiles = acceptanceFiles(root);
    const fast = profile === "fast";
    const files = allFiles.filter(file => profileAcceptanceFile(file, profile));
    if (files.length === 0) throw new Error("快速验收没有匹配到任何 manifest 文件");
    const acceptanceSpec = fast
      ? {
        mappedFiles: new Set(files.map(file => file.manifest.path)),
        bindings: { cases: spec.bindings.cases.filter(item => files.some(file => file.manifest.path === item.file)) },
        optionalCases: spec.optionalCases,
      }
      : spec;
    const workers = workerCount();
    const shards = acceptanceShards(files, workers);
    const reports = shards.map((_, index) => join(directory, `bun-${index + 1}.junit.xml`));
    const schedulerShards = shards.map((shard, index) => ({
      id: index.toString().padStart(4, "0"),
      entries: shard.files.map(file => file.manifest),
      locks: shard.locks,
    }));
    assertExactShardCoverage(schedulerShards, files.map(file => file.manifest));
    const scheduledResults = await runLockAwareShards(
      schedulerShards,
      current => {
        const index = Number.parseInt(current.id, 10);
        return runAcceptanceShard(shards[index], reports[index], json, index, env);
      },
      { workers },
    );
    const shardResults: PromiseSettledResult<AcceptanceShardResult>[] = scheduledResults.map(result => result.status === "fulfilled"
      ? { status: "fulfilled", value: result.value! }
      : { status: "rejected", reason: result.reason });
    const shardFailure = shardResults.find((result): result is PromiseRejectedResult => result.status === "rejected");
    if (shardFailure) throw shardFailure.reason;
    const cases = reports.flatMap((report) => parseAcceptanceReport(root, readFileSync(report, "utf8")));
    reportProblems(acceptanceProblems(acceptanceSpec, cases));
    if (!json) {
      const results = shardResults
        .filter((result): result is PromiseFulfilledResult<AcceptanceShardResult> => result.status === "fulfilled")
        .map(result => result.value)
        .sort((left, right) => right.durationMs - left.durationMs);
      const summary = results.map(result => `${result.lane}:${result.count} files/${result.durationMs}ms/locks=${result.locks.join("+") || "none"}`).join("; ");
      const profile = fast ? "快速验收" : "Bun 验收";
      console.error(`✔ ${profile}全部通过（${cases.length} 项、${files.length} 个文件、${shards.length} 个资源分片）`);
      console.error(`验收调度 ${summary}`);
    }
    return cases.length;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function verifyMrl(spec: Awaited<ReturnType<typeof inspectSpecifications>>) {
  const mrl = runMrlConformance(root, spec.kernelCodes);
  const unwitnessedRules = spec.diagnosticRules.filter((rule) => !mrl.coveredRules[rule.file + ":" + rule.line]);
  return { mrl, unwitnessedRules };
}

function checkBackendTypes(json: boolean): Promise<void> {
  return runAsync("后端 TypeScript", [process.execPath, "--bun", "run", "--cwd", "frontend", "tsc", "--noEmit", "-p", "../backend/tsconfig.json", "--pretty", "false"], json);
}

function verifyParity(spec: Awaited<ReturnType<typeof inspectSpecifications>>, caseCount: number, json: boolean): number {
  const { mrl, unwitnessedRules } = verifyMrl(spec);
  const checks = {
    mrl,
    kernelRulesWithoutExecutionEvidence: unwitnessedRules,
    policyMigrationRemaining: [],
    activeAcceptance: { files: spec.mappedFiles.size, passed: caseCount },
  };
  if (json) {
    console.log(JSON.stringify(checks, null, 2));
  } else {
    const total = Object.values(mrl.counts).reduce((sum, count) => sum + count, 0);
    const passed = Object.values(mrl.passed).reduce((sum, count) => sum + count, 0);
    console.error(`MRL ${passed}/${total} 项通过，${mrl.unverifiedCodes.length} 个诊断码缺少通过的覆盖用例，${checks.kernelRulesWithoutExecutionEvidence.length} 条内核规则尚无触发证据`);
  }
  return mrl.failures.length || mrl.unverifiedCodes.length
    || checks.kernelRulesWithoutExecutionEvidence.length || checks.policyMigrationRemaining.length ? 1 : 0;
}

async function checkPolicies(docsOnly: boolean) {
  await using api = new API();
  const spec = await inspectSpecifications(api, root);
  reportProblems([
    ...spec.problems,
    ...misplacedExternalAcceptanceMarkers(root).map(file => `外部验收标记位于非验收目录 ${file}`),
    ...unmarkedExternalCommandTests(root).map(file => `默认验收包含未标记的外部命令 ${file}`),
    ...await nativeGitPolicyProblems(root, api),
    ...(docsOnly ? [] : await activePolicyProblems(api, root)),
  ]);
  return spec;
}

async function main(): Promise<number> {
  const [command = "verify", ...args] = Bun.argv.slice(2);
  const json = args.length === 1 && args[0] === "--json";
  if (!["docs", "acceptance", "acceptance-fast", "verify", "parity"].includes(command) || (args.length > 0 && (command !== "parity" || !json))) {
    console.error("bun run tools/harness.ts <docs|acceptance|acceptance-fast|verify|parity [--json]>");
    return 2;
  }
  const spec = await checkPolicies(command === "docs");
  if (!json) console.error(`✔ 活动规范一致性（${spec.componentSpecs} 个组件、${spec.mappedFiles.size} 个验收文件、${spec.bindings.implementations.length} 个实现绑定、${spec.bindings.cases.length} 个用例绑定）`);
  if (command === "docs") return 0;
  const caseCount = await acceptance(spec, json, command === "acceptance-fast" ? "fast" : "full");
  if (command === "parity") {
    await checkBackendTypes(json);
    return verifyParity(spec, caseCount, json);
  }
  if (command === "verify") {
    await runParallelStages([
      {
        label: "空 PATH Git 验收",
        run: () => runAsync("空 PATH Git 验收", [process.execPath, "--no-env-file", "--no-install", "tools/verify-native-git-free.ts"], true),
      },
      {
        label: "工具与代码策略回归",
        run: () => runAsync("工具与代码策略回归", [process.execPath, "test", "--preload", join(root, "tools/test-windows.ts"), "./tools/"]),
      },
      {
        label: "MRL 一致性",
        run: async () => {
          const { mrl, unwitnessedRules } = verifyMrl(spec);
          reportProblems([
            ...mrl.failures.map(({ name, reason }) => name + " " + reason),
            ...mrl.unverifiedCodes.map((code) => "诊断码缺少通过的用例 " + code),
            ...unwitnessedRules.map(({ file, line }) => `内核诊断规则缺少触发证据 ${file}:${line}`),
          ]);
          const count = Object.values(mrl.passed).reduce((sum, value) => sum + value, 0);
          console.error(`✔ MRL 一致性（${count} 项，${spec.diagnosticRules.length} 条内核诊断规则有触发证据）`);
        },
      },
    ]);

    await runParallelStages([
      {
        label: "后端 TypeScript",
        run: () => checkBackendTypes(json),
      },
      {
        label: "Web 回归",
        run: () => runAsync("Web 回归", [process.execPath, "test", "--preload", join(root, "tools/test-windows.ts"), testTimeoutArg(), "./frontend/tests/"]),
      },
      {
        label: "Web TypeScript",
        run: () => runAsync("Web TypeScript", [process.execPath, "--bun", "run", "--cwd", "frontend", "check"]),
      },
      {
        label: "Interactive interface TypeScript",
        run: () => runAsync("Interactive interface TypeScript", [process.execPath, "--bun", "run", "--cwd", "apps/interactive-interface", "check"]),
      },
    ]);

    await runParallelStages([
      {
        label: "Web 发布构建",
        run: () => runAsync("Web 发布构建", [process.execPath, "--bun", "run", "--cwd", "frontend", "build"], json),
      },
      {
        label: "Interactive interface 发布构建",
        run: () => runAsync("Interactive interface 发布构建", [process.execPath, "--bun", "run", "--cwd", "apps/interactive-interface", "build"], json),
      },
    ]);
    console.error("✔ 后端与 Web TypeScript");
    console.error("活动验收、MRL、后端和 Web 校验均已完成");
  }
  return 0;
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
