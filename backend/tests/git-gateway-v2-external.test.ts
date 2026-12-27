// @external-acceptance-file
import { expect, test } from "bun:test";
import { join } from "node:path";
import { SHA1_FORMAT, SHA256_FORMAT } from "../src/git-core/types";
import { gitGatewayFixture } from "./git-gateway-v2-fixture";
import { resolveExternalGitExecutable } from "./native-test-git";

for (const format of [SHA1_FORMAT, SHA256_FORMAT]) {
  test("native Git negotiates v2 clone, fetch, shallow and partial reads with the TypeScript gateway over " + format.name, { timeout: 120_000 }, async () => {
    const f = await gitGatewayFixture(format);
    try {
      const env: Record<string, string> = {
        GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.extraHeader", GIT_CONFIG_VALUE_0: "Authorization: " + f.headers.authorization,
      };
      for (const key of ["PATH", "Path", "SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR"]) {
        if (process.env[key]) env[key] = process.env[key]!;
      }
      const git = async (cwd: string, ...args: string[]) => {
        const child = Bun.spawn([resolveExternalGitExecutable(), "-c", "protocol.version=2",
          "-c", "core.hooksPath=/dev/null", "-c", "http.followRedirects=false", ...args], {
          cwd, env, windowsHide: true, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 30_000,
        });
        const [out, err, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
        if (exit !== 0) throw new Error(args[0] + " failed: " + err.replaceAll(f.auth.credential.secret, "[redacted]"));
        return out.trim();
      };
      const original = await f.append("first");
      await f.publish();
      await git(f.root, "clone", f.url, "work");
      expect(f.calls).toEqual([
        "GET git-upload-pack version=2",
        "POST git-upload-pack version=2 ls-refs",
        "POST git-upload-pack version=2 fetch",
      ]);
      const work = join(f.root, "work");
      expect(await git(work, "rev-parse", "HEAD")).toBe(original.id);
      expect(await git(work, "rev-parse", "--show-object-format")).toBe(format.name);
      const next = await f.append("second");
      await f.publish();
      await git(work, "fetch", "origin");
      expect(await git(work, "rev-parse", "origin/main")).toBe(next.id);
      expect(await git(work, "show", "origin/main:data.txt")).toBe("second");
      await git(work, "fsck", "--strict");
      await git(f.root, "clone", "--depth=1", f.url, "shallow");
      const shallow = join(f.root, "shallow");
      expect(await git(shallow, "rev-list", "--count", "HEAD")).toBe("1");
      await git(shallow, "fetch", "--unshallow");
      expect(await git(shallow, "rev-list", "--count", "HEAD")).toBe("2");
      await git(f.root, "clone", "--no-checkout", "--filter=blob:none", f.url, "filtered");
      const filtered = join(f.root, "filtered");
      expect(await git(filtered, "rev-list", "--objects", "--missing=print", "HEAD")).toContain("?" + next.data);
      expect(await git(filtered, "show", "HEAD:data.txt")).toBe("second");
      await git(work, "push", "origin", "HEAD:refs/heads/topic");
      expect((await f.state()).refs["refs/heads/topic"]).toBe(original.id);
      await git(work, "push", "origin", "--delete", "topic");
      expect((await f.state()).refs["refs/heads/topic"]).toBeUndefined();
    } finally { await f.close(); }
  });
}
