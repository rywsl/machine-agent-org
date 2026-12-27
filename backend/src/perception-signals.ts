import { randomUuid } from "./legacy/foundation";
import type { AsyncStateDatabase, StateDatabase } from "./state-database";
import { migratePerceptionSignals, migratePerceptionSignalsAsync } from "./perception-signals-migration";
import type { PerceptionEventScope, PerceptionPriority } from "./perception-events";

export type PerceptionSignalConditionKind =
  | "object_visible"
  | "object_hidden"
  | "property_changed"
  | "relation_verified"
  | "relation_revoked"
  | "state_entered"
  | "state_exited"
  | "threshold_crossed"
  | "dialog_appeared"
  | "observation_lost";

export type PerceptionSignalTarget = Readonly<{
  objectId?: string;
  instanceId?: string;
  relationId?: string;
  structureRevision?: number;
  sourceGeneration: string;
}>;

export type PerceptionSignalCondition = Readonly<{
  kind: PerceptionSignalConditionKind;
  field?: string;
  value?: unknown;
  enter?: number;
  exit?: number;
}>;

export type PerceptionSignalDebounce = Readonly<{
  stableForMs: number;
  clearForMs: number;
  cooldownMs: number;
  minSamples: number;
  mode: "edge";
}>;

export type PerceptionSignalRecipient = Readonly<
  | { kind: "script"; id: string; policy?: "invoke" }
  | { kind: "agent"; id?: string; session?: string; policy: "notify_agent" | "wake_agent" }
  | { kind: "harness"; id?: string; session?: string; policy: "notify_agent" | "wake_agent" }
>;

export type PerceptionSignalSubscriptionStatus =
  | "baseline_pending"
  | "active"
  | "paused"
  | "uncertain"
  | "circuit_open"
  | "closed"
  | "expired";

export type PerceptionSignalEventState = "VERIFIED" | "UNCERTAIN" | "EXPIRED";
export type PerceptionSignalDeliveryStatus =
  | "PENDING"
  | "DELIVERED"
  | "ACCEPTED"
  | "COMPLETED"
  | "FAILED"
  | "RETRYING"
  | "DROPPED";

export type PerceptionSignalSubscription = Readonly<{
  subscriptionId: string;
  scope: PerceptionEventScope;
  leaseId: string;
  surfaceId: string;
  kind: "desktop" | "browser";
  sourceGeneration: string;
  target: PerceptionSignalTarget;
  condition: PerceptionSignalCondition;
  debounce: PerceptionSignalDebounce;
  dispatch: readonly PerceptionSignalRecipient[];
  mergeWindowMs: number;
  status: PerceptionSignalSubscriptionStatus;
  baseline: "pending" | "established";
  origin?: string;
  maxChainDepth: number;
  selfTriggerPolicy: "allow" | "ignore" | "pause";
  createdAt: number;
  updatedAt: number;
}>;

export type PerceptionSignalEvent = Readonly<{
  eventId: string;
  subscriptionId: string;
  eventKey: string;
  signal: string;
  state: PerceptionSignalEventState;
  priority: PerceptionPriority;
  sourceGeneration: string;
  frameId?: number;
  structureRevision?: number;
  observedAt: number;
  causationId?: string;
  origin?: string;
  chainDepth: number;
  maxChainDepth: number;
  coalescedCount: number;
  payload: Record<string, unknown>;
  createdAt: number;
}>;

export type PerceptionSignalDelivery = Readonly<{
  deliveryId: string;
  eventId: string;
  recipientKind: PerceptionSignalRecipient["kind"];
  recipientId: string;
  recipientSession?: string;
  policy: string;
  idempotencyKey: string;
  status: PerceptionSignalDeliveryStatus;
  attempts: number;
  claimToken?: string;
  claimedAt?: number;
  claimExpiresAt?: number;
  claimedBy?: string;
  nextAttemptAt?: number;
  lastError?: string;
  createdAt: number;
  updatedAt: number;
}>;

/** A confirmed edge emitted by the private MCU collector. Raw frames and
 * sampling details never cross this boundary. */
export type PerceptionSignalSourceEvent = Readonly<{
  subscriptionId: string;
  eventKey: string;
  signal: string;
  state?: PerceptionSignalEventState;
  priority?: PerceptionPriority;
  sourceGeneration: string;
  frameId?: number;
  structureRevision?: number;
  observedAt?: number;
  causationId?: string;
  origin?: string;
  chainDepth?: number;
  payload?: Record<string, unknown>;
}>;

export type PerceptionSignalRegistrationResult = Readonly<{
  baseline: "pending" | "established";
}>;

export type CreatePerceptionSignalInput = Readonly<{
  scope: PerceptionEventScope;
  leaseId: string;
  surfaceId: string;
  kind?: "desktop" | "browser";
  sourceGeneration: string;
  target: PerceptionSignalTarget;
  condition: PerceptionSignalCondition;
  debounce?: Partial<PerceptionSignalDebounce>;
  dispatch: readonly PerceptionSignalRecipient[];
  mergeWindowMs?: number;
  origin?: string;
  maxChainDepth?: number;
  selfTriggerPolicy?: "allow" | "ignore" | "pause";
  baseline?: "pending" | "established";
}>;

export type AppendPerceptionSignalInput = Readonly<{
  subscriptionId: string;
  eventKey: string;
  signal: string;
  state?: PerceptionSignalEventState;
  priority?: PerceptionPriority;
  sourceGeneration: string;
  frameId?: number;
  structureRevision?: number;
  observedAt: number;
  causationId?: string;
  origin?: string;
  chainDepth?: number;
  payload?: Record<string, unknown>;
}>;

export type SignalAppendResult = Readonly<{
  status: "created" | "coalesced" | "suppressed" | "circuit_open";
  event?: PerceptionSignalEvent;
  deliveries: readonly PerceptionSignalDelivery[];
}>;

export type PerceptionSignalDeliveryOutcome = Readonly<{
  status: Exclude<PerceptionSignalDeliveryStatus, "PENDING" | "DELIVERED">;
  claimToken?: string;
  error?: string;
  nextAttemptAt?: number;
}>;

