import type { AsyncStateDatabase, StateDatabase } from "./state-database";

/** Durable schema for MCU signal subscriptions, events and independent deliveries. */
const perceptionSignalMigrationStatements = [
`CREATE TABLE IF NOT EXISTS perception_signal_subscriptions (
  subscription_id VARCHAR(128) PRIMARY KEY,
  scope_json TEXT NOT NULL,
  lease_id VARCHAR(128) NOT NULL,
  surface_id VARCHAR(128) NOT NULL,
  kind VARCHAR(16) NOT NULL,
  source_generation VARCHAR(256) NOT NULL,
  target_json TEXT NOT NULL,
  condition_json TEXT NOT NULL,
  debounce_json TEXT NOT NULL,
  dispatch_json TEXT NOT NULL,
  merge_window_ms BIGINT NOT NULL,
  status VARCHAR(32) NOT NULL,
  baseline VARCHAR(32) NOT NULL,
  origin VARCHAR(255),
  max_chain_depth INTEGER NOT NULL,
  self_trigger_policy VARCHAR(16) NOT NULL,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);`,
`CREATE INDEX IF NOT EXISTS perception_signal_subscriptions_scope
  ON perception_signal_subscriptions(scope_json, source_generation, status);`,
`CREATE TABLE IF NOT EXISTS perception_signal_events (
  event_id VARCHAR(128) PRIMARY KEY,
  subscription_id VARCHAR(128) NOT NULL,
  event_key VARCHAR(512) NOT NULL,
  signal VARCHAR(255) NOT NULL,
  state VARCHAR(16) NOT NULL,
  priority VARCHAR(2) NOT NULL,
  source_generation VARCHAR(256) NOT NULL,
  frame_id BIGINT,
  structure_revision BIGINT,
  observed_at BIGINT NOT NULL,
  causation_id VARCHAR(128),
  origin VARCHAR(255),
  chain_depth INTEGER NOT NULL,
  max_chain_depth INTEGER NOT NULL,
  coalesced_count BIGINT NOT NULL DEFAULT 0,
  payload_json TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  FOREIGN KEY(subscription_id) REFERENCES perception_signal_subscriptions(subscription_id) ON DELETE CASCADE
);`,
`CREATE INDEX IF NOT EXISTS perception_signal_events_subscription
  ON perception_signal_events(subscription_id, observed_at, event_id);`,
`CREATE INDEX IF NOT EXISTS perception_signal_events_merge
  ON perception_signal_events(subscription_id, event_key, observed_at);`,
`CREATE TABLE IF NOT EXISTS perception_signal_deliveries (
  delivery_id VARCHAR(128) PRIMARY KEY,
  event_id VARCHAR(128) NOT NULL,
  recipient_kind VARCHAR(16) NOT NULL,
  recipient_id VARCHAR(255) NOT NULL,
  recipient_session VARCHAR(255),
  policy VARCHAR(32) NOT NULL,
  idempotency_key VARCHAR(512) NOT NULL,
  status VARCHAR(16) NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at BIGINT,
  last_error TEXT,
  claim_token VARCHAR(128),
  claimed_at BIGINT,
  claim_expires_at BIGINT,
  claimed_by VARCHAR(255),
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  UNIQUE(event_id, recipient_kind, recipient_id, recipient_session),
  UNIQUE(idempotency_key),
  FOREIGN KEY(event_id) REFERENCES perception_signal_events(event_id) ON DELETE CASCADE
);`,
`CREATE INDEX IF NOT EXISTS perception_signal_deliveries_pending
  ON perception_signal_deliveries(status, next_attempt_at, created_at);`,
];

export const perceptionSignalsSchema = perceptionSignalMigrationStatements.join("\n");

