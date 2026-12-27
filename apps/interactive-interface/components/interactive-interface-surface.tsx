"use client";

import { useCallback, useEffect, useState, type ReactNode } from "react";
import type { InteractiveInterfaceOperation, InteractiveInterfaceSnapshot } from "@/types/contracts";

export type InterfacePresentationProfile = string;
export type InterfaceUiAction = { id: string; label: string; description?: string; operation: string; args?: Record<string, unknown>; bindingId?: string };
export type InterfaceUiSection = { id: string; title?: string; text?: string; value?: unknown; content?: unknown; items?: unknown[] };
export type InterfaceUiManifest = {
  profile?: InterfacePresentationProfile;
  title?: string;
  description?: string;
  content?: unknown;
  sections: InterfaceUiSection[];
  actions: InterfaceUiAction[];
  context: { status?: boolean; live?: boolean; dependencies?: boolean; receipt?: boolean };
};

type UiObject = Record<string, unknown>;
const object = (value: unknown): value is UiObject => Boolean(value && typeof value === "object" && !Array.isArray(value));
const text = (value: unknown): string | undefined => typeof value === "string" && value.trim() ? value : undefined;

export function statusText(status: InteractiveInterfaceSnapshot["observed"]): string {
  return ({ starting: "启动中", ready: "就绪", degraded: "降级", blocked: "阻塞", stopping: "停止中", stopped: "已停止" })[status] ?? "状态未知";
}
export function dependencyHealthText(health: InteractiveInterfaceSnapshot["bindings"][number]["health"]): string {
  return ({ ready: "就绪", degraded: "降级", blocked: "阻塞", stale: "已过期", rebind_required: "需要重新绑定" })[health];
}
export function operationStateText(state: string | undefined): string {
  return ({ accepted: "已接受，等待回执", returned: "已完成", failed: "失败", unknown: "结果未知，需要对账", cancelled: "已取消", pending: "等待处理", queued: "已排队，等待处理" } as Record<string, string>)[state ?? ""] ?? "已提交";
}
export function operationFeedback(response: { state?: string; receiptId?: string; error?: string; errorCode?: string; code?: string; message?: string }): string {
  const parts = [operationStateText(response.state)];
  if (response.receiptId) parts.push(`回执 ${response.receiptId}`);
  if (response.errorCode || response.code) parts.push(`错误 ${response.errorCode ?? response.code}`);
  if (response.message) parts.push(response.message);
  return parts.join(" · ");
}

type OperationFeedbackState = {
  state?: string;
  receiptId?: string;
  errorCode?: string;
  code?: string;
  message?: string;
};

function parseSection(value: unknown, index: number): InterfaceUiSection | undefined {
  if (!object(value)) return undefined;
  const id = text(value.id) ?? `section-${index + 1}`;
  return { id, ...(text(value.title) ? { title: text(value.title) } : {}), ...(text(value.text) ? { text: text(value.text) } : {}), ...(Object.hasOwn(value, "value") ? { value: value.value } : {}), ...(Object.hasOwn(value, "content") ? { content: value.content } : {}), ...(Array.isArray(value.items) ? { items: value.items } : {}) };
}
function parseAction(value: unknown, index: number): InterfaceUiAction | undefined {
  if (!object(value)) return undefined;
  const operation = text(value.operation);
  const label = text(value.label) ?? text(value.title);
  if (!operation || !label) return undefined;
  return { id: text(value.id) ?? `action-${index + 1}`, label, operation, ...(text(value.description) ? { description: text(value.description) } : {}), ...(object(value.args) ? { args: value.args } : {}), ...(text(value.bindingId) ? { bindingId: text(value.bindingId) } : {}) };
}