export interface PerceptionSignalStore {
  create(input: CreatePerceptionSignalInput, now: number): PerceptionSignalSubscription;
  get(subscriptionId: string): PerceptionSignalSubscription | undefined;
  updateStatus(subscriptionId: string, status: PerceptionSignalSubscriptionStatus, now: number): PerceptionSignalSubscription;
  establishBaseline(subscriptionId: string, now: number): PerceptionSignalSubscription;
  append(input: AppendPerceptionSignalInput, now: number): SignalAppendResult;
  listPending(now: number, limit: number): PerceptionSignalDelivery[];
  listRecipientPending(recipientKind: PerceptionSignalRecipient["kind"], recipientId: string, recipientSession: string | undefined, now: number, limit: number): PerceptionSignalDelivery[];
  getDelivery(deliveryId: string): PerceptionSignalDelivery | undefined;
  getEvent(eventId: string): PerceptionSignalEvent | undefined;
  claim(deliveryId: string, now: number, claimedBy?: string): PerceptionSignalDelivery | undefined;
  settle(deliveryId: string, outcome: PerceptionSignalDeliveryOutcome, now: number): PerceptionSignalDelivery;
  closeForSource(subscriptionId: string, sourceGeneration: string, now: number): PerceptionSignalSubscription;
}

export type Awaitable<T> = T | Promise<T>;

export interface AsyncPerceptionSignalStore {
  create(input: CreatePerceptionSignalInput, now: number): Promise<PerceptionSignalSubscription>;
  get(subscriptionId: string): Promise<PerceptionSignalSubscription | undefined>;
  updateStatus(subscriptionId: string, status: PerceptionSignalSubscriptionStatus, now: number): Promise<PerceptionSignalSubscription>;
  establishBaseline(subscriptionId: string, now: number): Promise<PerceptionSignalSubscription>;
  append(input: AppendPerceptionSignalInput, now: number): Promise<SignalAppendResult>;
  listPending(now: number, limit: number): Promise<PerceptionSignalDelivery[]>;
  listRecipientPending(recipientKind: PerceptionSignalRecipient["kind"], recipientId: string, recipientSession: string | undefined, now: number, limit: number): Promise<PerceptionSignalDelivery[]>;
  getDelivery(deliveryId: string): Promise<PerceptionSignalDelivery | undefined>;
  getEvent(eventId: string): Promise<PerceptionSignalEvent | undefined>;
  claim(deliveryId: string, now: number, claimedBy?: string): Promise<PerceptionSignalDelivery | undefined>;
  settle(deliveryId: string, outcome: PerceptionSignalDeliveryOutcome, now: number): Promise<PerceptionSignalDelivery>;
  closeForSource(subscriptionId: string, sourceGeneration: string, now: number): Promise<PerceptionSignalSubscription>;
}

const conditionKinds = new Set<PerceptionSignalConditionKind>([
  "object_visible", "object_hidden", "property_changed", "relation_verified", "relation_revoked",
  "state_entered", "state_exited", "threshold_crossed", "dialog_appeared", "observation_lost",
]);
const priorities = new Set<PerceptionPriority>(["P0", "P1", "P2", "P3", "P4"]);
const recipientKinds = new Set(["script", "agent", "harness"]);
const recipientPolicies = new Set(["invoke", "notify_agent", "wake_agent"]);
const stateValues = new Set<PerceptionSignalEventState>(["VERIFIED", "UNCERTAIN", "EXPIRED"]);
const finite = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value);
const text = (value: unknown, max = 512): value is string => typeof value === "string" && value.length > 0 && value.length <= max;
const json = (value: unknown) => JSON.stringify(value ?? {});
const parse = <T>(value: unknown, fallback: T): T => {
  try { return typeof value === "string" ? JSON.parse(value) as T : value as T; } catch { return fallback; }
};

function validateTarget(target: PerceptionSignalTarget) {
  if (!target || !text(target.sourceGeneration, 256)) throw new Error("PERCEPTION_SIGNAL_TARGET_INVALID");
  for (const key of ["objectId", "instanceId", "relationId"] as const) {
    if (target[key] !== undefined && !text(target[key])) throw new Error("PERCEPTION_SIGNAL_TARGET_INVALID");
  }
  if (target.structureRevision !== undefined && (!finite(target.structureRevision) || target.structureRevision < 0))
    throw new Error("PERCEPTION_SIGNAL_TARGET_INVALID");
}

function validateCondition(condition: PerceptionSignalCondition) {
  if (!condition || !conditionKinds.has(condition.kind)) throw new Error("PERCEPTION_SIGNAL_CONDITION_INVALID");
  if (condition.field !== undefined && !text(condition.field, 128)) throw new Error("PERCEPTION_SIGNAL_CONDITION_INVALID");
  for (const key of ["enter", "exit"] as const) {
    if (condition[key] !== undefined && (typeof condition[key] !== "number" || !Number.isFinite(condition[key])))
      throw new Error("PERCEPTION_SIGNAL_CONDITION_INVALID");
  }
  if (condition.kind === "threshold_crossed" && (condition.enter === undefined || condition.exit === undefined))
    throw new Error("PERCEPTION_SIGNAL_CONDITION_INVALID");
}

function normalizeDebounce(input?: Partial<PerceptionSignalDebounce>): PerceptionSignalDebounce {
  const value = {
    stableForMs: input?.stableForMs ?? 500,
    clearForMs: input?.clearForMs ?? 1_000,
    cooldownMs: input?.cooldownMs ?? 5_000,
    minSamples: input?.minSamples ?? 3,
    mode: input?.mode ?? "edge",
  };
  if (![value.stableForMs, value.clearForMs, value.cooldownMs, value.minSamples].every(value => finite(value) && value >= 0) ||
      value.stableForMs > 86_400_000 || value.clearForMs > 86_400_000 || value.cooldownMs > 86_400_000 || value.minSamples > 10_000 || value.mode !== "edge")
    throw new Error("PERCEPTION_SIGNAL_DEBOUNCE_INVALID");
  return Object.freeze(value);
}

function normalizeRecipients(input: readonly PerceptionSignalRecipient[]) {
  if (!Array.isArray(input) || input.length < 1 || input.length > 128) throw new Error("PERCEPTION_SIGNAL_DISPATCH_INVALID");
  const unique = new Map<string, PerceptionSignalRecipient>();
  for (const recipient of input) {
    if (!recipient || !recipientKinds.has(recipient.kind) || !text(recipient.id ?? "signal-default", 255))
      throw new Error("PERCEPTION_SIGNAL_DISPATCH_INVALID");
    const policy = recipient.policy ?? (recipient.kind === "script" ? "invoke" : "notify_agent");
    if (!recipientPolicies.has(policy) || recipient.kind === "script" && policy !== "invoke")
      throw new Error("PERCEPTION_SIGNAL_DISPATCH_INVALID");
    if ("session" in recipient && recipient.session !== undefined && !text(recipient.session, 255)) throw new Error("PERCEPTION_SIGNAL_DISPATCH_INVALID");
    const normalized = Object.freeze({ ...recipient, id: recipient.id ?? "signal-default", policy }) as PerceptionSignalRecipient;
    const key = [normalized.kind, normalized.id ?? "", "session" in normalized ? normalized.session ?? "" : "", normalized.policy].join("\u0000");
    unique.set(key, normalized);
  }
  return Object.freeze([...unique.values()]);
}

