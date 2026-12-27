import { existsSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { listFiles } from "../backend/mrl/factory/paths";
import { nativeHelper, runtimeTools } from "../backend/src/release-runtime";
import { API, ts } from "../frontend/typescript-api";

// Scan the shipped sources and the inputs that build or launch them. Never scan
// generated output, dependencies, user repositories or documentation examples.
const roots = ["backend/src", "backend/runtime", "backend/mrl", "shared", "frontend/src", "deploy", "release", "spec/schemas"];
const script = /\.[cm]?[jt]sx?$/i;
const image = /(?:^|[/.])(?:Containerfile|Dockerfile)(?:\.[^/]*)?$/i;
const input = /\.(?:sh|bash|ps1|cmd|bat|service|conf|json|toml|ya?ml|lock)$/i;

const messages = {
  "git-probe": "生产代码禁止探测原生 Git",
  "git-resolver": "生产代码禁止解析原生 Git 可执行文件",
  "git-spawn": "生产代码禁止启动 Git 子进程",
  "ssh-spawn": "生产代码禁止启动 SSH 子进程",
  "git-helper": "生产代码禁止启动外部 Git 签名或凭据工具",
  "git-env": "生产代码禁止通过 Git 环境变量注入外部凭据或工具",
  "credential-manager": "生产代码禁止依赖 Git Credential Manager",
  "git-config-executable": "生产配置禁止保存 Git 可执行文件路径",
  "git-command-string": "生产代码禁止把 Git CLI 命令作为运行时实现",
  "git-package": "生产镜像禁止把 Git、Git LFS 或 openssh-client 作为运行时依赖",
  "git-fixture": "生产代码禁止导入外部验收夹具",
  "git-capability": "生产代码禁止声明原生 Git 可执行能力",
};
type Rule = keyof typeof messages;
const order = Object.keys(messages) as Rule[];
export const nativeGitPolicyRules = order.map(name => ({ name, message: messages[name] }));

const envKey = /\b(?:GIT_(?:CONFIG(?:_(?:COUNT|GLOBAL|SYSTEM|NOSYSTEM|PARAMETERS)|_(?:KEY|VALUE)_\w*)?|SSH(?:_COMMAND|_VARIANT)?|EXEC_PATH|ASKPASS)|SSH_ASKPASS)\b/;
const resolver = /^resolve(?:External)?GitExecutable$/;
const executableField = /^(?:gitExecutable|gitBinary|gitExecutablePath|sshExecutable)$/i;
const gitCommand = /(?:^|[;&|\n]\s*)\s*git(?:\.exe)?\s+(?:clone|archive|fetch|push|upload-pack|receive-pack|rev-parse|commit-tree|update-index|read-tree|pack-objects|index-pack|lfs|init|status|checkout|--version)\b/i;
const credential = /credential(?:\.[^=\s]+)?\.helper\s*=\s*["']?(?:manager(?:-core)?|osxkeychain|wincred|store|cache|!)/i;
const launcher = /^(?:spawn(?:Sync)?|exec(?:File)?(?:Sync)?|runCommand|run|command|which|\$)$/;
const processModule = /^(?:(?:node:)?child_process|bun)$/;
const shell = /^(?:sh|bash|zsh|dash|cmd|powershell|pwsh)$/i;
const moduleFixture = /(?:^|\/)(?:tests?|fixtures?|__tests__|__fixtures__|native-test-git|acceptance-git-fixture|external-acceptance|m17-witness)(?:[./-]|$)|\.test(?:\.[cm]?[jt]sx?)?$/i;
const packageInstall = /(?:^|\s)(?:apt(?:-get)?|apk|dnf|yum|brew|choco)\s+(?:\S+\s+)*?(?:install|add)\b.*\b(?:git|openssh(?:-clients?)?)\b/i;

function executable(name: string): Rule | undefined {
  const binary = name.replaceAll("\\", "/").split("/").pop()!.replace(/\.(exe|cmd|bat|com|ps1|sh)$/i, "");
  if (!nativeHelper.test(binary)) return;
  if (/^git-credential(?:-[\w.-]+)?$/i.test(binary)) return "credential-manager";
  if (/^git/i.test(binary)) return "git-spawn";
  if (/^gpg/i.test(binary)) return "git-helper";
  return "ssh-spawn";
}

// Match command positions, not arbitrary arguments, URLs or Git protocol names.
function shellCommand(command: string): Rule | undefined {
  for (const segment of command.split(/[|;&\r\n]+/)) {
    const start = segment.trimStart().replace(/^(?:(?:exec|env|sudo|command(?:\s+-v)?|which|where|[A-Za-z_]\w*=\S+)\s+)+/i, "");
    const token = /^(?:"([^"]+)"|'([^']+)'|([^\s"'<>]+))/.exec(start);
    if (!token) continue;
    const rule = executable(token[1] ?? token[2] ?? token[3]);
    if (rule) return rule;
  }
}

type Report = (line: number, rule: Rule) => void;

function checkInput(path: string, text: string, report: Report) {
  const container = image.test(path);
  const config = /\.(?:json|toml|ya?ml|conf)$/i.test(path);
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    const at = (rule: Rule) => report(index + 1, rule);
    if (/^\s*(?:#|\/\/|$)/.test(line)) continue;
    if (envKey.test(line)) at("git-env");
    if (credential.test(line)) at("credential-manager");
    if (/\bexecutable\.git\b/i.test(line)) at("git-capability");
    if (/\b(?:gitExecutable(?:Path)?|gitBinary|sshExecutable)\b/i.test(line)
      || config && /["']?\bgit["']?\s*[:=]\s*["']?(?:[^"'#]*[/\\])?git(?:\.exe)?(?:["'\s,]|$)/i.test(line)
      || /release|maintenance/i.test(path) && /["']?\bgit["']?\s*:\s*\{/.test(line)) at("git-config-executable");
    if (container && /(?:^|[\s/"'=])(?:git(?:-core|-lfs|-credential[\w-]*)?|openssh(?:-clients?)?|ssh)(?:\.exe)?(?=$|[\s"'=,;:&\\])/i.test(line)) {
      at("git-package");
    } else if (packageInstall.test(line)
      || /["'](?:git\+(?:ssh|https?)|git|ssh):\/\//i.test(line) && /(?:package\.json|bun\.lock)$/.test(path)) {
      at("git-package");
    } else if (gitCommand.test(line) || shellCommand(line.replace(/^\s*(?:Exec\w+=|RUN\s+|["']?[\w:.-]+["']?\s*:\s*["']?)/i, "").replace(/["'],?\s*$/, ""))
      || config && /:\s*["'](?:[\w.:/\\-]*[/\\])?(?:git(?:-lfs|-credential[\w.-]*)?|ssh)(?:\.exe)?\s+/i.test(line)) {
      at("git-command-string");
    }
  }
}

type Binding = { value?: ts.Node; alias?: string; args?: ts.Node[] };
type Scope = Map<string, Binding>;
const property = (key: ts.Node) => ts.isIdentifier(key) || ts.isStringLiteralLikeNode(key) ? key.text : undefined;

// Track statically known values only. A parameter links to the corresponding
// arguments at local call sites, so ordinary process wrappers are checked too.
function checkScript(source: ts.SourceFile, report: Report) {
  const scopes = new Map<ts.Node, Scope>();
  const calls: ts.CallExpression[] = [];
  const tags: ts.TaggedTemplateExpression[] = [];
  const at = (node: ts.Node, rule: Rule) => report(source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1, rule);
  function lookup(id: ts.Identifier) {
    for (let scope = id.parent; scope; scope = scope.parent) {
      const binding = scopes.get(scope)?.get(id.text);
      if (binding) return binding;
    }
  }

  // Cyclic declarations and recursive wrappers must not expand indefinitely.
  const resolving = new Set<ts.Node>();
  function values(node?: ts.Node): string[] {
    if (!node || resolving.has(node)) return [];
    resolving.add(node);
    try { return evaluate(node); }
    finally { resolving.delete(node); }
  }
  function evaluate(node: ts.Node): string[] {
    const read = values;
    if (ts.isStringLiteralLikeNode(node) || ts.isNumericLiteral(node)) return [node.text];
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node)
      || ts.isSatisfiesExpression(node) || ts.isTypeAssertion(node) || ts.isSpreadElement(node) || ts.isAwaitExpression(node)) return read(node.expression);
    if (ts.isIdentifier(node)) {
      const binding = lookup(node);
      if (!binding) return [];
      return [...read(binding.value), ...(binding.args?.flatMap(read) ?? [])];
    }
    if (ts.isConditionalExpression(node)) return [...read(node.whenTrue), ...read(node.whenFalse)];
    if (ts.isBinaryExpression(node)) {
      const op = node.operatorToken.kind;
      if (op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken) return [...read(node.left), ...read(node.right)];
      if (op === ts.SyntaxKind.PlusToken) {
        const suffix = read(node.right);
        return read(node.left).flatMap(a => suffix.map(b => a + b));
      }
    }
    if (ts.isTemplateExpression(node)) {
      return [node.head.text + node.templateSpans.map(span => (read(span.expression)[0] ?? "?") + span.literal.text).join("")];
    }
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const base = ts.isIdentifier(node.expression) ? lookup(node.expression)?.value : node.expression;
      const key = name(node);
      if (base && ts.isArrayLiteralExpression(base) && key && /^\d+$/.test(key)) return read(base.elements[Number(key)]);
      if (base && ts.isObjectLiteralExpression(base) && key) {
        for (const field of base.properties) {
          if (ts.isPropertyAssignment(field) && property(field.name) === key) return read(field.initializer);
          if (ts.isShorthandPropertyAssignment(field) && property(field.name) === key) return read(field.name);
        }
      }
    }
    if (ts.isArrayLiteralExpression(node)) {
      const first = read(node.elements[0]);
      if (first.some(value => shell.test(value.split(/[/\\]/).pop()!.replace(/\.exe$/i, "")))) {
        return [...first, ...node.elements.slice(1).flatMap(read)];
      }
      return first;
    }
    if (ts.isObjectLiteralExpression(node)) {
      for (const field of node.properties) {
        if (ts.isPropertyAssignment(field) && property(field.name) === "cmd") return read(field.initializer);
        if (ts.isShorthandPropertyAssignment(field) && property(field.name) === "cmd") return read(field.name);
      }
    }
    if (ts.isCallExpression(node)) {
      if (ts.isIdentifier(node.expression) && resolver.test(node.expression.text)) return ["git"];
      const target = name(node.expression);
      if (target === "which") return read(node.arguments[0]);
      if (target === "import" || target === "require" || node.expression.kind === ts.SyntaxKind.ImportKeyword)
        return read(node.arguments[0]).filter(module => processModule.test(module));
      if (target === "join" && ts.isPropertyAccessExpression(node.expression) && ts.isArrayLiteralExpression(node.expression.expression)) {
        const parts = node.expression.expression.elements.map(element => read(element)[0]);
        if (parts.every(part => part !== undefined)) return [parts.join(read(node.arguments[0])[0] ?? ",")];
      }
      if (target === "join" || target === "resolve") return read(node.arguments.at(-1));
      if (ts.isIdentifier(node.expression)) {
        const fn = lookup(node.expression)?.value;
        if (fn && (ts.isFunctionDeclaration(fn) || ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) && fn.body) {
          return ts.isBlock(fn.body) ? fn.body.statements.filter(ts.isReturnStatement).flatMap(s => read(s.expression)) : read(fn.body);
        }
      }
    }
    return [];
  }

  function name(node: ts.Node, depth = 0): string | undefined {
    if (depth > 12) return;
    if (ts.isIdentifier(node)) {
      const binding = lookup(node);
      return binding?.alias ?? (binding?.value ? name(binding.value, depth + 1) : undefined) ?? node.text;
    }
    if (ts.isAsExpression(node) || ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node)
      || ts.isSatisfiesExpression(node) || ts.isTypeAssertion(node)) return name(node.expression, depth + 1);
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const key = ts.isPropertyAccessExpression(node) ? node.name.text : values(node.argumentExpression)[0];
      // RegExp.exec and SSH session.exec are not local child_process calls.
      if (key === "exec" && !values(node.expression).some(value => processModule.test(value))) return;
      return key;
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "bind")
      return name(node.expression.expression, depth + 1);
  }

  function checkModule(node: ts.Node) {
    for (const path of values(node)) {
      const normalized = path.replaceAll("\\", "/").split(/[?#]/)[0];
      if (moduleFixture.test(normalized)) at(node, "git-fixture");
      if (/(?:^|\/)runtime\/git(?:\.[cm]?[jt]s)?$/i.test(normalized)) at(node, "git-resolver");
    }
  }
  function collect(node: ts.Node, parent: Scope) {
    const scope = ts.isBlock(node) || ts.isSourceFile(node) || ts.isFunctionLike(node) || ts.isForOfStatement(node) ? new Map<string, Binding>() : parent;
    if (scope !== parent) scopes.set(node, scope);
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier) checkModule(node.moduleSpecifier);
    }
    if (ts.isImportDeclaration(node) && node.importClause) {
      const { name, namedBindings } = node.importClause;
      if (name) scope.set(name.text, { value: node.moduleSpecifier });
      if (namedBindings && ts.isNamespaceImport(namedBindings)) scope.set(namedBindings.name.text, { value: node.moduleSpecifier });
    }
    if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference))
      scope.set(node.name.text, { value: node.moduleReference.expression });
    if (ts.isExternalModuleReference(node)) checkModule(node.expression);
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) checkModule(node.argument.literal);
    if (ts.isImportSpecifier(node)) scope.set(node.name.text, { alias: (node.propertyName ?? node.name).text });
    if (ts.isFunctionDeclaration(node) && node.name) parent.set(node.name.text, { value: node });
    if (ts.isParameterDeclaration(node) && ts.isIdentifier(node.name)) scope.set(node.name.text, { args: node.initializer ? [node.initializer] : [] });
    if (ts.isVariableDeclaration(node)) {
      if (ts.isIdentifier(node.name)) {
        const loop = node.parent.parent;
        const items = ts.isForOfStatement(loop) && ts.isArrayLiteralExpression(loop.expression) ? [...loop.expression.elements] : [];
        scope.set(node.name.text, { value: node.initializer, args: items });
      }
      if (ts.isObjectBindingPattern(node.name)) {
        for (const entry of node.name.elements) if (entry.name && ts.isIdentifier(entry.name))
          scope.set(entry.name.text, { alias: property(entry.propertyName ?? entry.name) });
      }
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left))
      lookup(node.left)?.args?.push(node.right);
    if (ts.isComputedPropertyName(node) || ts.isElementAccessExpression(node)) {
      const key = ts.isComputedPropertyName(node) ? node.expression : node.argumentExpression;
      if (values(key).some(value => envKey.test(value))) at(node, "git-env");
    }
    if (ts.isIdentifier(node) || ts.isStringLiteralLikeNode(node) || ts.isTemplateLiteralToken(node)) {
      const text = node.text;
      if (resolver.test(text)) at(node, "git-resolver");
      if (executableField.test(text)) at(node, "git-config-executable");
      if (envKey.test(text)) at(node, "git-env");
      if (credential.test(text)) at(node, "credential-manager");
      if (packageInstall.test(text)) at(node, "git-package");
      if (/\bexecutable\.git\b/i.test(text)) at(node, "git-capability");
      if (gitCommand.test(text)) at(node, "git-command-string");
    }
    if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && name(node) === "git"
      && ts.isIdentifier(node.expression) && /^(reg|registration|release)$/i.test(node.expression.text)) at(node, "git-config-executable");
    if (ts.isPropertySignatureDeclaration(node) && property(node.name) === "git") {
      for (let ancestor = node.parent; ancestor; ancestor = ancestor.parent) {
        if ((ts.isTypeAliasDeclaration(ancestor) || ts.isInterfaceDeclaration(ancestor)) && /release|maintenance/i.test(ancestor.name.text))
          at(node, "git-config-executable");
      }
    }
    if (ts.isArrayLiteralExpression(node) && node.elements.length > 1 && ts.isStringLiteralLikeNode(node.elements[0])
      && ts.isStringLiteralLikeNode(node.elements[1]) && gitCommand.test(node.elements[0].text + " " + node.elements[1].text)) at(node, "git-command-string");
    if (ts.isCallExpression(node)) calls.push(node);
    if (ts.isTaggedTemplateExpression(node)) tags.push(node);
    node.forEachChild(child => collect(child, scope));
  }
  collect(source, new Map());
  for (const call of calls) {
    if (!ts.isIdentifier(call.expression)) continue;
    const fn = lookup(call.expression)?.value;
    if (!fn || !(ts.isFunctionDeclaration(fn) || ts.isArrowFunction(fn) || ts.isFunctionExpression(fn))) continue;
    fn.parameters.forEach((parameter, index) => {
      if (ts.isIdentifier(parameter.name) && call.arguments[index]) scopes.get(fn)?.get(parameter.name.text)?.args?.push(call.arguments[index]);
    });
  }
  function checkCall(node: ts.Node, method: string | undefined, arg?: ts.Node) {
    if (!method || !arg) return;
    if (method === "require" || method === "import") return checkModule(arg);
    if (!launcher.test(method)) return;
    for (const value of values(arg)) {
      const rule = executable(value) ?? shellCommand(value);
      if (rule) at(node, method === "which" ? "git-probe" : rule);
      if (shell.test(value.split(/[/\\]/).pop()!.replace(/\.exe$/i, "")) && ts.isCallExpression(node)) {
        const args = node.arguments[1];
        if (args && ts.isArrayLiteralExpression(args)) for (const text of args.elements.flatMap(values)) {
          const wrapped = shellCommand(text);
          if (wrapped) at(node, wrapped);
        }
      }
    }
  }
  for (const call of calls) {
    const method = call.expression.kind === ts.SyntaxKind.ImportKeyword ? "import" : name(call.expression);
    if (ts.isPropertyAccessExpression(call.expression) && (method === "call" || method === "apply")) {
      checkCall(call, name(call.expression.expression), call.arguments[1]);
    } else checkCall(call, method, call.arguments[0]);
  }
  for (const tag of tags) checkCall(tag, name(tag.tag), tag.template);
}

function scanFiles(root: string): string[] {
  const files = roots.flatMap(directory => listFiles(join(root, directory)));
  for (const file of ["package.json", "bun.lock", "frontend/package.json", "apps/interactive-interface/package.json", ...runtimeTools,
    "tools/stage-control-plane.ts", "Dockerfile", "Containerfile"]) {
    if (existsSync(join(root, file))) files.push(join(root, file));
  }
  return files.filter(file => script.test(file) || input.test(file) || image.test(file.replaceAll("\\", "/"))).sort();
}

/** Return stable, source-relative diagnostics for native Git dependencies. */
export async function nativeGitPolicyProblems(root: string, compiler?: API): Promise<string[]> {
  await using owned = compiler ? undefined : new API();
  const api = compiler ?? owned!;
  const problems: string[] = [];
  for (const file of scanFiles(root)) {
    const path = relative(root, file).replaceAll("\\", "/");
    const text = readFileSync(file, "utf8");
    if (/^backend\/(?:runtime|mrl)\/.*\.test\.ts$/.test(path) && /^\/\/\s*@external-acceptance-file\b/m.test(text)) continue;
    const findings = new Map<number, Set<Rule>>();
    const report = (line: number, rule: Rule) => {
      if (!findings.has(line)) findings.set(line, new Set());
      findings.get(line)!.add(rule);
    };
    if (script.test(path)) {
      await using lease = await api.createSourceFile(file, text);
      checkScript(lease.sourceFile, report);
    } else checkInput(path, text, report);
    for (const line of [...findings.keys()].sort((a, b) => a - b)) {
      for (const rule of order) if (findings.get(line)!.has(rule)) problems.push(path + ":" + line + " " + rule + " " + messages[rule]);
    }
  }
  return problems;
}

if (import.meta.main) {
  const root = join(import.meta.dir, "..");
  const problems = await nativeGitPolicyProblems(root);
  if (problems.length) {
    for (const problem of problems) console.error(problem, "owner=" + problem.split(":")[0].split("/").slice(0, 2).join("/"));
    process.exitCode = 1;
  } else console.log("Native Git policy passed");
}


