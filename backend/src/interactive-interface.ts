import type { StateDatabase, AsyncStateDatabase } from "./state-database";

export const interactiveInterfaceStatuses = ["draft", "configuring", "testing", "approved", "published", "retired"] as const;
export type InteractiveInterfaceStatus = typeof interactiveInterfaceStatuses[number];
export const interactiveInterfaceDesiredStatuses = ["running", "stopped"] as const;
export type InteractiveInterfaceDesiredStatus = typeof interactiveInterfaceDesiredStatuses[number];
export const interactiveInterfaceObservedStatuses = ["declared", "starting", "ready", "degraded", "blocked", "stopping", "stopped", "retired"] as const;
export type InteractiveInterfaceObservedStatus = typeof interactiveInterfaceObservedStatuses[number];
export const interactiveInterfaceBindingRoles = ["required", "optional"] as const;
export type InteractiveInterfaceBindingRole = typeof interactiveInterfaceBindingRoles[number];
export const interactiveInterfaceBindingAccess = ["read", "control"] as const;
export type InteractiveInterfaceBindingAccess = typeof interactiveInterfaceBindingAccess[number];

export type InteractiveInterface = {
  id: string; name: string; description?: string; status: InteractiveInterfaceStatus;
  desiredStatus: InteractiveInterfaceDesiredStatus; activeReleaseId?: string;
  metadata: Record<string, unknown>; createdAt: string; updatedAt: string;
};
export type InteractiveInterfaceRelease = {
  id: string; interfaceId: string; sourceRef: string; runtime: "bun" | "container";
  manifest: Record<string, unknown>; imageDigest?: string; publishedBy: string; publishedAt: string;
};
export type InteractiveInterfaceBinding = {
  id: string; interfaceId: string; businessSystemId: string; productionUnitId: string;
  role: InteractiveInterfaceBindingRole; access: InteractiveInterfaceBindingAccess;
  metadata: Record<string, unknown>; createdAt: string;
};
export type InteractiveInterfaceRuntime = {
  interfaceId: string; generation: number; instanceRef?: string; releaseId?: string;
  observedStatus: InteractiveInterfaceObservedStatus; runtimeError?: string; nextWakeAt?: string;
  /** Internal loopback endpoint used only by the supervisor health probe. */
  endpoint?: string; port?: number;
  /** Explicit deployment URL that a browser may open. It is never derived from endpoint. */
  publicEndpoint?: string;
  updatedAt: string;
};
export type InteractiveInterfaceProjection = InteractiveInterface & {
  release?: InteractiveInterfaceRelease; bindings: InteractiveInterfaceBinding[]; runtime?: InteractiveInterfaceRuntime;
};
export type CreateInteractiveInterfaceInput = Omit<InteractiveInterface, "createdAt" | "updatedAt" | "activeReleaseId"> & { activeReleaseId?: string };
export type CreateInteractiveInterfaceReleaseInput = InteractiveInterfaceRelease;
export type BindInteractiveInterfaceInput = Omit<InteractiveInterfaceBinding, "createdAt">;
export type SetInteractiveInterfaceRuntimeInput = Omit<InteractiveInterfaceRuntime, "updatedAt">;

export const interactiveInterfaceSchema = `
CREATE TABLE IF NOT EXISTS interactive_interfaces (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT,
  status TEXT NOT NULL, desired_status TEXT NOT NULL DEFAULT 'stopped',
  active_release_id TEXT, metadata TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS interactive_interface_releases (
  id TEXT PRIMARY KEY, interface_id TEXT NOT NULL, source_ref TEXT NOT NULL,
  runtime TEXT NOT NULL, manifest TEXT NOT NULL DEFAULT '{}', image_digest TEXT,
  published_by TEXT NOT NULL, published_at TEXT NOT NULL,
  UNIQUE(interface_id, id)
);
CREATE TABLE IF NOT EXISTS interactive_interface_bindings (
  id TEXT PRIMARY KEY, interface_id TEXT NOT NULL, business_system_id TEXT NOT NULL,
  production_unit_id TEXT NOT NULL, binding_role TEXT NOT NULL DEFAULT 'required',
  access_mode TEXT NOT NULL DEFAULT 'read', metadata TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL, UNIQUE(interface_id, production_unit_id)
);
CREATE TABLE IF NOT EXISTS interactive_interface_runtime (
  interface_id TEXT PRIMARY KEY, generation INTEGER NOT NULL DEFAULT 0,
  instance_ref TEXT, release_id TEXT, observed_status TEXT NOT NULL,
  runtime_error TEXT, next_wake_at TEXT, endpoint TEXT, port INTEGER, public_endpoint TEXT, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS interactive_interface_bindings_system
  ON interactive_interface_bindings(business_system_id, production_unit_id, interface_id);
CREATE INDEX IF NOT EXISTS interactive_interface_releases_interface
  ON interactive_interface_releases(interface_id, published_at, id);
`;