function normalizeCreate(input: CreatePerceptionSignalInput, now: number): CreatePerceptionSignalInput & {
  kind: "desktop" | "browser"; debounce: PerceptionSignalDebounce; dispatch: readonly PerceptionSignalRecipient[];
  mergeWindowMs: number; maxChainDepth: number; selfTriggerPolicy: "allow" | "ignore" | "pause";
  baseline: "pending" | "established";
} {
  if (!text(input.leaseId, 128) || !text(input.surfaceId, 128) || !text(input.sourceGeneration, 256))
    throw new Error("PERCEPTION_SIGNAL_SUBSCRIPTION_INVALID");
  validateTarget(input.target);
  validateCondition(input.condition);
  const mergeWindowMs = input.mergeWindowMs ?? 1_000;
  const maxChainDepth = input.maxChainDepth ?? 8;
  if (!finite(mergeWindowMs) || mergeWindowMs < 0 || mergeWindowMs > 86_400_000 || !finite(maxChainDepth) || maxChainDepth < 0 || maxChainDepth > 64)
    throw new Error("PERCEPTION_SIGNAL_SUBSCRIPTION_INVALID");
  if (input.origin !== undefined && !text(input.origin, 255)) throw new Error("PERCEPTION_SIGNAL_SUBSCRIPTION_INVALID");
  const selfTriggerPolicy = input.selfTriggerPolicy ?? "ignore";
  if (!["allow", "ignore", "pause"].includes(selfTriggerPolicy)) throw new Error("PERCEPTION_SIGNAL_SUBSCRIPTION_INVALID");
  return {
    ...input,
    kind: input.kind ?? "desktop",
    debounce: normalizeDebounce(input.debounce),
    dispatch: normalizeRecipients(input.dispatch),
    mergeWindowMs,
    maxChainDepth,
    selfTriggerPolicy,
    baseline: input.baseline ?? "pending",
  };
}

function parseSubscription(row: Record<string, unknown>): PerceptionSignalSubscription {
  return Object.freeze({
    subscriptionId: String(row.subscription_id), scope: parse<PerceptionEventScope>(row.scope_json, {}), leaseId: String(row.lease_id),
    surfaceId: String(row.surface_id), kind: row.kind === "browser" ? "browser" : "desktop",
    sourceGeneration: String(row.source_generation), target: parse<PerceptionSignalTarget>(row.target_json, { sourceGeneration: String(row.source_generation) }), condition: parse<PerceptionSignalCondition>(row.condition_json, { kind: "object_visible" }),
    debounce: parse<PerceptionSignalDebounce>(row.debounce_json, normalizeDebounce()), dispatch: parse<readonly PerceptionSignalRecipient[]>(row.dispatch_json, []),
    mergeWindowMs: Number(row.merge_window_ms), status: String(row.status) as PerceptionSignalSubscriptionStatus,
    baseline: row.baseline === "established" ? "established" : "pending", origin: row.origin == null ? undefined : String(row.origin),
    maxChainDepth: Number(row.max_chain_depth), selfTriggerPolicy: String(row.self_trigger_policy) as PerceptionSignalSubscription["selfTriggerPolicy"],
    createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
  });
}

function parseEvent(row: Record<string, unknown>): PerceptionSignalEvent {
  const payload = parse<Record<string, unknown>>(row.payload_json, {});
  return Object.freeze({
    eventId: String(row.event_id), subscriptionId: String(row.subscription_id), eventKey: String(row.event_key), signal: String(row.signal),
    state: String(row.state) as PerceptionSignalEventState, priority: String(row.priority) as PerceptionPriority,
    sourceGeneration: String(row.source_generation), ...(row.frame_id == null ? {} : { frameId: Number(row.frame_id) }),
    ...(row.structure_revision == null ? {} : { structureRevision: Number(row.structure_revision) }), observedAt: Number(row.observed_at),
    ...(row.causation_id == null ? {} : { causationId: String(row.causation_id) }), ...(row.origin == null ? {} : { origin: String(row.origin) }),
    chainDepth: Number(row.chain_depth), maxChainDepth: Number(row.max_chain_depth), coalescedCount: Number(row.coalesced_count ?? 0),
    payload, createdAt: Number(row.created_at),
  });
}

function parseDelivery(row: Record<string, unknown>): PerceptionSignalDelivery {
  return Object.freeze({
    deliveryId: String(row.delivery_id), eventId: String(row.event_id), recipientKind: String(row.recipient_kind) as PerceptionSignalRecipient["kind"],
    recipientId: String(row.recipient_id), ...(row.recipient_session == null ? {} : { recipientSession: String(row.recipient_session) }),
    policy: String(row.policy), idempotencyKey: String(row.idempotency_key), status: String(row.status) as PerceptionSignalDeliveryStatus,
    attempts: Number(row.attempts), ...(row.next_attempt_at == null ? {} : { nextAttemptAt: Number(row.next_attempt_at) }),
    ...(row.claim_token == null ? {} : { claimToken: String(row.claim_token) }),
    ...(row.claimed_at == null ? {} : { claimedAt: Number(row.claimed_at) }),
    ...(row.claim_expires_at == null ? {} : { claimExpiresAt: Number(row.claim_expires_at) }),
    ...(row.claimed_by == null ? {} : { claimedBy: String(row.claimed_by) }),
    ...(row.last_error == null ? {} : { lastError: String(row.last_error) }), createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
  });
}

function subscriptionRow(input: CreatePerceptionSignalInput & { subscriptionId: string; now: number }) {
  const normalized = normalizeCreate(input, input.now);
  return { normalized, row: [input.subscriptionId, json(normalized.scope), normalized.leaseId, normalized.surfaceId, normalized.kind,
    normalized.sourceGeneration, json(normalized.target), json(normalized.condition), json(normalized.debounce), json(normalized.dispatch),
    normalized.mergeWindowMs, "baseline_pending", normalized.baseline, normalized.origin ?? null, normalized.maxChainDepth,
    normalized.selfTriggerPolicy, input.now, input.now] as const };
}

