import { testResourceCapacity, type TestManifestEntry, type TestResourceLock } from "./test-manifest";

export type TestShard = {
  id: string;
  entries: readonly TestManifestEntry[];
  /** Optional precomputed lock set. Derived from entries when omitted. */
  locks?: readonly string[];
};

export type LockSchedulerOptions = {
  workers?: number;
  capacities?: Readonly<Record<string, number>>;
  /** External acceptance entries are excluded by default. */
  includeExternal?: boolean;
};

export type ShardRunResult<T> = {
  shard: TestShard;
  status: "fulfilled" | "rejected";
  value?: T;
  reason?: unknown;
};

type PreparedShard = TestShard & { entries: TestManifestEntry[]; locks: string[] };

function normalizeShard(shard: TestShard, includeExternal: boolean): PreparedShard | undefined {
  const entries = includeExternal ? [...shard.entries] : shard.entries.filter(entry => !entry.tags.includes("external"));
  if (!entries.length) return undefined;
  const locks = [...new Set([...entries.flatMap(entry => entry.locks), ...(shard.locks ?? [])].map(String))].sort();
  return { ...shard, entries, locks };
}

function capacitiesFor(options: LockSchedulerOptions): Readonly<Record<string, number>> {
  return options.capacities ?? (testResourceCapacity as Readonly<Record<string, number>>);
}

function prepareShards(shards: readonly TestShard[], options: LockSchedulerOptions): PreparedShard[] {
  const capacities = capacitiesFor(options);
  const prepared = shards
    .map(shard => normalizeShard(shard, options.includeExternal ?? false))
    .filter((shard): shard is PreparedShard => shard !== undefined)
    .sort((left, right) => left.id.localeCompare(right.id));
  for (const shard of prepared) {
    for (const lock of shard.locks) {
      const capacity = capacities[lock];
      if (!Number.isInteger(capacity) || capacity < 1) {
        throw new Error(`Unknown or invalid test resource lock: ${lock}`);
      }
    }
  }
  return prepared;
}

/**
 * Build deterministic execution batches. Shards in one batch never exceed a
 * worker or resource-lock capacity. External entries are omitted by default.
 */
export function planShardBatches(shards: readonly TestShard[], options: LockSchedulerOptions = {}): TestShard[][] {
  const workers = options.workers ?? 1;
  if (!Number.isInteger(workers) || workers < 1) throw new Error("workers must be a positive integer");
  const capacities = capacitiesFor(options);
  const prepared = prepareShards(shards, options);
  const batches: PreparedShard[][] = [];
  for (const shard of prepared) {
    let target: PreparedShard[] | undefined;
    for (const batch of batches) {
      if (batch.length >= workers) continue;
      const usage = new Map<string, number>();
      for (const current of batch) for (const lock of current.locks) usage.set(lock, (usage.get(lock) ?? 0) + 1);
      if (shard.locks.every(lock => (usage.get(lock) ?? 0) + 1 <= capacities[lock])) {
        target = batch;
        break;
      }
    }
    if (!target) {
      target = [];
      batches.push(target);
    }
    target.push(shard);
  }
  return batches.map(batch => batch.map(({ id, entries, locks }) => ({ id, entries, locks })));
}

/**
 * Execute shards with worker and per-lock limits. Lock counters are released
 * in a finally path, including when a shard rejects.
 */
export async function runLockAwareShards<T>(
  shards: readonly TestShard[],
  execute: (shard: TestShard) => Promise<T> | T,
  options: LockSchedulerOptions = {},
): Promise<ShardRunResult<T>[]> {
  const workers = options.workers ?? 1;
  if (!Number.isInteger(workers) || workers < 1) throw new Error("workers must be a positive integer");
  const capacities = capacitiesFor(options);
  const pending = prepareShards(shards, options);
  const results: ShardRunResult<T>[] = [];
  const active = new Set<Promise<void>>();
  const usage = new Map<string, number>();

  const canStart = (shard: PreparedShard): boolean => active.size < workers && shard.locks.every(lock => (usage.get(lock) ?? 0) + 1 <= capacities[lock]);
  const start = (shard: PreparedShard): void => {
    for (const lock of shard.locks) usage.set(lock, (usage.get(lock) ?? 0) + 1);
    const task = Promise.resolve()
      .then(() => execute(shard))
      .then(
        value => results.push({ shard, status: "fulfilled", value }),
        reason => results.push({ shard, status: "rejected", reason }),
      )
      .finally(() => {
        for (const lock of shard.locks) {
          const next = (usage.get(lock) ?? 1) - 1;
          if (next <= 0) usage.delete(lock); else usage.set(lock, next);
        }
        active.delete(task);
      });
    active.add(task);
  };

  while (pending.length || active.size) {
    let started = false;
    for (let index = 0; index < pending.length;) {
      if (!canStart(pending[index])) {
        index += 1;
        continue;
      }
      const [shard] = pending.splice(index, 1);
      start(shard);
      started = true;
    }
    if (active.size && (!started || active.size >= workers || pending.some(shard => !canStart(shard)))) {
      await Promise.race(active);
    }
  }
  return results.sort((left, right) => left.shard.id.localeCompare(right.shard.id));
}

/** Validate that every eligible entry appears in exactly one shard. */
export function assertExactShardCoverage(shards: readonly TestShard[], entries: readonly TestManifestEntry[], options: LockSchedulerOptions = {}): void {
  const expected = entries.filter(entry => options.includeExternal || !entry.tags.includes("external")).map(entry => entry.path).sort();
  const actual = shards.flatMap(shard => (options.includeExternal ? shard.entries : shard.entries.filter(entry => !entry.tags.includes("external")))).map(entry => entry.path).sort();
  if (actual.length !== expected.length || actual.some((path, index) => path !== expected[index])) {
    throw new Error(`Acceptance shard coverage mismatch: expected ${expected.length} entries, got ${actual.length}`);
  }
}

export type { TestManifestEntry, TestResourceLock };