const json = (value: unknown) => JSON.stringify(value ?? {});
const parseJsonValue = (value: unknown): Record<string, unknown> => {
  if (typeof value !== "string" || !value) return {};
  try { const parsed = JSON.parse(value); return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {}; }
  catch { return {}; }
};
const text = (value: unknown, field: string): string => {
  if (typeof value !== "string" || !value.trim() || value.length > 192) throw new Error(`INTERACTIVE_INTERFACE_${field.toUpperCase()}_INVALID`);
  return value.trim();
};
const enumValue = <T extends readonly string[]>(value: unknown, values: T, field: string): T[number] => {
  if (typeof value !== "string" || !values.includes(value)) throw new Error(`INTERACTIVE_INTERFACE_${field.toUpperCase()}_INVALID`);
  return value as T[number];
};
function assertPublicEndpoint(value: unknown, observedStatus: InteractiveInterfaceObservedStatus): void {
  if (value === undefined || value === null || value === "") return;
  if (observedStatus !== "ready" || typeof value !== "string" || value.length > 2048) throw new Error("INTERACTIVE_INTERFACE_PUBLIC_ENDPOINT_INVALID");
  let url: URL;
  try { url = new URL(value); } catch { throw new Error("INTERACTIVE_INTERFACE_PUBLIC_ENDPOINT_INVALID"); }
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.search || url.hash
    || (url.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) {
    throw new Error("INTERACTIVE_INTERFACE_PUBLIC_ENDPOINT_INVALID");
  }
}

export function parseInteractiveInterfaceRow(row: any): InteractiveInterface {
  return { id: String(row.id), name: String(row.name), ...(typeof row.description === "string" && row.description.length ? { description: row.description } : {}),
    status: row.status as InteractiveInterfaceStatus, desiredStatus: row.desired_status as InteractiveInterfaceDesiredStatus,
    ...(typeof row.active_release_id === "string" && row.active_release_id ? { activeReleaseId: row.active_release_id } : {}),
    metadata: parseJsonValue(row.metadata), createdAt: String(row.created_at), updatedAt: String(row.updated_at) };
}
export function parseInteractiveInterfaceReleaseRow(row: any): InteractiveInterfaceRelease {
  return { id: String(row.id), interfaceId: String(row.interface_id), sourceRef: String(row.source_ref), runtime: row.runtime as InteractiveInterfaceRelease["runtime"],
    manifest: parseJsonValue(row.manifest), ...(typeof row.image_digest === "string" && row.image_digest ? { imageDigest: row.image_digest } : {}),
    publishedBy: String(row.published_by), publishedAt: String(row.published_at) };
}
export function parseInteractiveInterfaceBindingRow(row: any): InteractiveInterfaceBinding {
  return { id: String(row.id), interfaceId: String(row.interface_id), businessSystemId: String(row.business_system_id), productionUnitId: String(row.production_unit_id),
    role: row.binding_role as InteractiveInterfaceBindingRole, access: row.access_mode as InteractiveInterfaceBindingAccess, metadata: parseJsonValue(row.metadata), createdAt: String(row.created_at) };
}
export function parseInteractiveInterfaceRuntimeRow(row: any): InteractiveInterfaceRuntime {
  return { interfaceId: String(row.interface_id), generation: Number(row.generation), ...(typeof row.instance_ref === "string" && row.instance_ref ? { instanceRef: row.instance_ref } : {}),
    ...(typeof row.release_id === "string" && row.release_id ? { releaseId: row.release_id } : {}), observedStatus: row.observed_status as InteractiveInterfaceObservedStatus,
    ...(typeof row.runtime_error === "string" && row.runtime_error ? { runtimeError: row.runtime_error } : {}), ...(typeof row.next_wake_at === "string" && row.next_wake_at ? { nextWakeAt: row.next_wake_at } : {}),
    ...(typeof row.endpoint === "string" && row.endpoint ? { endpoint: row.endpoint } : {}),
    ...(Number.isSafeInteger(Number(row.port)) && Number(row.port) > 0 ? { port: Number(row.port) } : {}),
    ...(typeof row.public_endpoint === "string" && row.public_endpoint ? { publicEndpoint: row.public_endpoint } : {}), updatedAt: String(row.updated_at) };
}

