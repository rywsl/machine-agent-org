import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { nativeGitPolicyProblems } from "./native-git-policy";
import { testCompiler } from "../frontend/tests/compiler";

const compiler = testCompiler();
// Render module names into the inert fixture source. The test runner's
// Windows process guard also checks literal imports in this test file.
const processModule = "child_process";
async function fixture(files: Record<string, string>, run: (problems: string[]) => void): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "mao-native-git-policy-"));
  try {
    for (const [name, source] of Object.entries(files)) {
      const file = join(root, name);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, source, "utf8");
    }
    run(await nativeGitPolicyProblems(root, compiler));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("reports native Git probes, process launches and credential environment injection", async () => {
  await fixture({
    "backend/src/git.ts": [
      'const path = Bun.which("git");',
      'const child = Bun.spawn(["git", "clone", url]);',
      'const ssh = Bun.spawn(["ssh", host]);',
      'const env = { GIT_SSH_COMMAND: "ssh -i key" };',
      'const manager = "credential.helper=manager";',
      'const executable = reg.git;',
      'const lfs = "git lfs install";',
    ].join("\n"),
  }, (problems) => {
    expect(problems).toEqual([
      "backend/src/git.ts:1 git-probe 生产代码禁止探测原生 Git",
      "backend/src/git.ts:2 git-spawn 生产代码禁止启动 Git 子进程",
      "backend/src/git.ts:2 git-command-string 生产代码禁止把 Git CLI 命令作为运行时实现",
      "backend/src/git.ts:3 ssh-spawn 生产代码禁止启动 SSH 子进程",
      "backend/src/git.ts:4 git-env 生产代码禁止通过 Git 环境变量注入外部凭据或工具",
      "backend/src/git.ts:5 credential-manager 生产代码禁止依赖 Git Credential Manager",
      "backend/src/git.ts:6 git-config-executable 生产配置禁止保存 Git 可执行文件路径",
      "backend/src/git.ts:7 git-command-string 生产代码禁止把 Git CLI 命令作为运行时实现",
    ]);
  });
});

test("reports deployment package dependencies and ignores tests or output copies", async () => {
  await fixture({
    "deploy/mao-foreman.Containerfile": "RUN apt-get install -y git git-lfs openssh-client",
    "backend/tests/fixture.test.ts": 'Bun.spawn(["git", "init"]);',
    "output/backend/src/copied.ts": 'Bun.which("git");',
    "backend/src/git-lfs.ts": 'const origin = "https://git-lfs.github.com/spec/v1";',
    "backend/src/git-metadata.ts": 'const status = { credentialProvider: "git-credential-manager" };',
  }, (problems) => {
    expect(problems).toEqual([
      "deploy/mao-foreman.Containerfile:1 git-package 生产镜像禁止把 Git、Git LFS 或 openssh-client 作为运行时依赖",
    ]);
  });
});

test("returns no problems for built-in TypeScript Git capability names", async () => {
  await fixture({
    "backend/src/git-core.ts": [
      'const engine = "typescript";',
      'const capability = "capability.git-core";',
      'const transport = "capability.git-http";',
    ].join("\n"),
  }, (problems) => expect(problems).toEqual([]));
});

function ruleLocations(problems: string[]) {
  return problems.map(problem => problem.split(" ").slice(0, 2).join(" "));
}

test("resolves multiline Bun calls, probes, argv objects and indirect local process wrappers", async () => {
  await fixture({
    "backend/runtime/start.ts": [
      'const { spawn: launch, which: find } = Bun;',
      'const program = "g" + "it";',
      'const cmd = [program, "-C", root, "status"] as const;',
      'launch(',
      '  { cmd, stdout: "pipe" },',
      ');',
      'const key = "spawnSync";',
      'const invoke = (arg: string[]) => Bun[key](arg);',
      'invoke(["/usr/bin/git-lfs", "env"]);',
      'const binary = process.platform === "win32" ? "C:\\\\Git\\\\bin\\\\SSH.EXE" : "ssh";',
      'find(binary);',
      'function relay(path: string) { Bun.spawn([path, "--version"]); }',
      'relay(binary);',
      'const probe = Bun.which.bind(Bun);',
      'probe("git-credential-manager-core");',
    ].join("\n"),
  }, problems => expect(ruleLocations(problems)).toEqual([
    "backend/runtime/start.ts:4 git-spawn",
    "backend/runtime/start.ts:8 git-spawn",
    "backend/runtime/start.ts:11 git-probe",
    "backend/runtime/start.ts:12 ssh-spawn",
    "backend/runtime/start.ts:15 git-probe",
  ]));
});