function appendValidated(input: AppendPerceptionSignalInput, subscription: PerceptionSignalSubscription) {
  if (!text(input.eventKey, 512) || !text(input.signal, 255) || !text(input.sourceGeneration, 256) || input.sourceGeneration !== subscription.sourceGeneration)
    throw new Error("PERCEPTION_SIGNAL_EVENT_INVALID");
  const priority = input.priority ?? "P3";
  const state = input.state ?? "VERIFIED";
  if (!priorities.has(priority) || !stateValues.has(state) || !finite(input.observedAt) || input.observedAt < 0)
    throw new Error("PERCEPTION_SIGNAL_EVENT_INVALID");
  for (const value of [input.frameId, input.structureRevision, input.chainDepth]) if (value !== undefined && (!finite(value) || value < 0)) throw new Error("PERCEPTION_SIGNAL_EVENT_INVALID");
  if (input.causationId !== undefined && !text(input.causationId, 128) || input.origin !== undefined && !text(input.origin, 255))
    throw new Error("PERCEPTION_SIGNAL_EVENT_INVALID");
  const chainDepth = input.chainDepth ?? 0;
  if (chainDepth > subscription.maxChainDepth) return { circuit: true, priority, state, chainDepth } as const;
  if (subscription.selfTriggerPolicy === "ignore" && subscription.origin && input.origin === subscription.origin)
    return { suppressed: true, priority, state, chainDepth } as const;
  return { priority, state, chainDepth } as const;
}

