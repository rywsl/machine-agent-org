import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { nativeGitPolicyProblems } from "./native-git-policy";

function fixture(files: Record<string, string>, run: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), "mao-native-git-policy-"));
  try {
    for (const [name, source] of Object.entries(files)) {
      const file = join(root, name);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, source, "utf8");
    }
    run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("reports native Git probes, process launches and credential environment injection", () => {
  fixture({
    "backend/src/git.ts": [
      'const path = Bun.which("git");',
      'const child = Bun.spawn(["git", "clone", url]);',
      'const ssh = Bun.spawn(["ssh", host]);',
      'const env = { GIT_SSH_COMMAND: "ssh -i key" };',
      'const manager = "credential.helper=manager";',
      'const executable = reg.git;',
      'const lfs = "git lfs install";',
    ].join("\n"),
  }, (root) => {
    expect(nativeGitPolicyProblems(root)).toEqual([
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

test("reports deployment package dependencies and ignores tests or output copies", () => {
  fixture({
    "deploy/mao-foreman.Containerfile": "RUN apt-get install -y git git-lfs openssh-client",
    "backend/tests/fixture.test.ts": 'Bun.spawn(["git", "init"]);',
    "output/backend/src/copied.ts": 'Bun.which("git");',
    "backend/src/git-lfs.ts": 'const origin = "https://git-lfs.github.com/spec/v1";',
    "backend/src/git-metadata.ts": 'const status = { credentialProvider: "git-credential-manager" };',
  }, (root) => {
    expect(nativeGitPolicyProblems(root)).toEqual([
      "deploy/mao-foreman.Containerfile:1 git-package 生产镜像禁止把 Git、Git LFS 或 openssh-client 作为运行时依赖",
    ]);
  });
});

test("returns no problems for built-in TypeScript Git capability names", () => {
  fixture({
    "backend/src/git-core.ts": [
      'const engine = "typescript";',
      'const capability = "capability.git-core";',
      'const transport = "capability.git-http";',
    ].join("\n"),
  }, (root) => expect(nativeGitPolicyProblems(root)).toEqual([]));
});
