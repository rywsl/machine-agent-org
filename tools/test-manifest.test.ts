import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyTestFiles, classifyTestSource, loadTestManifest } from "./test-manifest";

test("classifies a pure source into the fast pool without locks", () => {
  const result = classifyTestSource("backend/tests/domain.test.ts", "expect(value).toBe(true);");
  expect(result.tags).toEqual(["pure"]);
  expect(result.locks).toEqual([]);
  expect(result.lane).toBe("fast");
  expect(result.pool).toBe("fast");
  expect(result.capacity).toBe(8);
  expect(result.weight).toBe(1);
});

test("does not infer archive or realtime locks from descriptive names alone", () => {
  const archive = classifyTestSource("backend/tests/archive-review.test.ts", "expect(title).toContain(\"archive\");");
  const watch = classifyTestSource("backend/tests/operator-watch.test.ts", "const lease = { watch: true };\nexpect(lease).toBeTruthy();");
  expect(archive.tags).toEqual(["pure"]);
  expect(watch.tags).toEqual(["pure"]);
});

test("does not treat in-process app.fetch or Request construction as loopback networking", () => {
  const result = classifyTestSource(
    "backend/tests/in-process-route.test.ts",
    "const response = await app.fetch(new Request(\"http://localhost/api\"));\nreturn new Response(\"ok\");",
  );
  expect(result.tags).toEqual(["pure"]);
  expect(result.locks).toEqual([]);
  expect(result.lane).toBe("fast");
});

test("classifies global fetch as loopback while keeping global mocks exclusive", () => {
  const network = classifyTestSource("backend/tests/http-client.test.ts", "await fetch(\"http://127.0.0.1:3000/health\");");
  expect(network.tags).toEqual(["network"]);
  expect(network.locks).toEqual(["loopback"]);
  expect(network.lane).toBe("loopback");

  const mock = classifyTestSource("backend/tests/fetch-mock.test.ts", "const previous = globalThis.fetch; globalThis.fetch = fake;");
  expect(mock.tags).toEqual(["global-mock"]);
  expect(mock.locks).toEqual(["global-mock"]);
  expect(mock.lane).toBe("global-mock");
});

test("combines archive and SQLite resources and takes the most restrictive capacity", () => {
  const result = classifyTestSource(
    "backend/tests/business-package-web.test.ts",
    "const db = new SqliteStore(path); await writeBusinessTar(path);",
  );
  expect(result.tags).toEqual(expect.arrayContaining(["sqlite", "archive"]));
  expect(result.locks).toEqual(expect.arrayContaining(["file-sqlite", "archive-io"]));
  expect(result.lane).toBe("archive-heavy");
  expect(result.pool).toBe("archive-heavy");
  expect(result.capacity).toBe(1);
  expect(result.weight).toBe(18);
});

test("marks external acceptance files and keeps the external tag explicit", () => {
  const result = classifyTestSource("backend/tests/git-hosted.test.ts", "// @external-acceptance-file\n");
  expect(result.tags).toEqual(["external", "pure"]);
  expect(result.lane).toBe("fast");
});

test("assigns process, loopback and wall-clock locks for worker integration tests", () => {
  const result = classifyTestSource(
    "backend/tests/worker.test.ts",
    "const child = Bun.spawn([process.execPath]); await startAsyncServer(); setTimeout(() => {}, 5);",
  );
  expect(result.tags).toEqual(expect.arrayContaining(["process", "network", "realtime"]));
  expect(result.locks).toEqual(expect.arrayContaining(["child-process", "loopback", "wall-clock"]));
  expect(result.lane).toBe("child-process");
  expect(result.pool).toBe("child-process");
  expect(result.capacity).toBe(1);
});

