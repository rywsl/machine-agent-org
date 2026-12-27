import { existsSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { listFiles } from "../backend/mrl/factory/paths";

/**
 * Production paths that must not start or probe a host Git/SSH implementation.
 * Tests and interoperability fixtures are intentionally outside this scan.
 */
const roots = ["backend/src", "backend/runtime", "deploy"] as const;
const textFile = /(?:\.tsx?|\.mjs|\.cjs|\.Containerfile|\.service|\.conf|\.json|\.yaml|\.yml)$/i;

type Rule = { name: string; pattern: RegExp; message: string };

const rules: readonly Rule[] = [
  { name: "git-probe", pattern: /\bBun\.which\(\s*["']git(?:\.exe)?["']\s*\)/, message: "生产代码禁止探测原生 Git" },
  { name: "git-resolver", pattern: /\bresolveGitExecutable\b/, message: "生产代码禁止解析原生 Git 可执行文件" },
  { name: "git-spawn", pattern: /\b(?:Bun\.)?spawn(?:Sync)?\s*\(\s*\[\s*(?:["']git(?:\.exe)?["']|resolveGitExecutable\s*\()/, message: "生产代码禁止启动 Git 子进程" },
  { name: "ssh-spawn", pattern: /\b(?:Bun\.)?spawn(?:Sync)?\s*\(\s*\[\s*["']ssh(?:\.exe)?["']/, message: "生产代码禁止启动 SSH 子进程" },
  { name: "git-env", pattern: /\bGIT_(?:CONFIG_COUNT|CONFIG_KEY_\d+|CONFIG_VALUE_\d+|SSH_COMMAND|EXEC_PATH|SSH)\b/, message: "生产代码禁止通过 Git 环境变量注入外部凭据或工具" },
  { name: 'credential-manager', pattern: /credential\.helper\s*=\s*["'`]?manager|(?:Bun\.)?(?:spawn|spawnSync|exec|execFile|execFileSync)\s*\([^\n]*git-credential-manager/i, message: '生产代码禁止依赖 Git Credential Manager' },
  { name: "git-config-executable", pattern: /\bgitExecutable\b|\breg\.git\b/, message: "生产配置禁止保存 Git 可执行文件路径" },
  { name: "git-command-string", pattern: /(?:["'`]git["'`][,)]\s*["'`](?:clone|archive|fetch|push|upload-pack|receive-pack|rev-parse|commit-tree|update-index|read-tree|pack-objects|index-pack|lfs)["'`]|["'`]git\s+(?:clone|archive|fetch|push|upload-pack|receive-pack|rev-parse|commit-tree|update-index|read-tree|pack-objects|index-pack|lfs)\b)/i, message: "生产代码禁止把 Git CLI 命令作为运行时实现" },
  { name: "git-package", pattern: /\b(?:git|git-lfs|openssh-client)\b/i, message: "生产镜像禁止把 Git、Git LFS 或 openssh-client 作为运行时依赖" },
];

function scanFiles(root: string): string[] {
  return roots.flatMap((directory) => {
    const path = join(root, directory);
    return existsSync(path) ? listFiles(path).filter((file) => textFile.test(file)) : [];
  }).sort();
}

/** Return stable, source-relative diagnostics for native Git dependencies. */
export function nativeGitPolicyProblems(root: string): string[] {
  const problems: string[] = [];
  for (const file of scanFiles(root)) {
    const path = relative(root, file).replaceAll("\\", "/");
    const lines = readFileSync(file, "utf8").split(/\r?\n/);
    for (const [index, line] of lines.entries()) {
      for (const rule of rules) {
        if (rule.name === "git-package" && !/\.Containerfile$/i.test(path)) continue;
        if (rule.pattern.test(line)) problems.push(`${path}:${index + 1} ${rule.name} ${rule.message}`);
      }
    }
  }
  return problems;
}

export const nativeGitPolicyRules = rules.map(({ name, message }) => ({ name, message }));

if (import.meta.main) {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const problems = nativeGitPolicyProblems(root);
  if (problems.length) {
    console.error(problems.join("\n"));
    process.exitCode = 1;
  } else {
    console.log("Native Git policy passed");
  }
}


