import { expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SourceFetcher, SourceToolUnavailableError, githubArchiveApiUrl, sourceCheckoutSymlinkPolicy } from "../src/source-fetcher";
import { prepareProjectSources } from "../src/project-source-mounts";
import { createZip } from "../src/zip";
import { ForemanSources } from "../src/foreman-sources";

const repository = "https://github.com/owner/repo.git";
const archive = async (name = "repo-main/README.md") => Buffer.from(await createZip(new Map([[name, Buffer.from("source")]])));
const unavailableTransport = { fetch: async () => { throw new Error("transport unavailable"); } };

function checkoutTransport(options: {
  attempts?: string[];
  successful?: string;
  revision?: string;
}) {
  return {
    fetch: async (_url: string, auth: any, cacheRoot: string) => {
      const identity = auth?.identityId ?? "anonymous";
      options.attempts?.push(identity);
      if (options.successful && identity !== options.successful) throw new Error("GIT_REMOTE_HTTP_401");
      const checkout = join(cacheRoot, "checkout");
      mkdirSync(checkout, { recursive: true });
      writeFileSync(join(checkout, "README.md"), "source\n");
      const revision = options.revision ?? "a".repeat(40);
      return { checkout, revision, digest: `sha256:${revision}`, protocol: 1 as const };
    },
  };
}