function appendSql(db: StateDatabase, input: AppendPerceptionSignalInput, now: number): SignalAppendResult {
  return db.transaction(() => {
    const row = db.query<Record<string, unknown>>("SELECT * FROM perception_signal_subscriptions WHERE subscription_id=?").get(input.subscriptionId);
    if (!row) throw new Error("PERCEPTION_SIGNAL_SUBSCRIPTION_NOT_FOUND");
    const subscription = parseSubscription(row);
    const checked = appendValidated(input, subscription);
    if (checked.circuit) {
      db.query("UPDATE perception_signal_subscriptions SET status='circuit_open',updated_at=? WHERE subscription_id=?").run(now, subscription.subscriptionId);
      return { status: "circuit_open" as const, deliveries: [] };
    }
    if (checked.suppressed) return { status: "suppressed" as const, deliveries: [] };
    if (subscription.status !== "active" || subscription.baseline !== "established") return { status: "suppressed" as const, deliveries: [] };
    const existing = db.query<Record<string, unknown>>(
      "SELECT * FROM perception_signal_events WHERE subscription_id=? AND event_key=? AND observed_at>=? ORDER BY observed_at DESC LIMIT 1",
    ).get(subscription.subscriptionId, input.eventKey, input.observedAt - subscription.mergeWindowMs);
    if (existing) {
      db.query("UPDATE perception_signal_events SET coalesced_count=coalesced_count+1 WHERE event_id=?").run(existing.event_id);
      const event = parseEvent({ ...existing, coalesced_count: Number(existing.coalesced_count ?? 0) + 1 });
      const deliveries = db.query<Record<string, unknown>>("SELECT * FROM perception_signal_deliveries WHERE event_id=? ORDER BY created_at,delivery_id").all(event.eventId).map(parseDelivery);
      return { status: "coalesced" as const, event, deliveries };
    }
    const eventId = randomUuid();
    db.query(`INSERT INTO perception_signal_events(event_id,subscription_id,event_key,signal,state,priority,source_generation,frame_id,structure_revision,observed_at,causation_id,origin,chain_depth,max_chain_depth,coalesced_count,payload_json,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(eventId, subscription.subscriptionId, input.eventKey, input.signal, checked.state, checked.priority,
      input.sourceGeneration, input.frameId ?? null, input.structureRevision ?? null, input.observedAt, input.causationId ?? null, input.origin ?? null,
      checked.chainDepth, subscription.maxChainDepth, 0, json(input.payload ?? {}), now);
    const recipients = subscription.dispatch;
    for (const recipient of recipients) {
      const recipientId = recipient.id ?? "signal-default";
      const policy = recipient.policy ?? (recipient.kind === "script" ? "invoke" : "notify_agent");
      const recipientSession = "session" in recipient ? recipient.session ?? null : null;
      const idempotencyKey = [eventId, recipient.kind, recipientId, recipientSession ?? "", policy].join(":");
      db.query(`INSERT INTO perception_signal_deliveries(delivery_id,event_id,recipient_kind,recipient_id,recipient_session,policy,idempotency_key,status,attempts,next_attempt_at,last_error,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(randomUuid(), eventId, recipient.kind, recipientId, recipientSession, policy, idempotencyKey, "PENDING", 0, null, null, now, now);
    }
    const created = db.query<Record<string, unknown>>("SELECT * FROM perception_signal_events WHERE event_id=?").get(eventId)!;
    const deliveries = db.query<Record<string, unknown>>("SELECT * FROM perception_signal_deliveries WHERE event_id=? ORDER BY created_at,delivery_id").all(eventId).map(parseDelivery);
    return { status: "created" as const, event: parseEvent(created), deliveries };
  }).immediate();
}

function createSql(db: StateDatabase, input: CreatePerceptionSignalInput, now: number): PerceptionSignalSubscription {
  const subscriptionId = randomUuid();
  const { normalized, row } = subscriptionRow({ ...input, subscriptionId, now });
  db.query(`INSERT INTO perception_signal_subscriptions(subscription_id,scope_json,lease_id,surface_id,kind,source_generation,target_json,condition_json,debounce_json,dispatch_json,merge_window_ms,status,baseline,origin,max_chain_depth,self_trigger_policy,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(...row);
  return parseSubscription({ subscription_id: subscriptionId, scope_json: json(normalized.scope), lease_id: normalized.leaseId, surface_id: normalized.surfaceId,
    kind: normalized.kind, source_generation: normalized.sourceGeneration, target_json: json(normalized.target), condition_json: json(normalized.condition),
    debounce_json: json(normalized.debounce), dispatch_json: json(normalized.dispatch), merge_window_ms: normalized.mergeWindowMs,
    status: "baseline_pending", baseline: normalized.baseline, origin: normalized.origin ?? null, max_chain_depth: normalized.maxChainDepth,
    self_trigger_policy: normalized.selfTriggerPolicy, created_at: now, updated_at: now });
}

const subscriptionStatusTransitions: Record<PerceptionSignalSubscriptionStatus, readonly PerceptionSignalSubscriptionStatus[]> = {
  baseline_pending: ["baseline_pending", "closed", "uncertain"],
  active: ["active", "paused", "uncertain", "closed"],
  paused: ["paused", "active", "closed"],
  uncertain: ["uncertain", "active", "closed"],
  circuit_open: ["circuit_open", "closed"],
  closed: ["closed"],
  expired: ["expired"],
};

function assertSubscriptionStatusTransition(current: unknown, next: PerceptionSignalSubscriptionStatus): asserts current is PerceptionSignalSubscriptionStatus {
  if (typeof current !== "string" || !subscriptionStatusTransitions[current as PerceptionSignalSubscriptionStatus]?.includes(next)) {
    throw new Error("PERCEPTION_SIGNAL_SUBSCRIPTION_STATE_INVALID");
  }
}

function updateStatusSql(db: StateDatabase, subscriptionId: string, status: PerceptionSignalSubscriptionStatus, now: number) {
  const current = db.query<{ status: string }>("SELECT status FROM perception_signal_subscriptions WHERE subscription_id=?").get(subscriptionId);
  if (!current) throw new Error("PERCEPTION_SIGNAL_SUBSCRIPTION_NOT_FOUND");
  assertSubscriptionStatusTransition(current.status, status);
  const result = db.query("UPDATE perception_signal_subscriptions SET status=?,updated_at=? WHERE subscription_id=? AND status=?").run(status, now, subscriptionId, current.status);
  if ((result.changes ?? 0) !== 1) throw new Error("PERCEPTION_SIGNAL_SUBSCRIPTION_NOT_FOUND");
  return parseSubscription(db.query<Record<string, unknown>>("SELECT * FROM perception_signal_subscriptions WHERE subscription_id=?").get(subscriptionId)!);
}

function listPendingSql(db: StateDatabase, now: number, limit: number) {
  if (!finite(limit) || limit < 1 || limit > 4096) throw new Error("PERCEPTION_SIGNAL_DELIVERY_LIMIT_INVALID");
  recoverExpiredClaimsSql(db, now);
  return db.query<Record<string, unknown>>(`SELECT * FROM perception_signal_deliveries
    WHERE (status='PENDING' OR status='RETRYING') AND (next_attempt_at IS NULL OR next_attempt_at<=?)
    ORDER BY created_at,delivery_id LIMIT ?`).all(now, limit).map(parseDelivery);
}

function listRecipientPendingSql(db: StateDatabase, recipientKind: PerceptionSignalRecipient["kind"], recipientId: string, recipientSession: string | undefined, now: number, limit: number) {
  if (!recipientKinds.has(recipientKind) || !text(recipientId, 255) || recipientSession !== undefined && !text(recipientSession, 255)) throw new Error("PERCEPTION_SIGNAL_RECIPIENT_INVALID");
  if (!finite(limit) || limit < 1 || limit > 4096) throw new Error("PERCEPTION_SIGNAL_DELIVERY_LIMIT_INVALID");
  recoverExpiredClaimsSql(db, now);
  return db.query<Record<string, unknown>>(`SELECT * FROM perception_signal_deliveries
    WHERE recipient_kind=? AND recipient_id=? AND (recipient_session=? OR (recipient_session IS NULL AND ? IS NULL))
      AND (status='PENDING' OR status='RETRYING') AND (next_attempt_at IS NULL OR next_attempt_at<=?)
    ORDER BY created_at,delivery_id LIMIT ?`).all(recipientKind, recipientId, recipientSession ?? null, recipientSession ?? null, now, limit).map(parseDelivery);
}

const signalClaimLeaseMs = 60_000;
const defaultClaimOwner = "mcu-dispatcher";

function recoverExpiredClaimsSql(db: StateDatabase, now: number) {
  db.query(`UPDATE perception_signal_deliveries
    SET status='RETRYING',next_attempt_at=?,last_error=COALESCE(last_error,'delivery claim expired'),
        claim_token=NULL,claimed_at=NULL,claim_expires_at=NULL,claimed_by=NULL,updated_at=?
    WHERE status='DELIVERED' AND claim_expires_at IS NOT NULL AND claim_expires_at<=?`).run(now, now, now);
}

function claimSql(db: StateDatabase, deliveryId: string, now: number, claimedBy = defaultClaimOwner) {
  if (!text(claimedBy, 255)) throw new Error("PERCEPTION_SIGNAL_DELIVERY_CLAIM_OWNER_INVALID");
  recoverExpiredClaimsSql(db, now);
  const claimToken = randomUuid();
  const result = db.query(`UPDATE perception_signal_deliveries
    SET status='DELIVERED',attempts=attempts+1,claim_token=?,claimed_at=?,claim_expires_at=?,claimed_by=?,updated_at=?
    WHERE delivery_id=? AND (status='PENDING' OR status='RETRYING') AND (next_attempt_at IS NULL OR next_attempt_at<=?)`)
    .run(claimToken, now, now + signalClaimLeaseMs, claimedBy, now, deliveryId, now);
  if ((result.changes ?? 0) !== 1) return undefined;
  return parseDelivery(db.query<Record<string, unknown>>("SELECT * FROM perception_signal_deliveries WHERE delivery_id=?").get(deliveryId)!);
}

function settleSql(db: StateDatabase, deliveryId: string, outcome: PerceptionSignalDeliveryOutcome, now: number) {
  if (!["RETRYING", "ACCEPTED", "COMPLETED", "FAILED", "DROPPED"].includes(outcome.status)) throw new Error("PERCEPTION_SIGNAL_DELIVERY_STATUS_INVALID");
  if (!text(outcome.claimToken ?? "", 128)) throw new Error("PERCEPTION_SIGNAL_DELIVERY_CLAIM_REQUIRED");
  if (outcome.error !== undefined && !text(outcome.error, 2048)) throw new Error("PERCEPTION_SIGNAL_DELIVERY_ERROR_INVALID");
  if (outcome.nextAttemptAt !== undefined && (!finite(outcome.nextAttemptAt) || outcome.nextAttemptAt < now)) throw new Error("PERCEPTION_SIGNAL_DELIVERY_TIME_INVALID");
  const result = db.query(`UPDATE perception_signal_deliveries
    SET status=?,next_attempt_at=?,last_error=?,claim_token=NULL,claimed_at=NULL,claim_expires_at=NULL,claimed_by=NULL,updated_at=?
    WHERE delivery_id=? AND status='DELIVERED' AND claim_token=? AND claim_expires_at>?`)
    .run(outcome.status, outcome.nextAttemptAt ?? null, outcome.error ?? null, now, deliveryId, outcome.claimToken, now);
  if ((result.changes ?? 0) !== 1) {
    const current = db.query<{ status: string; claim_token: string | null; claim_expires_at: number | null }>("SELECT status,claim_token,claim_expires_at FROM perception_signal_deliveries WHERE delivery_id=?").get(deliveryId);
    if (!current) throw new Error("PERCEPTION_SIGNAL_DELIVERY_NOT_FOUND");
    if (current.status !== "DELIVERED") throw new Error("PERCEPTION_SIGNAL_DELIVERY_STATE_INVALID");
    throw new Error("PERCEPTION_SIGNAL_DELIVERY_CLAIM_STALE");
  }
  return parseDelivery(db.query<Record<string, unknown>>("SELECT * FROM perception_signal_deliveries WHERE delivery_id=?").get(deliveryId)!);
}

export class SyncPerceptionSignalStore implements PerceptionSignalStore {
  constructor(private readonly db: StateDatabase) { migratePerceptionSignals(db); }
  create(input: CreatePerceptionSignalInput, now: number) { return createSql(this.db, input, now); }
  get(subscriptionId: string) { const row = this.db.query<Record<string, unknown>>("SELECT * FROM perception_signal_subscriptions WHERE subscription_id=?").get(subscriptionId); return row ? parseSubscription(row) : undefined; }
  updateStatus(subscriptionId: string, status: PerceptionSignalSubscriptionStatus, now: number) { return updateStatusSql(this.db, subscriptionId, status, now); }
  establishBaseline(subscriptionId: string, now: number) {
    const result = this.db.query("UPDATE perception_signal_subscriptions SET status='active',baseline='established',updated_at=? WHERE subscription_id=? AND status IN ('baseline_pending','uncertain')").run(now, subscriptionId);
    if ((result.changes ?? 0) !== 1) throw new Error("PERCEPTION_SIGNAL_SUBSCRIPTION_NOT_FOUND");
    return parseSubscription(this.db.query<Record<string, unknown>>("SELECT * FROM perception_signal_subscriptions WHERE subscription_id=?").get(subscriptionId)!);
  }
  append(input: AppendPerceptionSignalInput, now: number) { return appendSql(this.db, input, now); }
  listPending(now: number, limit: number) { return listPendingSql(this.db, now, limit); }
  listRecipientPending(recipientKind: PerceptionSignalRecipient["kind"], recipientId: string, recipientSession: string | undefined, now: number, limit: number) { return listRecipientPendingSql(this.db, recipientKind, recipientId, recipientSession, now, limit); }
  getDelivery(deliveryId: string) { const row = this.db.query<Record<string, unknown>>("SELECT * FROM perception_signal_deliveries WHERE delivery_id=?").get(deliveryId); return row ? parseDelivery(row) : undefined; }
  getEvent(eventId: string) { const row = this.db.query<Record<string, unknown>>("SELECT * FROM perception_signal_events WHERE event_id=?").get(eventId); return row ? parseEvent(row) : undefined; }
  claim(deliveryId: string, now: number, claimedBy?: string) { return claimSql(this.db, deliveryId, now, claimedBy); }
  settle(deliveryId: string, outcome: PerceptionSignalDeliveryOutcome, now: number) { return settleSql(this.db, deliveryId, outcome, now); }
  closeForSource(subscriptionId: string, sourceGeneration: string, now: number) {
    const current = this.get(subscriptionId);
    if (!current || current.sourceGeneration !== sourceGeneration) throw new Error("PERCEPTION_SIGNAL_SOURCE_CHANGED");
    return this.updateStatus(subscriptionId, "uncertain", now);
  }
}

async function appendAsync(db: AsyncStateDatabase, input: AppendPerceptionSignalInput, now: number): Promise<SignalAppendResult> {
  return db.transaction(async tx => {
    const row = await tx.query<Record<string, unknown>>("SELECT * FROM perception_signal_subscriptions WHERE subscription_id=?").get(input.subscriptionId);
    if (!row) throw new Error("PERCEPTION_SIGNAL_SUBSCRIPTION_NOT_FOUND");
    const subscription = parseSubscription(row);
    const checked = appendValidated(input, subscription);
    if (checked.circuit) {
      await tx.query("UPDATE perception_signal_subscriptions SET status='circuit_open',updated_at=? WHERE subscription_id=?").run(now, subscription.subscriptionId);
      return { status: "circuit_open" as const, deliveries: [] };
    }
    if (checked.suppressed || subscription.status !== "active" || subscription.baseline !== "established") return { status: "suppressed" as const, deliveries: [] };
    const existing = await tx.query<Record<string, unknown>>(
      "SELECT * FROM perception_signal_events WHERE subscription_id=? AND event_key=? AND observed_at>=? ORDER BY observed_at DESC LIMIT 1",
    ).get(subscription.subscriptionId, input.eventKey, input.observedAt - subscription.mergeWindowMs);
    if (existing) {
      await tx.query("UPDATE perception_signal_events SET coalesced_count=coalesced_count+1 WHERE event_id=?").run(existing.event_id);
      const event = parseEvent({ ...existing, coalesced_count: Number(existing.coalesced_count ?? 0) + 1 });
      const deliveries = (await tx.query<Record<string, unknown>>("SELECT * FROM perception_signal_deliveries WHERE event_id=? ORDER BY created_at,delivery_id").all(event.eventId)).map(parseDelivery);
      return { status: "coalesced" as const, event, deliveries };
    }
    const eventId = randomUuid();
    await tx.query(`INSERT INTO perception_signal_events(event_id,subscription_id,event_key,signal,state,priority,source_generation,frame_id,structure_revision,observed_at,causation_id,origin,chain_depth,max_chain_depth,coalesced_count,payload_json,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(eventId, subscription.subscriptionId, input.eventKey, input.signal, checked.state, checked.priority,
      input.sourceGeneration, input.frameId ?? null, input.structureRevision ?? null, input.observedAt, input.causationId ?? null, input.origin ?? null,
      checked.chainDepth, subscription.maxChainDepth, 0, json(input.payload ?? {}), now);
    for (const recipient of subscription.dispatch) {
      const recipientId = recipient.id ?? "signal-default";
      const policy = recipient.policy ?? (recipient.kind === "script" ? "invoke" : "notify_agent");
      const recipientSession = "session" in recipient ? recipient.session ?? null : null;
      const idempotencyKey = [eventId, recipient.kind, recipientId, recipientSession ?? "", policy].join(":");
      await tx.query(`INSERT INTO perception_signal_deliveries(delivery_id,event_id,recipient_kind,recipient_id,recipient_session,policy,idempotency_key,status,attempts,next_attempt_at,last_error,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(randomUuid(), eventId, recipient.kind, recipientId, recipientSession, policy, idempotencyKey, "PENDING", 0, null, null, now, now);
    }
    const created = await tx.query<Record<string, unknown>>("SELECT * FROM perception_signal_events WHERE event_id=?").get(eventId);
    const deliveries = (await tx.query<Record<string, unknown>>("SELECT * FROM perception_signal_deliveries WHERE event_id=? ORDER BY created_at,delivery_id").all(eventId)).map(parseDelivery);
    return { status: "created" as const, event: parseEvent(created!), deliveries };
  });
}

export class AsyncPerceptionSignalStore implements AsyncPerceptionSignalStore {
  constructor(private readonly db: AsyncStateDatabase) {}
  async initialize() { await migratePerceptionSignalsAsync(this.db); }
  async create(input: CreatePerceptionSignalInput, now: number) {
    const subscriptionId = randomUuid();
    const { normalized, row } = subscriptionRow({ ...input, subscriptionId, now });
    await this.db.query(`INSERT INTO perception_signal_subscriptions(subscription_id,scope_json,lease_id,surface_id,kind,source_generation,target_json,condition_json,debounce_json,dispatch_json,merge_window_ms,status,baseline,origin,max_chain_depth,self_trigger_policy,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(...row);
    return parseSubscription({ subscription_id: subscriptionId, scope_json: json(normalized.scope), lease_id: normalized.leaseId, surface_id: normalized.surfaceId,
      kind: normalized.kind, source_generation: normalized.sourceGeneration, target_json: json(normalized.target), condition_json: json(normalized.condition),
      debounce_json: json(normalized.debounce), dispatch_json: json(normalized.dispatch), merge_window_ms: normalized.mergeWindowMs,
      status: "baseline_pending", baseline: normalized.baseline, origin: normalized.origin ?? null, max_chain_depth: normalized.maxChainDepth,
      self_trigger_policy: normalized.selfTriggerPolicy, created_at: now, updated_at: now });
  }
  async get(subscriptionId: string) { const row = await this.db.query<Record<string, unknown>>("SELECT * FROM perception_signal_subscriptions WHERE subscription_id=?").get(subscriptionId); return row ? parseSubscription(row) : undefined; }
  async updateStatus(subscriptionId: string, status: PerceptionSignalSubscriptionStatus, now: number) {
    const current = await this.db.query<{ status: string }>("SELECT status FROM perception_signal_subscriptions WHERE subscription_id=?").get(subscriptionId);
    if (!current) throw new Error("PERCEPTION_SIGNAL_SUBSCRIPTION_NOT_FOUND");
    assertSubscriptionStatusTransition(current.status, status);
    const result = await this.db.query("UPDATE perception_signal_subscriptions SET status=?,updated_at=? WHERE subscription_id=? AND status=?").run(status, now, subscriptionId, current.status);
    if ((result.changes ?? 0) !== 1) throw new Error("PERCEPTION_SIGNAL_SUBSCRIPTION_NOT_FOUND");
    return (await this.get(subscriptionId))!;
  }
  async establishBaseline(subscriptionId: string, now: number) {
    const result = await this.db.query("UPDATE perception_signal_subscriptions SET status='active',baseline='established',updated_at=? WHERE subscription_id=? AND status IN ('baseline_pending','uncertain')").run(now, subscriptionId);
    if ((result.changes ?? 0) !== 1) throw new Error("PERCEPTION_SIGNAL_SUBSCRIPTION_NOT_FOUND");
    return (await this.get(subscriptionId))!;
  }
  append(input: AppendPerceptionSignalInput, now: number) { return appendAsync(this.db, input, now); }
  async listPending(now: number, limit: number) {
    if (!finite(limit) || limit < 1 || limit > 4096) throw new Error("PERCEPTION_SIGNAL_DELIVERY_LIMIT_INVALID");
    await this.db.query(`UPDATE perception_signal_deliveries
      SET status='RETRYING',next_attempt_at=?,last_error=COALESCE(last_error,'delivery claim expired'),
          claim_token=NULL,claimed_at=NULL,claim_expires_at=NULL,claimed_by=NULL,updated_at=?
      WHERE status='DELIVERED' AND claim_expires_at IS NOT NULL AND claim_expires_at<=?`).run(now, now, now);
    return (await this.db.query<Record<string, unknown>>(`SELECT * FROM perception_signal_deliveries
      WHERE (status='PENDING' OR status='RETRYING') AND (next_attempt_at IS NULL OR next_attempt_at<=?)
      ORDER BY created_at,delivery_id LIMIT ?`).all(now, limit)).map(parseDelivery);
  }
  async listRecipientPending(recipientKind: PerceptionSignalRecipient["kind"], recipientId: string, recipientSession: string | undefined, now: number, limit: number) {
    if (!recipientKinds.has(recipientKind) || !text(recipientId, 255) || recipientSession !== undefined && !text(recipientSession, 255)) throw new Error("PERCEPTION_SIGNAL_RECIPIENT_INVALID");
    if (!finite(limit) || limit < 1 || limit > 4096) throw new Error("PERCEPTION_SIGNAL_DELIVERY_LIMIT_INVALID");
    await this.db.query(`UPDATE perception_signal_deliveries
      SET status='RETRYING',next_attempt_at=?,last_error=COALESCE(last_error,'delivery claim expired'),
          claim_token=NULL,claimed_at=NULL,claim_expires_at=NULL,claimed_by=NULL,updated_at=?
      WHERE status='DELIVERED' AND claim_expires_at IS NOT NULL AND claim_expires_at<=?`).run(now, now, now);
    return (await this.db.query<Record<string, unknown>>(`SELECT * FROM perception_signal_deliveries
      WHERE recipient_kind=? AND recipient_id=? AND (recipient_session=? OR (recipient_session IS NULL AND ? IS NULL))
        AND (status='PENDING' OR status='RETRYING') AND (next_attempt_at IS NULL OR next_attempt_at<=?)
      ORDER BY created_at,delivery_id LIMIT ?`).all(recipientKind, recipientId, recipientSession ?? null, recipientSession ?? null, now, limit)).map(parseDelivery);
  }
  async getDelivery(deliveryId: string) { const row = await this.db.query<Record<string, unknown>>("SELECT * FROM perception_signal_deliveries WHERE delivery_id=?").get(deliveryId); return row ? parseDelivery(row) : undefined; }
  async getEvent(eventId: string) { const row = await this.db.query<Record<string, unknown>>("SELECT * FROM perception_signal_events WHERE event_id=?").get(eventId); return row ? parseEvent(row) : undefined; }
  async claim(deliveryId: string, now: number, claimedBy = defaultClaimOwner) {
    if (!text(claimedBy, 255)) throw new Error("PERCEPTION_SIGNAL_DELIVERY_CLAIM_OWNER_INVALID");
    await this.db.query(`UPDATE perception_signal_deliveries
      SET status='RETRYING',next_attempt_at=?,last_error=COALESCE(last_error,'delivery claim expired'),
          claim_token=NULL,claimed_at=NULL,claim_expires_at=NULL,claimed_by=NULL,updated_at=?
      WHERE status='DELIVERED' AND claim_expires_at IS NOT NULL AND claim_expires_at<=?`).run(now, now, now);
    const claimToken = randomUuid();
    const result = await this.db.query(`UPDATE perception_signal_deliveries
      SET status='DELIVERED',attempts=attempts+1,claim_token=?,claimed_at=?,claim_expires_at=?,claimed_by=?,updated_at=?
      WHERE delivery_id=? AND (status='PENDING' OR status='RETRYING') AND (next_attempt_at IS NULL OR next_attempt_at<=?)`)
      .run(claimToken, now, now + signalClaimLeaseMs, claimedBy, now, deliveryId, now);
    if ((result.changes ?? 0) !== 1) return undefined;
    return parseDelivery((await this.db.query<Record<string, unknown>>("SELECT * FROM perception_signal_deliveries WHERE delivery_id=?").get(deliveryId))!);
  }
  async settle(deliveryId: string, outcome: PerceptionSignalDeliveryOutcome, now: number) {
    if (!["RETRYING", "ACCEPTED", "COMPLETED", "FAILED", "DROPPED"].includes(outcome.status)) throw new Error("PERCEPTION_SIGNAL_DELIVERY_STATUS_INVALID");
    if (!text(outcome.claimToken ?? "", 128)) throw new Error("PERCEPTION_SIGNAL_DELIVERY_CLAIM_REQUIRED");
    if (outcome.error !== undefined && !text(outcome.error, 2048)) throw new Error("PERCEPTION_SIGNAL_DELIVERY_ERROR_INVALID");
    if (outcome.nextAttemptAt !== undefined && (!finite(outcome.nextAttemptAt) || outcome.nextAttemptAt < now)) throw new Error("PERCEPTION_SIGNAL_DELIVERY_TIME_INVALID");
    const result = await this.db.query(`UPDATE perception_signal_deliveries
      SET status=?,next_attempt_at=?,last_error=?,claim_token=NULL,claimed_at=NULL,claim_expires_at=NULL,claimed_by=NULL,updated_at=?
      WHERE delivery_id=? AND status='DELIVERED' AND claim_token=? AND claim_expires_at>?`)
      .run(outcome.status, outcome.nextAttemptAt ?? null, outcome.error ?? null, now, deliveryId, outcome.claimToken, now);
    if ((result.changes ?? 0) !== 1) {
      const current = await this.db.query<{ status: string }>("SELECT status FROM perception_signal_deliveries WHERE delivery_id=?").get(deliveryId);
      if (!current) throw new Error("PERCEPTION_SIGNAL_DELIVERY_NOT_FOUND");
      if (current.status !== "DELIVERED") throw new Error("PERCEPTION_SIGNAL_DELIVERY_STATE_INVALID");
      throw new Error("PERCEPTION_SIGNAL_DELIVERY_CLAIM_STALE");
    }
    return parseDelivery((await this.db.query<Record<string, unknown>>("SELECT * FROM perception_signal_deliveries WHERE delivery_id=?").get(deliveryId))!);
  }
  async closeForSource(subscriptionId: string, sourceGeneration: string, now: number) {
    const current = await this.get(subscriptionId);
    if (!current || current.sourceGeneration !== sourceGeneration) throw new Error("PERCEPTION_SIGNAL_SOURCE_CHANGED");
    return this.updateStatus(subscriptionId, "uncertain", now);
  }
}

export class PerceptionSignalService {
  constructor(readonly store: PerceptionSignalStore | AsyncPerceptionSignalStore, private readonly now: () => number = Date.now) {}
  create(input: CreatePerceptionSignalInput): any { return this.store.create(input, this.now()); }
  get(subscriptionId: string): any { return this.store.get(subscriptionId); }
  activate(subscriptionId: string): any { return this.store.updateStatus(subscriptionId, "active", this.now()); }
  establishBaseline(subscriptionId: string): any { return this.store.establishBaseline(subscriptionId, this.now()); }
  pause(subscriptionId: string): any { return this.store.updateStatus(subscriptionId, "paused", this.now()); }
  resume(subscriptionId: string): any { return this.store.updateStatus(subscriptionId, "active", this.now()); }
  close(subscriptionId: string): any { return this.store.updateStatus(subscriptionId, "closed", this.now()); }
  uncertain(subscriptionId: string): any { return this.store.updateStatus(subscriptionId, "uncertain", this.now()); }
  append(input: AppendPerceptionSignalInput): any { return this.store.append(input, this.now()); }
  pending(limit = 128): any { return this.store.listPending(this.now(), limit); }
  pendingFor(recipientKind: PerceptionSignalRecipient["kind"], recipientId: string, recipientSession?: string, limit = 128): any {
    return this.store.listRecipientPending(recipientKind, recipientId, recipientSession, this.now(), limit);
  }
  delivery(deliveryId: string): any { return this.store.getDelivery(deliveryId); }
  event(eventId: string): any { return this.store.getEvent(eventId); }
  claim(deliveryId: string, claimedBy?: string): any { return this.store.claim(deliveryId, this.now(), claimedBy); }
  settle(deliveryId: string, outcome: PerceptionSignalDeliveryOutcome): any { return this.store.settle(deliveryId, outcome, this.now()); }
  closeForSource(subscriptionId: string, sourceGeneration: string): any { return this.store.closeForSource(subscriptionId, sourceGeneration, this.now()); }

  async dispatchPending(
    handler: (delivery: PerceptionSignalDelivery) => Promise<PerceptionSignalDeliveryOutcome> | PerceptionSignalDeliveryOutcome,
    limit = 128,
  ) {
    const pending = await this.pending(limit);
    const results: PerceptionSignalDelivery[] = [];
    for (const item of pending) {
      const claimed = await this.claim(item.deliveryId);
      if (!claimed) continue;
      try {
        const outcome = await handler(claimed);
        results.push(await this.settle(claimed.deliveryId, { ...outcome, claimToken: claimed.claimToken }));
      } catch (error) {
        results.push(await this.settle(claimed.deliveryId, { status: "RETRYING", claimToken: claimed.claimToken, error: error instanceof Error ? error.message.slice(0, 2048) : "signal delivery failed", nextAttemptAt: this.now() + 1_000 }));
      }
    }
    return results;
  }
}
