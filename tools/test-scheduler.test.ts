import { expect, test } from "bun:test";
import { assertExactShardCoverage, planShardBatches, runLockAwareShards, type TestShard } from "./test-scheduler";
import { classifyTestSource } from "./test-manifest";

const entry = (path: string, source = "") => classifyTestSource(path, source);
const shard = (id: string, ...entries: ReturnType<typeof entry>[]): TestShard => ({ id, entries });

test("plans different resource pools in parallel", () => {
  const archive = shard("archive", entry("archive.test.ts", "writeBusinessTar()"));
  const process = shard("process", entry("process.test.ts", "Bun.spawn([])"));
  const batches = planShardBatches([process, archive], { workers: 2 });
  expect(batches).toHaveLength(1);
  expect(batches[0]?.map(item => item.id)).toEqual(["archive", "process"]);
});

test("does not plan two archive shards in one batch", () => {
  const first = shard("a", entry("a.test.ts", "writeBusinessTar()"));
  const second = shard("b", entry("b.test.ts", "writeBusinessZip()"));
  const batches = planShardBatches([second, first], { workers: 2 });
  expect(batches).toHaveLength(2);
  expect(batches.every(batch => batch.length === 1)).toBe(true);
});

test("respects lock capacities greater than one", () => {
  const first = shard("a", entry("a.test.ts", "new SqliteStore(path)"));
  const second = shard("b", entry("b.test.ts", "new SqliteStore(path)"));
  const third = shard("c", entry("c.test.ts", "new SqliteStore(path)"));
  const batches = planShardBatches([first, second, third], { workers: 3 });
  expect(batches[0]?.map(item => item.id)).toEqual(["a", "b"]);
  expect(batches).toHaveLength(2);
});

test("a multi-lock shard conflicts with either lock", () => {
  const combined = shard("combined", entry("combined.test.ts", "new SqliteStore(path); writeBusinessTar()"));
  const archive = shard("archive", entry("archive.test.ts", "writeBusinessZip()"));
  const sqlite = shard("sqlite", entry("sqlite.test.ts", "new SqliteStore(path)"));
  const batches = planShardBatches([combined, archive, sqlite], { workers: 3 });
  expect(batches.every(batch => !batch.some(item => item.id === "combined" && batch.length > 1))).toBe(true);
});

test("unknown locks fail closed", () => {
  const unknown = { id: "unknown", entries: [entry("unknown.test.ts")], locks: ["new-lock"] } satisfies TestShard;
  expect(() => planShardBatches([unknown], { workers: 1 })).toThrow(/Unknown or invalid test resource lock/);
});

test("external entries are excluded and coverage is exact", () => {
  const pure = entry("pure.test.ts");
  const external = classifyTestSource("external.test.ts", "// @external-acceptance-file");
  const shards = [shard("one", pure), shard("external", external)];
  assertExactShardCoverage(shards, [pure, external]);
  expect(planShardBatches(shards, { workers: 2 })).toEqual([[expect.objectContaining({ id: "one" })]]);
});

test("failed shard releases locks before the next shard starts", async () => {
  const first = shard("a", entry("a.test.ts", "writeBusinessTar()"));
  const second = shard("b", entry("b.test.ts", "writeBusinessZip()"));
  const events: string[] = [];
  const results = await runLockAwareShards([first, second], async current => {
    events.push(`start:${current.id}`);
    if (current.id === "a") throw new Error("boom");
    events.push(`end:${current.id}`);
    return current.id;
  }, { workers: 1 });
  expect(results.map(result => [result.shard.id, result.status])).toEqual([["a", "rejected"], ["b", "fulfilled"]]);
  expect(events).toEqual(["start:a", "start:b", "end:b"]);
});

test("unknown entry locks fail closed despite a shard override", () => {
  const unknownEntry = { ...entry("unknown-entry.test.ts"), locks: ["unregistered-lock"] } as ReturnType<typeof entry>;
  expect(() => planShardBatches([{ id: "override", entries: [unknownEntry], locks: [] }], { workers: 1 })).toThrow(/Unknown or invalid test resource lock/);
});

test("all entries occur exactly once across shard coverage", () => {
  const entries = [entry("a.test.ts"), entry("b.test.ts", "new SqliteStore(path)"), entry("c.test.ts", "writeBusinessTar()")];
  const shards = [shard("first", entries[0]!, entries[1]!), shard("second", entries[2]!)];
  expect(() => assertExactShardCoverage(shards, entries)).not.toThrow();
  expect(() => assertExactShardCoverage([shard("duplicate", entries[0]!), ...shards], entries)).toThrow(/coverage mismatch/);
});
