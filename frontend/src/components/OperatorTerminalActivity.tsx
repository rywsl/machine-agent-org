import { useEffect, useMemo, useState } from "react";
import { getLogs, subscribeToEvents } from "../api";
import type { EventRecord, StreamEvent } from "../types";
import { useLocale } from "../locale";
import { tr } from "../translations";
import { t } from "../i18n";
import "./browser-workbench.css";

export const OPERATOR_TERMINAL_EVENT_TYPES = new Set([
  "operator.session.tool.started", "operator.session.tool.finished", "operator.session.tool.delta",
  "operator.session.failed", "operator.message.delta", "operator.script.call.started", "operator.script.call.finished",
  "operator.machine.call.started", "operator.machine.call.finished", "operator.machine.exec.started",
  "operator.machine.exec.finished", "operator.machine.review.finished", "operator.browser.captcha",
  "operator.browser.action.started", "operator.browser.action.finished", "operator.browser.observation.finished",
  "operator.mcu.action.started", "operator.mcu.action.finished",
]);

export type OperatorTerminalActivityItem = {
  id: string;
  seq?: number;
  kind: string;
  at?: string;
  data: Record<string, unknown>;
};

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

export function operatorTerminalActivityItem(event: EventRecord | StreamEvent): OperatorTerminalActivityItem | undefined {
  const raw = event as Record<string, unknown>;
  const data = object(raw.data);
  const kindValue = raw.kind ?? data.type ?? raw.type;
  const kind: string = typeof kindValue === "string" ? kindValue : "";
  if (!OPERATOR_TERMINAL_EVENT_TYPES.has(kind)) return undefined;
  const id = typeof raw.id === "string" && raw.id ? raw.id : `${kind}:${typeof raw.at === "string" ? raw.at : Date.now()}`;
  return { id, seq: typeof raw.seq === "number" ? raw.seq : undefined, kind,
    at: typeof raw.at === "string" ? raw.at : undefined, data };
}

export function mergeOperatorTerminalActivity(current: OperatorTerminalActivityItem[], next: OperatorTerminalActivityItem[]) {
  const merged = new Map(current.map((item) => [item.id, item]));
  for (const item of next) merged.set(item.id, item);
  return [...merged.values()].sort((left, right) => (left.seq ?? 0) - (right.seq ?? 0)).slice(-80);
}

function detailText(value: unknown) {
  if (typeof value === "string") return value;
  try { return JSON.stringify(value, null, 2); } catch { return String(value); }
}

function statusFor(kind: string, data: Record<string, unknown>) {
  if (kind.endsWith(".failed") || data.status === "failed" || data.status === "error" || data.status === "timeout") return "failed" as const;
  if (kind.endsWith(".finished") || kind.endsWith(".review.finished") || kind === "operator.browser.captcha") return "completed" as const;
  return "running" as const;
}

function titleFor(kind: string, data: Record<string, unknown>, locale: ReturnType<typeof useLocale>) {
  const name = typeof data.name === "string" ? data.name : typeof data.tool === "string" ? data.tool : undefined;
  if (name) return name;
  if (kind.startsWith("operator.script.")) return tr(locale, "脚本调用");
  if (kind.startsWith("operator.machine.")) return tr(locale, "Machine 调用");
  if (kind === "operator.message.delta") return tr(locale, "Operator 发言");
  return tr(locale, "工具调用");
}

function statusLabel(status: ReturnType<typeof statusFor>, locale: ReturnType<typeof useLocale>) {
  if (status === "failed") return tr(locale, "失败");
  if (status === "completed") return tr(locale, "已完成");
  return tr(locale, "执行中");
}

export function OperatorTerminalActivity({enabled = true}: {enabled?: boolean}) {
  const locale = useLocale();
  const [items, setItems] = useState<OperatorTerminalActivityItem[]>([]);
  const [loading, setLoading] = useState(enabled);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const types = useMemo(() => OPERATOR_TERMINAL_EVENT_TYPES, []);

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    let mounted = true;
    const load = async () => {
      setLoading(true);
      try {
        const logs = await getLogs(undefined, undefined, controller.signal);
        if (!mounted) return;
        setItems(logs.map(operatorTerminalActivityItem).filter((item): item is OperatorTerminalActivityItem => Boolean(item)));
        setError("");
      } catch {
        if (mounted && !controller.signal.aborted) setError(tr(locale, "无法读取 Operator 操作轨迹"));
      } finally {
        if (mounted && !controller.signal.aborted) setLoading(false);
      }
    };
    void load();
    const close = subscribeToEvents((event) => {
      const item = operatorTerminalActivityItem(event);
      if (item && mounted) setItems((current) => mergeOperatorTerminalActivity(current, [item]));
    }, undefined, undefined, undefined, undefined, types);
    return () => { mounted = false; controller.abort(); close(); };
  }, [enabled, locale, retry, types]);

  if (!enabled) return null;
  return <section className="operator-terminal-activity" aria-label={tr(locale, "当前可见 Operator 操作轨迹")}>
    <header className="operator-terminal-heading">
      <strong>{tr(locale, "当前可见 Operator 操作轨迹")}</strong>
      <span role="status">{loading ? tr(locale, "正在读取 Operator 操作…") : error || (items.length ? `${items.length}` : tr(locale, "暂无 Operator 操作记录"))}</span>
      {error && <button type="button" className="text-button" onClick={() => setRetry((value) => value + 1)}>{t(locale, "recycleRetry")}</button>}
    </header>
    {!loading && !error && !items.length && <p className="context-note">{tr(locale, "暂无 Operator 操作记录")}</p>}
    <div className="operator-terminal-list">
      {[...items].reverse().map((item) => {
        const status = statusFor(item.kind, item.data);
        const input = item.data.input;
        const output = item.data.output ?? item.data.text ?? item.data.error;
        return <details className="operator-terminal-entry" key={item.id}>
          <summary>
            <span className="operator-terminal-title"><strong>{titleFor(item.kind, item.data, locale)}</strong><small>{item.kind}</small></span>
            <span className={`status-badge ${status === "failed" ? "bad" : status === "completed" ? "good" : "warn"}`}>{statusLabel(status, locale)}</span>
          </summary>
          <div className="operator-terminal-meta">
            {item.at && <time dateTime={item.at}>{new Date(item.at).toLocaleString(locale)}</time>}
            {typeof item.data.machineId === "string" && <span>Machine · {item.data.machineId}</span>}
            {typeof item.data.callId === "string" && <span>{item.data.callId}</span>}
            {typeof item.data.exitCode === "number" && <span>exit {item.data.exitCode}</span>}
          </div>
          {input !== undefined && <div><strong>{tr(locale, "调用参数")}</strong><pre>{detailText(input)}</pre></div>}
          {output !== undefined && <div><strong>{tr(locale, "终端输出")}</strong><pre>{detailText(output)}</pre></div>}
        </details>;
      })}
    </div>
  </section>;
}
