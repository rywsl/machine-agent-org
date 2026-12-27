// @external-acceptance-file
import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HttpGitTransport } from "../src/git-http-transport";
import { resolveExternalGitExecutable } from "./native-test-git";

async function git(cwd: string, args: string[], input = Buffer.alloc(0), cgi: Record<string, string> = {}) {
  const env: Record<string, string> = {
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid", ...cgi,
  };
  for (const key of ["PATH", "Path", "SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR"]) {
    if (process.env[key]) env[key] = process.env[key]!;
  }
  const child = Bun.spawn([resolveExternalGitExecutable(), ...args], {
    cwd, env, stdin: "pipe", stdout: "pipe", stderr: "pipe", windowsHide: true, timeout: 30_000,
  });
  if (input.length) child.stdin!.write(input);
  child.stdin!.end();
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).arrayBuffer(), new Response(child.stderr).text(), child.exited,
  ]);
  if (code !== 0) throw new Error(`git ${args[0]} exited ${code}: ${stderr}`);
  return Buffer.from(stdout);
}

// Pass CGI payloads through byte-for-byte. Git on the server side owns all
// discovery, protocol negotiation, pack generation and ref updates.
function serveGit(root: string, secret: string, calls: string[], onError: (error: unknown) => void) {
  const authorization = "Basic " + Buffer.from("fixture:" + secret).toString("base64");
  return Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (!/^\/remote\.git\/(info\/refs|git-upload-pack|git-receive-pack)$/.test(url.pathname)) {
        return new Response(null, { status: 404 });
      }
      if (request.headers.get("authorization") !== authorization) return new Response(null, { status: 401 });
      const body = Buffer.from(await request.arrayBuffer());
      const protocol = request.headers.get("git-protocol") ?? "";
      const service = url.searchParams.get("service") ?? url.pathname.split("/").at(-1);
      const command = /^command=([a-z-]+)\n/.exec(body.toString("ascii", 4, 32))?.[1];
      calls.push([request.method, service, protocol, command].filter(Boolean).join(" "));
      const result = await git(root, ["http-backend"], body, {
        GIT_PROJECT_ROOT: root, GIT_HTTP_EXPORT_ALL: "1", PATH_INFO: url.pathname,
        QUERY_STRING: url.search.slice(1), REQUEST_METHOD: request.method, HTTP_GIT_PROTOCOL: protocol,
        REMOTE_ADDR: "127.0.0.1", REMOTE_USER: "fixture",
        CONTENT_LENGTH: String(body.length), CONTENT_TYPE: request.headers.get("content-type") ?? "",
      }).catch(error => {
        onError(error);
        return undefined;
      });
      if (!result) return new Response(null, { status: 500 });
      const boundary = result.indexOf("\r\n\r\n");
      if (boundary < 0) throw new Error("Missing Git CGI response headers");
      const headers = new Headers();
      for (const line of result.toString("ascii", 0, boundary).split("\r\n")) {
        const separator = line.indexOf(":");
        headers.append(line.slice(0, separator), line.slice(separator + 1).trim());
      }
      const status = Number.parseInt(headers.get("status") ?? "200", 10);
      headers.delete("status");
      return new Response(result.subarray(boundary + 4), { status, headers });
    },
  });
}

async function roundTrip(format: "sha1" | "sha256") {
  const root = await mkdtemp(join(tmpdir(), "mao-git-http-backend-"));
  const remote = join(root, "remote.git");
  const calls: string[] = [];
  const secret = randomUUID();
  let backendError: unknown;
  const server = serveGit(root, secret, calls, error => { backendError = error; });
  try {
    const ref = "refs/heads/main";
    const original = Buffer.from([0, 10, 13, 255, 128]);
    await git(root, ["init", "--bare", "--initial-branch=main", "--object-format=" + format, remote]);
    const blob = (await git(remote, ["hash-object", "-w", "--stdin"], original)).toString().trim();
    const tree = (await git(remote, ["mktree"], Buffer.from(`100644 blob ${blob}\tdata.bin\n`))).toString().trim();
    const base = (await git(remote, ["commit-tree", tree, "-m", "Native seed"])).toString().trim();
    await git(remote, ["update-ref", ref, base]);

    const transport = new HttpGitTransport();
    const url = new URL("/remote.git", server.url).href;
    const auth = { kind: "http-basic", origin: new URL(url).origin, identityId: "fixture", credential: { kind: "basic", username: "fixture", secret } } as const;
    const fetched = await transport.fetch(url, auth, join(root, "cache"));
    expect(calls).toEqual([
      "GET git-upload-pack version=2",
      "POST git-upload-pack version=2 ls-refs",
      "POST git-upload-pack version=2 fetch",
    ]);
    expect(fetched.protocol).toBe(2);
    expect(fetched.revision).toBe(base);
    expect(await readFile(join(fetched.checkout, "data.bin"))).toEqual(original);
    const repo = fetched.repository;
    if (!repo) throw new Error("Missing fetched repository");
    expect(repo.format().name).toBe(format);
    expect(await repo.refs.read(ref)).toBe(base);
    expect(await transport.observe(url, auth, ref)).toBe(base);

    const updated = Buffer.from([255, 0, 13, 10, 128, 42]);
    const nextBlob = await repo.objects.write({ kind: "blob", body: updated });
    const nextTree = await repo.objects.write({
      kind: "tree", body: Buffer.concat([Buffer.from("100644 data.bin\0"), Buffer.from(nextBlob, "hex")]),
    });
    const next = await repo.commit({
      tree: nextTree, parents: [base], author: "Fixture <fixture@example.invalid> 1700000000 +0000",
      message: "TypeScript change\n",
    });
    expect(await transport.push(url, auth, repo, ref, next, base)).toEqual({ status: "ok", ref, remoteOid: next });
    expect(await transport.observe(url, auth, ref)).toBe(next);
    await expect(transport.push(url, auth, repo, ref, next, base)).rejects.toThrow("GIT_REF_MOVED");
    expect(calls.filter(call => call.startsWith("POST git-receive-pack"))).toHaveLength(1);
    expect((await git(remote, ["rev-parse", ref, ref + "^"])).toString().trim().split(/\r?\n/)).toEqual([next, base]);
    expect(await git(remote, ["cat-file", "blob", ref + ":data.bin"])).toEqual(updated);
    await git(remote, ["fsck", "--strict"]);
  } catch (error) {
    throw backendError ?? error;
  } finally {
    await server.stop(true);
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

if (Bun.which("git")) {
  test("Git HTTP backend interoperates with TypeScript fetch, push and observe over SHA-1", { timeout: 120_000 }, () => roundTrip("sha1"));
  test("Git HTTP backend interoperates with TypeScript fetch, push and observe over SHA-256", { timeout: 120_000 }, () => roundTrip("sha256"));
}