test("classifies only the audited process-isolated paths with the bounded parallel lock", () => {
  const paths = [
    "backend/tests/dynamic-map-literal.test.ts",
    "backend/tests/dynamic-map.test.ts",
    "backend/tests/dynamic-plan.test.ts",
    "backend/tests/dynamic-subline.test.ts",
    "backend/tests/dynamic-switch.test.ts",
    "backend/tests/dynamic-until.test.ts",
    "backend/tests/operator-tools.test.ts",
    "backend/tests/admit-runtime.test.ts",
    "backend/tests/legacy-contract.test.ts",
    "backend/tests/legacy-gate.test.ts",
    "backend/tests/legacy-scheduler.test.ts",
  ];
  for (const path of paths) {
    const result = classifyTestSource(path, "const child = Bun.spawn([process.execPath]);");
    expect(result.tags).toEqual(["process-isolated"]);
    expect(result.locks).toEqual(["process-isolated"]);
    expect(result.lane).toBe("process-isolated");
    expect(result.capacity).toBe(3);
  }
});

test("classifies the audited A2A mailbox process as process-isolated", () => {
  const result = classifyTestSource("backend/tests/a2a-mailboxes.test.ts", "const child = Bun.spawn([process.execPath]);");
  expect(result.tags).toEqual(["process-isolated"]);
  expect(result.locks).toEqual(["process-isolated"]);
  expect(result.lane).toBe("process-isolated");
  expect(result.capacity).toBe(3);
});

test("keeps unreviewed process tests on the conservative child-process lock", () => {
  const result = classifyTestSource("backend/tests/unreviewed-process.test.ts", "const child = Bun.spawn([process.execPath]);");
  expect(result.tags).toEqual(["process"]);
  expect(result.locks).toEqual(["child-process"]);
  expect(result.lane).toBe("child-process");
  expect(result.capacity).toBe(1);
});

test("manual overrides replace derived scheduling facts", () => {
  const result = classifyTestSource("backend/tests/slow.test.ts", "", {
    tags: ["sqlite"],
    locks: ["file-sqlite"],
    lane: "file-sqlite",
    capacity: 3,
    weight: 42,
  });
  expect(result.tags).toEqual(["sqlite"]);
  expect(result.locks).toEqual(["file-sqlite"]);
  expect(result.lane).toBe("file-sqlite");
  expect(result.capacity).toBe(3);
  expect(result.weight).toBe(42);
});

test("manual overrides cannot remove the external acceptance marker", () => {
  const result = classifyTestSource("backend/tests/host.test.ts", "// @external-acceptance-file", {
    tags: ["pure"],
    lane: "fast",
  });
  expect(result.tags).toEqual(["pure", "external"]);
});

test("classifies global mocks and large byte fixtures", () => {
  const result = classifyTestSource(
    "frontend/tests/archive-import.test.ts",
    "globalThis.fetch = fake; const bytes = new Uint8Array(8 * 1024 * 1024);",
  );
  expect(result.tags).toEqual(expect.arrayContaining(["global-mock", "large-io"]));
  expect(result.locks).toEqual(expect.arrayContaining(["global-mock", "large-io"]));
  expect(result.capacity).toBe(1);
});

test("classifyTestFiles preserves order and normalizes path separators", () => {
  const result = classifyTestFiles([
    { path: ".\\backend\\tests\\one.test.ts", source: "" },
    { path: "backend/tests/two.test.ts", source: "new SqliteStore(path)" },
  ]);
  expect(result.map(item => item.path)).toEqual(["backend/tests/one.test.ts", "backend/tests/two.test.ts"]);
  expect(result[1]?.tags).toContain("sqlite");
});

test("loadTestManifest reads absolute files and returns repository-relative paths", () => {
  const root = mkdtempSync(join(tmpdir(), "mao-test-manifest-"));
  try {
    const file = join(root, "backend", "tests", "sample.test.ts");
    mkdirSync(join(root, "backend", "tests"), { recursive: true });
    writeFileSync(file, "await startServer();", "utf8");
    const [entry] = loadTestManifest(root, [file]);
    expect(entry).toMatchObject({ path: "backend/tests/sample.test.ts", lane: "loopback", pool: "loopback" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