function assertCreateInput(input: CreateInteractiveInterfaceInput) {
  text(input.id, "id"); text(input.name, "name");
  enumValue(input.status, interactiveInterfaceStatuses, "status"); enumValue(input.desiredStatus, interactiveInterfaceDesiredStatuses, "desired_status");
  if (input.description !== undefined && input.description.length > 2048) throw new Error("INTERACTIVE_INTERFACE_DESCRIPTION_INVALID");
}
function assertReleaseInput(input: CreateInteractiveInterfaceReleaseInput) {
  text(input.id, "release_id"); text(input.interfaceId, "interface_id"); text(input.sourceRef, "source_ref"); text(input.publishedBy, "published_by");
  enumValue(input.runtime, ["bun", "container"] as const, "runtime");
}
function assertBindingInput(input: BindInteractiveInterfaceInput) {
  text(input.id, "binding_id"); text(input.interfaceId, "interface_id"); text(input.businessSystemId, "business_system_id"); text(input.productionUnitId, "production_unit_id");
  enumValue(input.role, interactiveInterfaceBindingRoles, "binding_role"); enumValue(input.access, interactiveInterfaceBindingAccess, "access_mode");
}
function assertRuntimeInput(input: SetInteractiveInterfaceRuntimeInput) {
  text(input.interfaceId, "interface_id");
  if (!Number.isSafeInteger(input.generation) || input.generation < 0) throw new Error("INTERACTIVE_INTERFACE_GENERATION_INVALID");
  enumValue(input.observedStatus, interactiveInterfaceObservedStatuses, "observed_status");
  assertPublicEndpoint(input.publicEndpoint, input.observedStatus);
}

function productionUnitExistsSync(db: StateDatabase, businessSystemId: string, productionUnitId: string): boolean {
  if (db.query("SELECT id FROM business_systems WHERE id=?").get(businessSystemId) == null) return false;
  const unit = db.query("SELECT id FROM business_units WHERE id=? AND business_system_id=? AND status<>'archived'").get(productionUnitId, businessSystemId);
  if (unit) return true;
  const row = db.query<{ metadata: string }>("SELECT metadata FROM business_systems WHERE id=?").get(businessSystemId);
  const metadata = parseJsonValue(row?.metadata); const architecture = metadata.productionArchitecture ?? metadata.production_architecture;
  const units = architecture && typeof architecture === "object" && !Array.isArray(architecture) && Array.isArray((architecture as any).units) ? (architecture as any).units : [];
  return units.some((item: any) => item && typeof item.unitId === "string" && item.unitId === productionUnitId);
}
async function productionUnitExistsAsync(db: AsyncStateDatabase, businessSystemId: string, productionUnitId: string): Promise<boolean> {
  if (await db.query("SELECT id FROM business_systems WHERE id=?").get(businessSystemId) == null) return false;
  if (await db.query("SELECT id FROM business_units WHERE id=? AND business_system_id=? AND status<>'archived'").get(productionUnitId, businessSystemId)) return true;
  const row = await db.query<{ metadata: string }>("SELECT metadata FROM business_systems WHERE id=?").get(businessSystemId);
  const metadata = parseJsonValue(row?.metadata); const architecture = metadata.productionArchitecture ?? metadata.production_architecture;
  const units = architecture && typeof architecture === "object" && !Array.isArray(architecture) && Array.isArray((architecture as any).units) ? (architecture as any).units : [];
  return units.some((item: any) => item && typeof item.unitId === "string" && item.unitId === productionUnitId);
}