export function readInterfaceUiManifest(state: Record<string, unknown>): InterfaceUiManifest {
  const candidate = [state.uiManifest, state.ui, state.manifest].find(object);
  const raw = candidate ?? (Object.hasOwn(state, "content") ? { content: state.content } : {});
  const context = object(raw.context) ? raw.context : {};
  return {
    ...(text(raw.profile) ? { profile: text(raw.profile) } : {}),
    ...(text(raw.title) ? { title: text(raw.title) } : {}),
    ...(text(raw.description) ? { description: text(raw.description) } : {}),
    ...(Object.hasOwn(raw, "content") ? { content: raw.content } : {}),
    sections: Array.isArray(raw.sections) ? raw.sections.map(parseSection).filter((item): item is InterfaceUiSection => Boolean(item)) : [],
    actions: Array.isArray(raw.actions) ? raw.actions.map(parseAction).filter((item): item is InterfaceUiAction => Boolean(item)) : [],
    context: { ...(context.status === true ? { status: true } : {}), ...(context.live === true ? { live: true } : {}), ...(context.dependencies === true ? { dependencies: true } : {}), ...(context.receipt === true ? { receipt: true } : {}) },
  };
}

function renderValue(value: unknown, key: string, depth = 0): ReactNode {
  if (value === null || value === undefined || depth >= 3) return null;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return <span key={key}>{String(value)}</span>;
  if (Array.isArray(value)) return <ul key={key} className="published-list">{value.slice(0, 64).map((item, index) => <li key={`${key}-${index}`}>{renderValue(item, `${key}-${index}`, depth + 1)}</li>)}</ul>;
  if (object(value)) return <dl key={key} className="published-definition">{Object.entries(value).slice(0, 64).map(([name, item]) => <div key={`${key}-${name}`}><dt>{name}</dt><dd>{renderValue(item, `${key}-${name}`, depth + 1)}</dd></div>)}</dl>;
  return <span key={key}>{String(value)}</span>;
}

function PublishedContent({ manifest, onAction, busy, snapshot }: { manifest: InterfaceUiManifest; onAction: (action: InterfaceUiAction) => void; busy: boolean; snapshot: InteractiveInterfaceSnapshot }) {
  const sections = [...manifest.sections];
  if (!sections.length && manifest.content !== undefined) sections.push({ id: "content", content: manifest.content });
  return <>
    {sections.length > 0 && <div className="published-sections" data-slot="sections">{sections.map(section => <article className="published-section" key={section.id} data-section-id={section.id}>{section.title && <h2>{section.title}</h2>}{section.text && <p>{section.text}</p>}{section.value !== undefined && <div>{renderValue(section.value, `${section.id}-value`)}</div>}{section.content !== undefined && <div>{renderValue(section.content, `${section.id}-content`)}</div>}{section.items && <div>{renderValue(section.items, `${section.id}-items`)}</div>}</article>)}</div>}
    {manifest.actions.length > 0 && <div className="published-actions" data-slot="actions">{manifest.actions.map(action => { const binding = action.bindingId ? snapshot.bindings.find(item => item.bindingId === action.bindingId) : undefined; const scopeLabel = binding ? `${binding.productionUnitName} · ${binding.machineName} · 代次 ${snapshot.generation}` : undefined; return <article className="published-action" key={action.id}><div><strong>{action.label}</strong>{action.description && <small>{action.description}</small>}</div><button type="button" aria-busy={busy} aria-label={scopeLabel ? `${action.label} · ${scopeLabel}` : action.label} data-action-scope={binding?.productionUnitId} data-action-generation={snapshot.generation} disabled={busy || Boolean(binding && binding.health !== "ready")} onClick={() => onAction(action)}>{action.label}</button></article>; })}</div>}
  </>;
}