test("detects child_process aliases, shell commands and local helper programs", async () => {
  await fixture({
    "backend/src/runtime.mjs": [
      `import { execFileSync as start, exec as shell } from "node:${processModule}";`,
      `import * as cp from "${processModule}";`,
      `const {spawn: child} = require("node:${processModule}");`,
      'const helper = "/bin/git-credential-osxkeychain";',
      'start(helper, ["get"]);',
      'child("git-upload-pack", [remote]);',
      'const call = cp.spawnSync;',
      'call("ssh-add", ["-L"]);',
      'shell("echo start && /usr/bin/git -C repo log");',
      'Bun.spawn(["sh", "-c", "exec /bin/ssh host"]);',
      'const agent = "ssh-agent";',
      'await Bun.$`${agent} -s`;',
      `const run = (await import("node:${processModule}")).execFile;`,
      'run("Git.exe", ["config"]);',
      'cp.exec("/bin/ssh-keyscan host");',
      `require("${processModule}").exec("/usr/bin/git-lfs env");`,
      'cp.spawn("gpg2", ["--verify", path]);',
    ].join("\n"),
  }, problems => expect(ruleLocations(problems)).toEqual([
    "backend/src/runtime.mjs:5 credential-manager",
    "backend/src/runtime.mjs:6 git-spawn",
    "backend/src/runtime.mjs:8 ssh-spawn",
    "backend/src/runtime.mjs:9 git-spawn",
    "backend/src/runtime.mjs:10 ssh-spawn",
    "backend/src/runtime.mjs:12 ssh-spawn",
    "backend/src/runtime.mjs:14 git-spawn",
    "backend/src/runtime.mjs:15 ssh-spawn",
    "backend/src/runtime.mjs:16 git-spawn",
    "backend/src/runtime.mjs:17 git-helper",
  ]));
});

test("blocks production imports of test fixtures, external helpers and the old runtime resolver", async () => {
  await fixture({
    "backend/src/a.ts": [
      'import { git } from "../tests/native-test-git";',
      'export * from "../../tools/acceptance-git-fixture";',
      'const target = "../tests/external";',
      'await import(target);',
      'require("../runtime/git");',
      'import type { Hook } from "./acceptance.test.ts";',
    ].join("\n"),
    "backend/runtime/interop.test.ts": '// @external-acceptance-file\nBun.spawn(["git", "status"]);',
    "backend/tests/external.ts": 'Bun.spawn(["git", "status"]);',
  }, problems => expect(ruleLocations(problems)).toEqual([
    "backend/src/a.ts:1 git-fixture",
    "backend/src/a.ts:2 git-fixture",
    "backend/src/a.ts:4 git-fixture",
    "backend/src/a.ts:5 git-resolver",
    "backend/src/a.ts:6 git-fixture",
  ]));
});