export function listInteractiveInterfaceRowsSync(db: StateDatabase): InteractiveInterface[] {
  return db.query("SELECT * FROM interactive_interfaces ORDER BY created_at,id").all().map(parseInteractiveInterfaceRow);
}
export async function listInteractiveInterfaceRowsAsync(db: AsyncStateDatabase): Promise<InteractiveInterface[]> {
  return (await db.query("SELECT * FROM interactive_interfaces ORDER BY created_at,id").all()).map(parseInteractiveInterfaceRow);
}
export function getInteractiveInterfaceProjectionSync(db: StateDatabase, id: string): InteractiveInterfaceProjection | undefined {
  const row = db.query("SELECT * FROM interactive_interfaces WHERE id=?").get(id); if (!row) return undefined;
  const value = parseInteractiveInterfaceRow(row);
  const release = value.activeReleaseId ? db.query("SELECT * FROM interactive_interface_releases WHERE id=? AND interface_id=?").get(value.activeReleaseId, id) : null;
  const bindings = db.query("SELECT * FROM interactive_interface_bindings WHERE interface_id=? ORDER BY created_at,id").all(id).map(parseInteractiveInterfaceBindingRow);
  const runtime = db.query("SELECT * FROM interactive_interface_runtime WHERE interface_id=?").get(id);
  return { ...value, ...(release && { release: parseInteractiveInterfaceReleaseRow(release) }), bindings, ...(runtime && { runtime: parseInteractiveInterfaceRuntimeRow(runtime) }) };
}
export async function getInteractiveInterfaceProjectionAsync(db: AsyncStateDatabase, id: string): Promise<InteractiveInterfaceProjection | undefined> {
  const row = await db.query("SELECT * FROM interactive_interfaces WHERE id=?").get(id); if (!row) return undefined;
  const value = parseInteractiveInterfaceRow(row);
  const release = value.activeReleaseId ? await db.query("SELECT * FROM interactive_interface_releases WHERE id=? AND interface_id=?").get(value.activeReleaseId, id) : null;
  const bindings = (await db.query("SELECT * FROM interactive_interface_bindings WHERE interface_id=? ORDER BY created_at,id").all(id)).map(parseInteractiveInterfaceBindingRow);
  const runtime = await db.query("SELECT * FROM interactive_interface_runtime WHERE interface_id=?").get(id);
  return { ...value, ...(release && { release: parseInteractiveInterfaceReleaseRow(release) }), bindings, ...(runtime && { runtime: parseInteractiveInterfaceRuntimeRow(runtime) }) };
}