test("source fetcher keeps explicit GitHub archives separate from Git checkouts", async () => {
  const root = mkdtempSync(join(tmpdir(), "mao-source-fetcher-"));
  const calls: string[] = [];
  try {
    const fetcher = new SourceFetcher({
      cacheRoot: root,
      transport: unavailableTransport,
      fetcher: async (input) => {
        calls.push(String(input));
        if (String(input).includes("api.github.com")) return new Response(JSON.stringify({ default_branch: "main" }), { status: 200 });
        return new Response(new Uint8Array(await archive()), { status: 200 });
      },
    });
    const signal = new AbortController().signal;
    await expect(fetcher.fetch(repository)).rejects.toBeInstanceOf(SourceToolUnavailableError);
    expect(calls).toEqual([]);
    const first = (await fetcher.fetchMissingGithubArchive(repository, signal))!;
    expect(first.tool).toBe("github-archive");
    expect(calls).toEqual(["https://api.github.com/repos/owner/repo", "https://codeload.github.com/owner/repo/zip/refs/heads/main"]);
    expect(first.revision).toMatch(/^archive:sha256:/);
    expect(readFileSync(join(first.checkout, "README.md"), "utf8")).toBe("source");
    const callCount = calls.length;
    const second = await fetcher.fetchMissingGithubArchive(repository, signal);
    expect(second).toEqual(first);
    await expect(fetcher.fetch(repository)).rejects.toBeInstanceOf(SourceToolUnavailableError);
    expect(calls.length).toBe(callCount);
    expect(existsSync(join(first.checkout, ".mao-source.json"))).toBe(true);
    expect(existsSync(join(first.checkout, "..", "source.zip"))).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("source fetcher rejects unsafe archive paths and unsupported repositories without Git", async () => {
  const root = mkdtempSync(join(tmpdir(), "mao-source-fetcher-"));
  try {
    const malicious = await archive("repo-main/xx/escape");
    for (const offset of [malicious.indexOf("xx/escape"), malicious.lastIndexOf("xx/escape")]) malicious.write("..", offset);
    const unsafe = new SourceFetcher({
      cacheRoot: root,
      transport: unavailableTransport,
      fetcher: async (input) => String(input).includes("api.github.com")
        ? new Response(JSON.stringify({ default_branch: "main" }), { status: 200 })
        : new Response(new Uint8Array(malicious), { status: 200 }),
    });
    await expect(unsafe.fetchMissingGithubArchive("https://github.com/owner/repo", new AbortController().signal)).rejects.toThrow("unsafe path");

    const unsupported = new SourceFetcher({ cacheRoot: root, transport: unavailableTransport, fetcher: async () => new Response(null, { status: 500 }) });
    await expect(unsupported.fetch("https://git.example.com/owner/repo.git")).rejects.toBeInstanceOf(SourceToolUnavailableError);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("GitHub ZIP rejects links, reserved paths and oversized downloads or expansions before publishing", async () => {
  const root = mkdtempSync(join(tmpdir(), "mao-source-archive-"));
  try {
    const fixture = (zip: Buffer, limit = 4096, headers?: HeadersInit) => new SourceFetcher({
      cacheRoot: root, transport: unavailableTransport, archiveLimitBytes: limit,
      fetcher: async input => String(input).includes("api.github.com")
        ? Response.json({default_branch:"main"}) : new Response(new Uint8Array(zip), {headers}),
    });
    const read = (source: SourceFetcher) => source.fetchMissingGithubArchive(repository, new AbortController().signal);
    const bytes = await archive();
    await expect(read(fixture(bytes, bytes.length - 1))).rejects.toThrow("configured limit");
    await expect(read(fixture(bytes, 4096, {"content-length":"8192"}))).rejects.toThrow("configured limit");
    const central = bytes.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    const link = Buffer.from(bytes);
    link.writeUInt16LE(0o120777, central + 40);
    await expect(read(fixture(link))).rejects.toThrow("link or special file");
    const huge = Buffer.from(bytes);
    huge.writeUInt16LE(8, 8);
    huge.writeUInt16LE(8, central + 10);
    huge.writeBigUInt64LE(8192n, central + 46 + huge.readUInt16LE(central + 28) + 4);
    await expect(read(fixture(huge))).rejects.toThrow("configured limit");
    for (const path of [".mao-source.json", ".git/config"]) {
      await expect(read(fixture(await archive("repo-main/" + path)))).rejects.toThrow("unsafe path");
    }
    expect(fixture(bytes).cached(repository)).toBeUndefined();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("only native Foreman execution fetches a declared GitHub archive and exposes the cached checkout", async () => {
  const root = mkdtempSync(join(tmpdir(), "mao-foreman-archive-"));
  const project = { id: "p", businessSystemId: "s", name: "repo", metadata: {}, createdAt: "", updatedAt: "", secretRequests: [],
    sources: [{ id: "r", projectId: "p", kind: "repo_url" as const, repoUrl: repository, metadata: {}, createdAt: "" }] };
  let requests = 0;
  let failure = true;
  const provider = () => new SourceFetcher({cacheRoot:root, transport: unavailableTransport,
    fetcher: async input => {
      requests++;
      if (failure) return new Response(null, {status:403});
      return String(input).includes("api.github.com") ? Response.json({default_branch:"main"}) : new Response(new Uint8Array(await archive()));
    }});
  const sources = new ForemanSources();
  const fetcher = provider();
  const prepare = (container: boolean, plan: boolean, sourceFetcher = fetcher) =>
    sources.prepare(project, "s", container, plan, (p, opts) =>
      prepareProjectSources(p, () => undefined, [root], {...opts, sourceFetcher}), "en-US");
  try {
    await prepare(true, false);
    await prepare(false, true);
    await prepare(false, false, provider());
    for (const url of ["https://git.example.com/owner/repo", "http://github.com/owner/repo", "https://github.com:444/owner/repo", "https://user:secret@github.com/owner/repo"]) {
      project.sources[0].repoUrl = url;
      await prepare(false, false);
    }
    expect(requests).toBe(1);
    project.sources[0].repoUrl = repository;
    expect(await prepare(false, false)).toContain("source repository metadata unavailable (403)");
    failure = false;
    const task = await prepare(false, false);
    const checkout = fetcher.cached(repository)!.checkout;
    expect(task).toContain("github-archive");
    expect(task).toContain(JSON.stringify(checkout));
    expect(requests).toBe(4);
    const operator = await prepareProjectSources(project, () => undefined, [root], {
      native:true, strict:true, cloneRepositories:false, sourceFetcher:fetcher,
    });
    expect(operator.facts[0]).toMatchObject({ folder:checkout, source_tool:"github-archive" });
    expect(requests).toBe(4);
    operator.close();
  } finally {
    sources.close();
    rmSync(root, { recursive:true, force:true });
  }
});

test("source fetcher exposes a canonical GitHub metadata endpoint", () => {
  expect(githubArchiveApiUrl("https://github.com/openai/example.git")).toBe("https://api.github.com/repos/openai/example");
  expect(githubArchiveApiUrl("https://git.example.com/openai/example")).toBeUndefined();
});

test("source fetcher tries registered Git identities and records the successful match", async () => {
  const root = mkdtempSync(join(tmpdir(), "mao-source-identity-"));
  const attempts: string[] = [];
  const successes: string[] = [];
  try {
    const fetcher = new SourceFetcher({
      cacheRoot: root,
      authResolver: async () => [{ identityId: "identity-1", kind: "http-basic", origin: new URL(repository).origin, credential: { kind: "basic", username: "user", secret: "secret" } }],
      identitySuccess: async (_url, identityId) => { successes.push(identityId); },
      transport: checkoutTransport({ attempts, successful: "identity-1" }),
    });
    const result = await fetcher.fetch(repository);
    expect(result.tool).toBe("git");
    expect(attempts).toEqual(["identity-1"]);
    expect(successes).toEqual(["identity-1"]);
    expect(fetcher.cached(repository)).toEqual(result);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("source fetcher falls back to anonymous access only after registered identities", async () => {
  const root = mkdtempSync(join(tmpdir(), "mao-source-identity-fallback-"));
  const attempts: string[] = [];
  try {
    const fetcher = new SourceFetcher({
      cacheRoot: root,
      authResolver: async () => [{ identityId: "identity-1", kind: "http-basic", origin: new URL(repository).origin, credential: { kind: "basic", username: "user", secret: "secret" } }],
      transport: checkoutTransport({ attempts, successful: "anonymous", revision: "c".repeat(40) }),
    });
    await fetcher.fetch(repository);
    expect(attempts).toEqual(["identity-1", "anonymous"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("project source preparation forwards a manually selected Git identity", async () => {
  const root = mkdtempSync(join(tmpdir(), "mao-source-manual-identity-"));
  let selected: string | undefined;
  try {
    const fetcher = new SourceFetcher({
      cacheRoot: root,
      authResolver: async (_url, identityId) => {
        selected = identityId;
        return [{ identityId: identityId ?? "unexpected", kind: "http-basic", origin: new URL(repository).origin, credential: { kind: "basic", username: "user", secret: "selected" } }];
      },
      transport: checkoutTransport({ successful: "identity-manual", revision: "b".repeat(40) }),
    });
    const project = {
      id: "project-manual-identity", name: "Manual identity", metadata: {}, createdAt: "", updatedAt: "", secretRequests: [],
      sources: [{ id: "source-manual-identity", projectId: "project-manual-identity", kind: "repo_url" as const,
        repoUrl: repository, metadata: { git_identity_id: "identity-manual" }, createdAt: "" }],
    };
    const prepared = await prepareProjectSources(project, () => undefined, [root], {
      cloneRepositories: true, strict: true, sourceFetcher: fetcher,
    });
    expect(selected).toBe("identity-manual");
    expect(prepared.facts[0]).toMatchObject({ commit: "b".repeat(40), source_tool: "git" });
    prepared.close();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("project sources retain the full SHA-256 Git revision independently from the checkout digest", async () => {
  const root = mkdtempSync(join(tmpdir(), "mao-source-sha256-"));
  const revision = "b".repeat(64), digest = "sha256:" + "c".repeat(64);
  const project = {
    id: "sha256-project", name: "SHA-256", metadata: {}, createdAt: "", updatedAt: "", secretRequests: [],
    sources: [{ id: "repo", projectId: "sha256-project", kind: "repo_url" as const, repoUrl: repository, metadata: {}, createdAt: "" }],
  };
  try {
    const transport = checkoutTransport({ revision });
    const fetcher = new SourceFetcher({
      cacheRoot: root,
      transport: { fetch: async (url, auth, cache) => ({ ...await transport.fetch(url, auth, cache), digest }) },
    });
    for (const cloneRepositories of [true, false]) {
      const prepared = await prepareProjectSources(project, () => undefined, [root], {
        cloneRepositories, strict: true, sourceFetcher: fetcher,
      });
      try {
        expect(prepared.facts[0]).toMatchObject({ commit: revision, source_digest: digest, source_tool: "git" });
        expect(fetcher.cached(repository)).toMatchObject({ revision, digest });
      } finally { prepared.close(); }
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("manual source identities cannot fall back to another identity or an anonymous cache", async () => {
  const root = mkdtempSync(join(tmpdir(), "mao-source-auth-"));
  const attempts: string[] = [];
  try {
    const fetcher = new SourceFetcher({
      cacheRoot: root,
      authResolver: async () => ["first", "second"].map(identityId => ({
        identityId, kind: "http-basic", origin: new URL(repository).origin, credential: { kind: "basic", username: "user", secret: "fixture" },
      })),
      transport: checkoutTransport({ attempts, successful: "anonymous" }),
    });
    await fetcher.fetch(repository);
    attempts.length = 0;
    await expect(fetcher.fetch(repository, "second")).rejects.toBeInstanceOf(SourceToolUnavailableError);
    await expect(fetcher.fetch(repository, "revoked")).rejects.toThrow("GIT_IDENTITY_UNAVAILABLE");
    expect(attempts).toEqual(["second"]);
    expect(fetcher.cached(repository, "second")).toBeUndefined();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("source pack failure stops retries without caching or exposing another credential", async () => {
  const root = mkdtempSync(join(tmpdir(), "mao-source-pack-"));
  const attempts: string[] = [];
  try {
    const fetcher = new SourceFetcher({
      cacheRoot: root,
      authResolver: async () => ["first", "second"].map(identityId => ({
        identityId, kind: "http-basic", origin: new URL(repository).origin, credential: { kind: "basic", username: "user", secret: "fixture" },
      })),
      transport: { fetch: async (_url, auth) => {
        attempts.push(auth && "identityId" in auth ? auth.identityId : "anonymous");
        throw new Error("GIT_PACK_INVALID");
      } },
      identitySuccess: async () => { throw new Error("unexpected success"); },
    });
    await expect(fetcher.fetch(repository)).rejects.toBeInstanceOf(SourceToolUnavailableError);
    expect(attempts).toEqual(["first"]);
    expect(fetcher.cached(repository)).toBeUndefined();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("source fetcher adopts a checkout prepared by the trusted Foreman", () => {
  const root = mkdtempSync(join(tmpdir(), "mao-source-fetcher-"));
  const workspace = mkdtempSync(join(tmpdir(), "mao-foreman-workspace-"));
  try {
    const checkout = join(workspace, "project");
    mkdirSync(checkout, { recursive: true });
    writeFileSync(join(checkout, "README.md"), "prepared by foreman\n");
    writeFileSync(join(checkout, ".mao-source.json"), JSON.stringify({ revision: "abc123", digest: "sha256:" + "a".repeat(64), tool: "git" }));
    const fetcher = new SourceFetcher({ cacheRoot: root });
    const adopted = fetcher.adopt("https://github.com/owner/repo.git", checkout);
    expect(adopted?.revision).toBe("abc123");
    expect(adopted?.tool).toBe("git");
    expect(readFileSync(join(adopted!.checkout, "README.md"), "utf8")).toContain("prepared by foreman");
    expect(fetcher.fetch("https://github.com/owner/repo.git")).resolves.toEqual(adopted);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("source checkout materializes safe symlinks and rejects links escaping the checkout", () => {
  const root = mkdtempSync(join(tmpdir(), "mao-source-symlink-policy-"));
  const workspace = mkdtempSync(join(tmpdir(), "mao-source-symlink-workspace-"));
  try {
    const checkout = join(workspace, "project");
    mkdirSync(checkout, { recursive: true });
    writeFileSync(join(checkout, "README.md"), "source\n");
    symlinkSync("README.md", join(checkout, "alias"));
    expect(sourceCheckoutSymlinkPolicy).toBe("materialize-file");
    const fetcher = new SourceFetcher({ cacheRoot: root });
    const adopted = fetcher.adopt(repository, checkout);
    expect(adopted).toBeDefined();
    expect(lstatSync(join(adopted!.checkout, "alias")).isFile()).toBe(true);
    expect(readFileSync(join(adopted!.checkout, "alias"), "utf8")).toBe("README.md");

    const unsafe = join(workspace, "unsafe");
    mkdirSync(unsafe, { recursive: true });
    symlinkSync("../../outside", join(unsafe, "escape"));
    expect(fetcher.adopt(repository + "-unsafe", unsafe)).toBeUndefined();
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("project source preparation mounts a Foreman-adopted checkout without fetching again", async () => {
  const root = mkdtempSync(join(tmpdir(), "mao-source-activation-"));
  const workspace = mkdtempSync(join(tmpdir(), "mao-source-activation-workspace-"));
  try {
    const checkout = join(workspace, "project");
    mkdirSync(checkout, { recursive: true });
    writeFileSync(join(checkout, "package.json"), "{\"name\":\"prepared\"}\n");
    const fetcher = new SourceFetcher({ cacheRoot: root });
    const adopted = fetcher.adopt("https://github.com/owner/repo.git", checkout);
    expect(adopted).toBeDefined();
    const project = {
      id: "project-1", name: "Prepared project", metadata: {}, createdAt: "", updatedAt: "", secretRequests: [],
      sources: [{ id: "source-1", projectId: "project-1", kind: "repo_url" as const, repoUrl: "https://github.com/owner/repo.git", metadata: {}, createdAt: "" }],
    };
    const prepared = await prepareProjectSources(project, () => undefined, [root], {
      cloneRepositories: false, strict: true, sourceFetcher: fetcher,
    });
    expect(prepared.mounts).toEqual([{ source: adopted!.checkout, index: 1 }]);
    expect(prepared.facts[0]).toMatchObject({ commit: adopted!.revision, source_digest: adopted!.digest, source_tool: "git", containerPath: "/mao/sources/1" });
    expect(readFileSync(join(prepared.mounts[0].source, "package.json"), "utf8")).toContain("prepared");
    prepared.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(workspace, { recursive: true, force: true });
  }
});
