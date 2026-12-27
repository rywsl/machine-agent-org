import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { main } from "../src/cli";
import { generateReleaseSigningKeyPair } from "../src/release-signing";

async function capture(run: () => Promise<number>) {
  const output: string[] = [];
  const errors: string[] = [];
  const log = console.log, error = console.error;
  console.log = (...values: unknown[]) => output.push(values.join(" "));
  console.error = (...values: unknown[]) => errors.push(values.join(" "));
  try { return { code: await run(), output, errors }; }
  finally { console.log = log; console.error = error; }
}

test("factory release CLI keygen sign and verify use a temporary self-signed CI key", async () => {
  const root = await mkdtemp(join(process.cwd(), "tmp", "release-cli-"));
  try {
    const privatePath = join(root, "ci-private.pem"), publicPath = join(root, "ci-public.pem");
    const manifestPath = join(root, "manifest.json"), envelopePath = join(root, "envelope.json");
    await writeFile(manifestPath, JSON.stringify({ schema: "mao.release-signing/1", releaseId: "ci", version: "1", createdAt: "2026-12-27T00:00:00.000Z", files: [{ path: "fixture.txt", digest: "sha256:" + "a".repeat(64), size: 1 }] }));
    const keygen = await capture(() => main(["release", "keygen", "--private", privatePath, "--public", publicPath]));
    expect(keygen.code).toBe(0);
    expect((await readFile(privatePath, "utf8"))).toContain("PRIVATE KEY");
    const signed = await capture(() => main(["release", "sign", manifestPath, "--private", privatePath, "--output", envelopePath]));
    expect(signed.code).toBe(0);
    const verified = await capture(() => main(["release", "verify", envelopePath, "--public", publicPath]));
    expect(verified.code).toBe(0);
    expect(verified.output[0]).toContain('"verified":true');
    const wrongPublic = join(root, "wrong-public.pem");
    generateReleaseSigningKeyPair({ privatePath: join(root, "wrong-private.pem"), publicPath: wrongPublic });
    const wrong = await capture(() => main(["release", "verify", envelopePath, "--public", wrongPublic]));
    expect(wrong.code).not.toBe(0);
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 3 }); }
});