export function createInteractiveInterfaceSync(db: StateDatabase, input: CreateInteractiveInterfaceInput, timestamp: string): InteractiveInterface {
  assertCreateInput(input); const metadata = json(input.metadata); db.query("INSERT INTO interactive_interfaces(id,name,description,status,desired_status,active_release_id,metadata,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)").run(input.id,input.name,input.description ?? null,input.status,input.desiredStatus,input.activeReleaseId ?? null,metadata,timestamp,timestamp);
  return { ...input, metadata: parseJsonValue(metadata), createdAt: timestamp, updatedAt: timestamp };
}
export async function createInteractiveInterfaceAsync(db: AsyncStateDatabase, input: CreateInteractiveInterfaceInput, timestamp: string): Promise<InteractiveInterface> {
  assertCreateInput(input); const metadata = json(input.metadata); await db.query("INSERT INTO interactive_interfaces(id,name,description,status,desired_status,active_release_id,metadata,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)").run(input.id,input.name,input.description ?? null,input.status,input.desiredStatus,input.activeReleaseId ?? null,metadata,timestamp,timestamp);
  return { ...input, metadata: parseJsonValue(metadata), createdAt: timestamp, updatedAt: timestamp };
}
export function createInteractiveInterfaceReleaseSync(db: StateDatabase, input: CreateInteractiveInterfaceReleaseInput): InteractiveInterfaceRelease {
  assertReleaseInput(input); if (!db.query("SELECT id FROM interactive_interfaces WHERE id=?").get(input.interfaceId)) throw new Error("INTERACTIVE_INTERFACE_NOT_FOUND");
  const publishedAt = input.publishedAt;
  db.query("INSERT INTO interactive_interface_releases(id,interface_id,source_ref,runtime,manifest,image_digest,published_by,published_at) VALUES (?,?,?,?,?,?,?,?)").run(input.id,input.interfaceId,input.sourceRef,input.runtime,json(input.manifest),input.imageDigest ?? null,input.publishedBy,publishedAt);
  db.query("UPDATE interactive_interfaces SET active_release_id=?,status=CASE WHEN status IN ('draft','approved','testing','configuring') THEN 'published' ELSE status END,updated_at=? WHERE id=?").run(input.id,publishedAt,input.interfaceId);
  return input;
}
export async function createInteractiveInterfaceReleaseAsync(db: AsyncStateDatabase, input: CreateInteractiveInterfaceReleaseInput): Promise<InteractiveInterfaceRelease> {
  assertReleaseInput(input); if (!await db.query("SELECT id FROM interactive_interfaces WHERE id=?").get(input.interfaceId)) throw new Error("INTERACTIVE_INTERFACE_NOT_FOUND");
  await db.query("INSERT INTO interactive_interface_releases(id,interface_id,source_ref,runtime,manifest,image_digest,published_by,published_at) VALUES (?,?,?,?,?,?,?,?)").run(input.id,input.interfaceId,input.sourceRef,input.runtime,json(input.manifest),input.imageDigest ?? null,input.publishedBy,input.publishedAt);
  await db.query("UPDATE interactive_interfaces SET active_release_id=?,status=CASE WHEN status IN ('draft','approved','testing','configuring') THEN 'published' ELSE status END,updated_at=? WHERE id=?").run(input.id,input.publishedAt,input.interfaceId);
  return input;
}
export function bindInteractiveInterfaceSync(db: StateDatabase, input: BindInteractiveInterfaceInput, timestamp: string): InteractiveInterfaceBinding {
  assertBindingInput(input); if (!db.query("SELECT id FROM interactive_interfaces WHERE id=?").get(input.interfaceId)) throw new Error("INTERACTIVE_INTERFACE_NOT_FOUND");
  if (!productionUnitExistsSync(db,input.businessSystemId,input.productionUnitId)) throw new Error("INTERACTIVE_INTERFACE_PRODUCTION_UNIT_NOT_FOUND");
  db.query("INSERT INTO interactive_interface_bindings(id,interface_id,business_system_id,production_unit_id,binding_role,access_mode,metadata,created_at) VALUES (?,?,?,?,?,?,?,?)").run(input.id,input.interfaceId,input.businessSystemId,input.productionUnitId,input.role,input.access,json(input.metadata),timestamp);
  return { ...input, createdAt: timestamp };
}
export async function bindInteractiveInterfaceAsync(db: AsyncStateDatabase, input: BindInteractiveInterfaceInput, timestamp: string): Promise<InteractiveInterfaceBinding> {
  assertBindingInput(input); if (!await db.query("SELECT id FROM interactive_interfaces WHERE id=?").get(input.interfaceId)) throw new Error("INTERACTIVE_INTERFACE_NOT_FOUND");
  if (!await productionUnitExistsAsync(db,input.businessSystemId,input.productionUnitId)) throw new Error("INTERACTIVE_INTERFACE_PRODUCTION_UNIT_NOT_FOUND");
  await db.query("INSERT INTO interactive_interface_bindings(id,interface_id,business_system_id,production_unit_id,binding_role,access_mode,metadata,created_at) VALUES (?,?,?,?,?,?,?,?)").run(input.id,input.interfaceId,input.businessSystemId,input.productionUnitId,input.role,input.access,json(input.metadata),timestamp); return { ...input, createdAt: timestamp };
}
export function setInteractiveInterfaceRuntimeSync(db: StateDatabase, input: SetInteractiveInterfaceRuntimeInput, timestamp: string): InteractiveInterfaceRuntime {
  assertRuntimeInput(input); const existing = db.query("SELECT generation FROM interactive_interface_runtime WHERE interface_id=?").get(input.interfaceId) as { generation?: number } | undefined;
  if (!db.query("SELECT id FROM interactive_interfaces WHERE id=?").get(input.interfaceId)) throw new Error("INTERACTIVE_INTERFACE_NOT_FOUND");
  if (existing && Number(input.generation) < Number(existing.generation)) throw new Error("INTERACTIVE_INTERFACE_STALE_GENERATION");
  db.query("INSERT INTO interactive_interface_runtime(interface_id,generation,instance_ref,release_id,observed_status,runtime_error,next_wake_at,endpoint,port,public_endpoint,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(interface_id) DO UPDATE SET generation=excluded.generation,instance_ref=excluded.instance_ref,release_id=excluded.release_id,observed_status=excluded.observed_status,runtime_error=excluded.runtime_error,next_wake_at=excluded.next_wake_at,endpoint=excluded.endpoint,port=excluded.port,public_endpoint=excluded.public_endpoint,updated_at=excluded.updated_at").run(input.interfaceId,input.generation,input.instanceRef ?? null,input.releaseId ?? null,input.observedStatus,input.runtimeError ?? null,input.nextWakeAt ?? null,input.endpoint ?? null,input.port ?? null,input.publicEndpoint ?? null,timestamp);
  return { ...input, updatedAt: timestamp };
}
export async function setInteractiveInterfaceRuntimeAsync(db: AsyncStateDatabase, input: SetInteractiveInterfaceRuntimeInput, timestamp: string): Promise<InteractiveInterfaceRuntime> {
  assertRuntimeInput(input); const existing = await db.query("SELECT generation FROM interactive_interface_runtime WHERE interface_id=?").get(input.interfaceId) as { generation?: number } | undefined;
  if (!await db.query("SELECT id FROM interactive_interfaces WHERE id=?").get(input.interfaceId)) throw new Error("INTERACTIVE_INTERFACE_NOT_FOUND");
  if (existing && Number(input.generation) < Number(existing.generation)) throw new Error("INTERACTIVE_INTERFACE_STALE_GENERATION");
  const statement = db.dialect === "mysql"
    ? "INSERT INTO interactive_interface_runtime(interface_id,generation,instance_ref,release_id,observed_status,runtime_error,next_wake_at,endpoint,port,public_endpoint,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE generation=VALUES(generation),instance_ref=VALUES(instance_ref),release_id=VALUES(release_id),observed_status=VALUES(observed_status),runtime_error=VALUES(runtime_error),next_wake_at=VALUES(next_wake_at),endpoint=VALUES(endpoint),port=VALUES(port),public_endpoint=VALUES(public_endpoint),updated_at=VALUES(updated_at)"
    : "INSERT INTO interactive_interface_runtime(interface_id,generation,instance_ref,release_id,observed_status,runtime_error,next_wake_at,endpoint,port,public_endpoint,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(interface_id) DO UPDATE SET generation=excluded.generation,instance_ref=excluded.instance_ref,release_id=excluded.release_id,observed_status=excluded.observed_status,runtime_error=excluded.runtime_error,next_wake_at=excluded.next_wake_at,endpoint=excluded.endpoint,port=excluded.port,public_endpoint=excluded.public_endpoint,updated_at=excluded.updated_at";
  await db.query(statement).run(input.interfaceId,input.generation,input.instanceRef ?? null,input.releaseId ?? null,input.observedStatus,input.runtimeError ?? null,input.nextWakeAt ?? null,input.endpoint ?? null,input.port ?? null,input.publicEndpoint ?? null,timestamp); return { ...input, updatedAt: timestamp };
}
export { parseJsonValue };

