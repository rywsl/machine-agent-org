// @external-acceptance-file
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HttpGitTransport } from "../src/git-http-transport";

// Public, read-only projects. No local credential provider, redirects or pushes.
for (const url of ["https://github.com/octocat/Hello-World.git", "https://gitlab.com/gitlab-examples/nodejs.git"]) {
  test.skipIf(process.env.MAO_TEST_GIT_HOSTED !== "1")("fetches a public v2 project from " + new URL(url).host, { timeout: 65_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), "mao-hosted-"));
    try {
      const transport = new HttpGitTransport(async (input, init) => {
        expect(new URL(input).origin).toBe(new URL(url).origin);
        expect(new Headers(init?.headers).has("authorization")).toBe(false);
        expect(init?.redirect).toBe("error");
        return fetch(input, init);
      });
      const result = await transport.fetch(url, undefined, root, AbortSignal.timeout(60_000));
      const verified = await result.repository!.fsck();
      expect(result.protocol).toBe(2);
      expect(verified.objects).toBeGreaterThan(0);
      expect([...result.refs!.values()]).toContain(result.revision);
      expect((await result.repository!.files(result.revision)).size).toBeGreaterThan(0);
      console.log(JSON.stringify({ url, protocol: result.protocol, revision: result.revision, ...verified }));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}
