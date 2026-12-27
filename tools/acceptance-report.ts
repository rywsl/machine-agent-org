import { isAbsolute, relative } from "node:path";

export interface AcceptanceCase {
  file: string;
  name: string;
  passed: boolean;
}

function xmlText(value: string): string {
  return value.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);/gi, (_entity, key: string) => {
    if (key.startsWith("#x")) return String.fromCodePoint(Number.parseInt(key.slice(2), 16));
    if (key.startsWith("#")) return String.fromCodePoint(Number(key.slice(1)));
    return ({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" })[key] ?? _entity;
  });
}

export function parseAcceptanceReport(root: string, source: string): AcceptanceCase[] {
  const cases: AcceptanceCase[] = [];
  for (const testcase of source.matchAll(/<testcase\b([^>]*?)(?:\/\s*>|>([\s\S]*?)<\/testcase>)/g)) {
    const fields = Object.fromEntries([...testcase[1].matchAll(/\b(name|file)="([^"]*)"/g)]
      .map((match) => [match[1], xmlText(match[2])]));
    if (!fields.file || !fields.name) throw new Error("Bun JUnit 验收结果缺少 file 或 name");
    cases.push({
      file: (isAbsolute(fields.file) ? relative(root, fields.file) : fields.file).replaceAll("\\", "/"),
      name: fields.name,
      passed: !/<(?:error|failure|skipped)\b/.test(testcase[2] ?? ""),
    });
  }
  if (cases.length === 0) throw new Error("Bun JUnit 未记录任何验收用例");
  return cases;
}