export function InteractiveInterfaceSurface({ initialSnapshot, loadError }: { initialSnapshot: InteractiveInterfaceSnapshot; loadError?: string }) {
  const [snapshot, setSnapshot] = useState(initialSnapshot);
  const [operationState, setOperationState] = useState<string>();
  const [operationFeedbackState, setOperationFeedbackState] = useState<OperationFeedbackState>();
  const [liveState, setLiveState] = useState<string>();
  const [busy, setBusy] = useState(false);
  const interfaceId = initialSnapshot.interfaceId;
  const manifest = readInterfaceUiManifest(snapshot.state);
  const refreshSnapshot = useCallback(async (): Promise<InteractiveInterfaceSnapshot> => {
    const response = await fetch(`/api/interactive-interfaces/${encodeURIComponent(interfaceId)}/snapshot`, { cache: "no-store", headers: { accept: "application/json" } });
    const body = await response.json().catch(() => null) as InteractiveInterfaceSnapshot | { message?: string } | null;
    if (!response.ok || !body || !("interfaceId" in body)) throw new Error(body && "message" in body && body.message ? body.message : "snapshot_refresh_failed");
    setSnapshot(body);
    return body;
  }, [interfaceId]);
  useEffect(() => {
    if (loadError) return;
    const source = new EventSource(`/api/interactive-interfaces/${encodeURIComponent(interfaceId)}/events`);
    const onEvent = (event: MessageEvent<string>) => { try { const value = JSON.parse(event.data) as { interfaceId?: string; type?: string }; if (value.interfaceId && value.interfaceId !== interfaceId) return; setLiveState(value.type ?? "event"); void refreshSnapshot(); } catch { setLiveState("malformed_event"); } };
    const onError = () => setLiveState("stream_error");
    source.addEventListener("mao.event", onEvent as EventListener);
    source.addEventListener("error", onError);
    return () => { source.removeEventListener("mao.event", onEvent as EventListener); source.removeEventListener("error", onError); source.close(); };
  }, [interfaceId, loadError, refreshSnapshot]);
  const execute = async (operation: InteractiveInterfaceOperation) => {
    setBusy(true); setOperationState("pending"); setOperationFeedbackState({ state: "pending" });
    try {
      const response = await fetch(`/api/interactive-interfaces/${encodeURIComponent(snapshot.interfaceId)}/operations`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(operation) });
      const body = await response.json().catch(() => ({})) as Partial<OperationFeedbackState>;
      const feedback: OperationFeedbackState = response.ok
        ? { state: typeof body.state === "string" ? body.state : "returned", ...(typeof body.receiptId === "string" ? { receiptId: body.receiptId } : {}), ...(typeof body.message === "string" ? { message: body.message } : {}) }
        : { state: "failed", ...(typeof body.errorCode === "string" ? { errorCode: body.errorCode } : {}), ...(typeof body.code === "string" ? { code: body.code } : {}), ...(typeof body.message === "string" ? { message: body.message } : {}) };
      setOperationFeedbackState(feedback);
      setOperationState(feedback.state ?? feedback.errorCode ?? feedback.code ?? "returned");
      try { await refreshSnapshot(); } catch { setLiveState("snapshot_refresh_failed"); }
    } catch (error) {
      const message = error instanceof Error ? error.message : "operation_failed";
      setOperationFeedbackState({ state: "failed", message });
      setOperationState("failed");
    }
    finally { setBusy(false); }
  };
  const executeAction = (action: InterfaceUiAction) => { const binding = action.bindingId ? snapshot.bindings.find(item => item.bindingId === action.bindingId) : undefined; void execute({ operation: action.operation, requestId: crypto.randomUUID(), ...(action.args ? { args: action.args } : {}), ...(binding && { bindingId: binding.bindingId, productionUnitId: binding.productionUnitId, machineId: binding.machineId, ...(binding.instanceRef && { instanceRef: binding.instanceRef }), ...(binding.apiRevision && { apiRevision: binding.apiRevision }) }) }); };
  const showContext = manifest.context.status === true || manifest.context.live === true || manifest.context.dependencies === true || manifest.context.receipt === true;
  return <div className="interface-surface" data-interface-id={snapshot.interfaceId} {...(manifest.profile ? { "data-presentation-profile": manifest.profile } : {})} data-interface-observed={snapshot.observed}>
    <main className="interface-content"><PublishedContent manifest={manifest} onAction={executeAction} busy={busy} snapshot={snapshot} /></main>
    {showContext && <aside className="interface-context" data-system-context="true">{manifest.context.live && liveState && <span role="status" data-context-live={liveState}>{liveState}</span>}{manifest.context.status && <span data-context-status={snapshot.observed}>{statusText(snapshot.observed)}</span>}{manifest.context.dependencies && <div data-context-dependency-count={snapshot.bindings.length}>{snapshot.bindings.map(binding => <div key={binding.bindingId}><strong>{binding.productionUnitName}</strong><small>{dependencyHealthText(binding.health)}</small></div>)}</div>}{manifest.context.receipt && operationState && <span role="status" data-context-receipt={operationState}>{operationFeedback(operationFeedbackState ?? { state: operationState })}</span>}</aside>}
    {loadError && <p role="status" data-system-error="true" />}
  </div>;
}

export const InteractiveInterfaceDashboard = InteractiveInterfaceSurface;