test("rejects release schema executable paths, environment injection, package and image regressions", async () => {
  await fixture({
    "backend/src/release.ts": [
      'type SourceReleaseRegistration = Base & { git?: string };',
      'const old = reg["git"];',
      'const capability = "executable.git";',
      'process.env.GIT_EXEC_PATH = directory;',
      'env["GIT_ASKPASS"] = helper;',
      'env[`GIT_CONFIG_VALUE_${index}`] = credential;',
    ].join("\n"),
    "deploy/Dockerfile": "RUN apk add \\\n  openssh-client",
    "deploy/bootstrap.sh": "git --version",
    "deploy/release.json": '{"release":{"git":"/usr/bin/git"}}',
    "package.json": '{\n"scripts": {\n  "postinstall": "git status"\n}\n}',
    "release/worker.cjs": `require("${processModule}").spawn("git.exe", ["log"]);`,
    "spec/schemas/release.schema.json": '{"properties":{"git":{"type":"string"}}}',
    "tools/execution-node.ts": 'Bun.which("ssh");',
    "tools/management-retention.ts": 'Bun.which("git");',
    "tools/stage-control-plane.ts": 'Bun.spawn(["ssh", host]);',
    "apps/interactive-interface/package.json": '{"dependencies":{"checkout":"git+ssh://example.org/team/repo"}}',
  }, problems => expect(ruleLocations(problems)).toEqual([
    "apps/interactive-interface/package.json:1 git-package",
    "backend/src/release.ts:1 git-config-executable",
    "backend/src/release.ts:2 git-config-executable",
    "backend/src/release.ts:3 git-capability",
    "backend/src/release.ts:4 git-env",
    "backend/src/release.ts:5 git-env",
    "backend/src/release.ts:6 git-env",
    "deploy/Dockerfile:2 git-package",
    "deploy/bootstrap.sh:1 git-command-string",
    "deploy/release.json:1 git-config-executable",
    "package.json:3 git-command-string",
    "release/worker.cjs:1 git-spawn",
    "spec/schemas/release.schema.json:1 git-config-executable",
    "tools/execution-node.ts:1 git-probe",
    "tools/management-retention.ts:1 git-probe",
    "tools/stage-control-plane.ts:1 ssh-spawn",
  ]));
});

test("excludes comments, documentation and protocol values while respecting local shadowing", async () => {
  await fixture({
    "backend/src/in-process.ts": [
      '// Bun.which("git");',
      '/* Bun.spawn(["git", "fetch"]); GIT_SSH_COMMAND = cmd */',
      'const args = ["git", "browser", "harness"];',
      'const command = "git-upload-pack";',
      'function runTool(command: string) { return Bun.spawn([command, "-v"]); }',
      'runTool("podman");',
      'const key = "ssh-agent";',
      'Bun.spawn(["echo", key]);',
      'const credentials = { kind: "ssh-key", credentialProvider: "git-credential-manager" };',
      'const service = "application/x-git-receive-pack-request";',
      'const status = "GIT_SSH_COMMAND_INVALID";',
      'session.exec("git-upload-pack \'/team/repo.git\'");',
      '/^git$/.exec("git");',
    ].join("\n"),
    "deploy/Containerfile": "# git clone https://example.test\nRUN apk add bash",
    "deploy/README.md": "git clone https://example.test",
    "frontend/dist/generated.js": 'Bun.which("git");',
  }, problems => expect(problems).toEqual([]));
});

test("follows assigned commands, member access, loops and packaged release scripts", async () => {
  await fixture({
    "backend/src/start.js": [
      'let bin;',
      'bin = "git";',
      'Bun.spawn([bin]);',
      'const paths = { key: "/bin/ssh-keygen" };',
      'const runner = (arg) => Bun.spawn([arg]);',
      'runner(paths.key);',
      'for (const item of ["bun", "git"]) if (Bun.which(item)) load(item);',
      'const shell = ["bash", "-c", "ssh host"];',
      'Bun.spawn(shell);',
      'const build = "apk add bash git-lfs";',
      'function cycle(arg) { cycle(arg); Bun.spawn(arg); }',
      'cycle(["bun", "run", "git"]);',
      'Bun.spawn([["g", "it"].join("")]);',
      'const envKey = "GIT_" + "SSH_COMMAND";',
      'env[envKey] = "ssh -i key";',
    ].join("\n"),
    "frontend/package.json": '{"scripts":{"postinstall":"git -C src submodule update"}}',
  }, problems => expect(ruleLocations(problems)).toEqual([
    "backend/src/start.js:3 git-spawn",
    "backend/src/start.js:5 ssh-spawn",
    "backend/src/start.js:7 git-probe",
    "backend/src/start.js:9 ssh-spawn",
    "backend/src/start.js:10 git-package",
    "backend/src/start.js:13 git-spawn",
    "backend/src/start.js:15 git-env",
    "frontend/package.json:1 git-command-string",
  ]));
});