const eventTable = `CREATE TABLE perception_signal_events_rebuild (
  event_id VARCHAR(128) PRIMARY KEY,
  subscription_id VARCHAR(128) NOT NULL,
  event_key VARCHAR(512) NOT NULL,
  signal VARCHAR(255) NOT NULL,
  state VARCHAR(16) NOT NULL,
  priority VARCHAR(2) NOT NULL,
  source_generation VARCHAR(256) NOT NULL,
  frame_id BIGINT,
  structure_revision BIGINT,
  observed_at BIGINT NOT NULL,
  causation_id VARCHAR(128),
  origin VARCHAR(255),
  chain_depth INTEGER NOT NULL,
  max_chain_depth INTEGER NOT NULL,
  coalesced_count BIGINT NOT NULL DEFAULT 0,
  payload_json TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  FOREIGN KEY(subscription_id) REFERENCES perception_signal_subscriptions(subscription_id) ON DELETE CASCADE
)`;
function repairLegacyEventUniqueness(db: StateDatabase): void {
  if (db.dialect === "sqlite" || db.dialect === undefined) {
    const row = db.query<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get("perception_signal_events");
    if (!row?.sql || !/UNIQUE\s*\(\s*subscription_id\s*,\s*event_key\s*\)/i.test(row.sql)) return;
    // SQLite cannot drop an unnamed table constraint. Rebuild only this table
    // and keep all existing event IDs and delivery foreign keys intact.
    db.exec("PRAGMA foreign_keys=OFF");
    try {
      db.transaction(() => {
        db.exec(eventTable);
        db.exec("INSERT INTO perception_signal_events_rebuild(event_id,subscription_id,event_key,signal,state,priority,source_generation,frame_id,structure_revision,observed_at,causation_id,origin,chain_depth,max_chain_depth,coalesced_count,payload_json,created_at) SELECT event_id,subscription_id,event_key,signal,state,priority,source_generation,frame_id,structure_revision,observed_at,causation_id,origin,chain_depth,max_chain_depth,coalesced_count,payload_json,created_at FROM perception_signal_events");
        db.exec("DROP TABLE perception_signal_events");
        db.exec("ALTER TABLE perception_signal_events_rebuild RENAME TO perception_signal_events");
        db.exec("CREATE INDEX IF NOT EXISTS perception_signal_events_subscription ON perception_signal_events(subscription_id, observed_at, event_id)");
        db.exec("CREATE INDEX IF NOT EXISTS perception_signal_events_merge ON perception_signal_events(subscription_id, event_key, observed_at)");
      }).immediate();
    } finally {
      db.exec("PRAGMA foreign_keys=ON");
    }
    return;
  }
}

async function repairLegacyEventUniquenessAsync(db: AsyncStateDatabase): Promise<void> {
  if (db.dialect === "sqlite" || db.dialect === undefined) {
    const row = await db.query<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get("perception_signal_events");
    if (!row?.sql || !/UNIQUE\s*\(\s*subscription_id\s*,\s*event_key\s*\)/i.test(row.sql)) return;
    await db.exec("PRAGMA foreign_keys=OFF");
    try {
      await db.transaction(async tx => {
        await tx.exec(eventTable);
        await tx.exec("INSERT INTO perception_signal_events_rebuild(event_id,subscription_id,event_key,signal,state,priority,source_generation,frame_id,structure_revision,observed_at,causation_id,origin,chain_depth,max_chain_depth,coalesced_count,payload_json,created_at) SELECT event_id,subscription_id,event_key,signal,state,priority,source_generation,frame_id,structure_revision,observed_at,causation_id,origin,chain_depth,max_chain_depth,coalesced_count,payload_json,created_at FROM perception_signal_events");
        await tx.exec("DROP TABLE perception_signal_events");
        await tx.exec("ALTER TABLE perception_signal_events_rebuild RENAME TO perception_signal_events");
        await tx.exec("CREATE INDEX IF NOT EXISTS perception_signal_events_subscription ON perception_signal_events(subscription_id, observed_at, event_id)");
        await tx.exec("CREATE INDEX IF NOT EXISTS perception_signal_events_merge ON perception_signal_events(subscription_id, event_key, observed_at)");
      });
    } finally {
      await db.exec("PRAGMA foreign_keys=ON");
    }
    return;
  }
}

export function migratePerceptionSignals(db: StateDatabase): void {
  for (const statement of perceptionSignalMigrationStatements) db.exec(statement);
  for (const statement of [
    "ALTER TABLE perception_signal_deliveries ADD COLUMN claim_token VARCHAR(128)",
    "ALTER TABLE perception_signal_deliveries ADD COLUMN claimed_at BIGINT",
    "ALTER TABLE perception_signal_deliveries ADD COLUMN claim_expires_at BIGINT",
    "ALTER TABLE perception_signal_deliveries ADD COLUMN claimed_by VARCHAR(255)",
  ]) { try { db.exec(statement); } catch { /* Column already exists. */ } }
  repairLegacyEventUniqueness(db);
}

export async function migratePerceptionSignalsAsync(db: AsyncStateDatabase): Promise<void> {
  for (const statement of perceptionSignalMigrationStatements) await db.exec(statement);
  for (const statement of [
    "ALTER TABLE perception_signal_deliveries ADD COLUMN claim_token VARCHAR(128)",
    "ALTER TABLE perception_signal_deliveries ADD COLUMN claimed_at BIGINT",
    "ALTER TABLE perception_signal_deliveries ADD COLUMN claim_expires_at BIGINT",
    "ALTER TABLE perception_signal_deliveries ADD COLUMN claimed_by VARCHAR(255)",
  ]) { try { await db.exec(statement); } catch { /* Column already exists. */ } }
  await repairLegacyEventUniquenessAsync(db);
}
