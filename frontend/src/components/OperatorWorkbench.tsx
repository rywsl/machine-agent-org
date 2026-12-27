import { useEffect, useMemo, useState } from "react";
import { getRunWorkLog, subscribeToEvents } from "../api";
import { useLocale } from "../locale";
import { tr } from "../translations";
import { AskForemanButton } from "./ReferenceChipBar";
import { statusLabel } from "../status-labels";
import type { ActiveOperatorPage, ContextReference, RunWorkEvent } from "../types";
import "./operator-workbench.css";

function formatValue(value: unknown): string {
  if (typeof value === "string") return value;
  try { return JSON.stringify(value, null, 2); } catch { return String(value); }
}

function terminalEventLabel(event: RunWorkEvent, locale: ReturnType<typeof useLocale>): string {
  if (event.name) return event.name;
  if (event.type === "machine") return tr(locale, "Machine 调用");
  if (event.type === "script") return tr(locale, "脚本调用");
  if (event.type === "message") return tr(locale, "Operator 发言");
  return tr(locale, "工具调用");
}

function terminalEventStatus(event: RunWorkEvent, locale: ReturnType<typeof useLocale>): string {
  if (event.status === "failed") return tr(locale, "失败");
  if (event.status === "completed") return tr(locale, "已完成");
  return tr(locale, "执行中");
}

function operatorReference(operator: ActiveOperatorPage): ContextReference {
  return {
    kind: "operator",
    id: operator.id,
    label: operator.label,
    summary: `${operator.businessSystemName} · ${operator.status}`,
    businessSystemId: operator.businessSystemId,
    projectId: operator.projectId,
    details: { runId: operator.runId, unitRunId: operator.unitRunId, harness: operator.harness, model: operator.model },
  };
}

function OperatorTerminal({ operator, revision }: { operator: ActiveOperatorPage; revision: number }) {
  const locale = useLocale();
  const [items, setItems] = useState<RunWorkEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    let mounted = true;
    setLoading(true);
    setError("");
    void getRunWorkLog(operator.businessSystemId, operator.runId, controller.signal, undefined, operator.unitRunId)
      .then((page) => {
        if (!mounted || controller.signal.aborted) return;
        setItems(page.items.slice(-160));
      })
      .catch((cause) => {
        if (mounted && !controller.signal.aborted) setError(cause instanceof Error ? cause.message : tr(locale, "操作未完成"));
      })
      .finally(() => {
        if (mounted && !controller.signal.aborted) setLoading(false);
      });
    return () => { mounted = false; controller.abort(); };
  }, [locale, operator.businessSystemId, operator.runId, operator.unitRunId, revision]);

  return <div className="operator-terminal-shell">
    <div className="operator-terminal-chrome">
      <div className="operator-terminal-lights" aria-hidden="true"><i /><i /><i /></div>
      <strong>{operator.label}</strong>
      <span className="operator-terminal-location">{operator.businessSystemName}</span>
      <span className="operator-terminal-online"><span className="status-dot good" />{statusLabel("online", locale)}</span>
    </div>
    <div className="operator-terminal-body" role="log" aria-label={`${operator.label} 操作终端`} aria-live="polite">
      <div className="operator-terminal-prompt"><span>operator</span><bdi>@{operator.businessSystemId}</bdi><strong> $ </strong>{tr(locale, "当前运行")}</div>
      {loading && <div className="operator-terminal-muted">{tr(locale, "正在读取…")}</div>}
      {!loading && error && <div className="operator-terminal-error">{error}</div>}
      {!loading && !error && !items.length && <div className="operator-terminal-muted">{tr(locale, "暂无记录")}</div>}
      {!loading && !error && items.map((event) => <article className={`operator-terminal-event operator-terminal-event-${event.status}`} key={event.id}>
        <div className="operator-terminal-event-head">
          <time dateTime={event.at}>{new Date(event.at).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit", second: "2-digit" })}</time>
          <span className="operator-terminal-event-type">{event.type}</span>
          <strong>{terminalEventLabel(event, locale)}</strong>
          <span className="operator-terminal-event-status">{terminalEventStatus(event, locale)}</span>
        </div>
        {event.input !== undefined && <pre><span className="operator-terminal-label">{tr(locale, "输入")}</span>{formatValue(event.input)}</pre>}
        {event.output !== undefined && <pre><span className="operator-terminal-label">{tr(locale, "输出")}</span>{formatValue(event.output)}</pre>}
        {event.machineId && <div className="operator-terminal-event-meta">Machine · {event.machineId}{event.exitCode !== undefined ? ` · exit ${event.exitCode}` : ""}</div>}
      </article>)}
      <div className="operator-terminal-caret" aria-hidden="true">operator@{operator.businessSystemId} $ <span>▋</span></div>
    </div>
  </div>;
}

export function OperatorWorkbench({
  operators,
  onClose,
  onAskForeman,
}: {
  operators: ActiveOperatorPage[];
  onClose: () => void;
  onAskForeman?: (reference: ContextReference) => void;
}) {
  const locale = useLocale();
  const [selected, setSelected] = useState(operators[0]?.id ?? "");
  const [revision, setRevision] = useState(0);
  const current = operators.find((operator) => operator.id === selected) ?? operators[0];
  const selectedReference = useMemo(() => current ? operatorReference(current) : undefined, [current]);

  useEffect(() => {
    if (!operators.some((operator) => operator.id === selected)) setSelected(operators[0]?.id ?? "");
  }, [operators, selected]);

  useEffect(() => {
    let timer: number | undefined;
    const refresh = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => setRevision((value) => value + 1), 120);
    };
    const close = subscribeToEvents((event) => {
      const type = event.type;
      if (type.startsWith("operator.") || type === "business-unit.activity.changed" || type.startsWith("run.")) refresh();
    });
    return () => { window.clearTimeout(timer); close(); };
  }, []);

  if (!current) return null;
  return <section className="page browser-page operator-page" aria-label="Operator">
    <header className="browser-titlebar operator-titlebar">
      <button className="browser-back" aria-label={tr(locale, "返回上一工作区")} title={tr(locale, "返回上一工作区")} onClick={onClose}>‹</button>
      {selectedReference && onAskForeman && <AskForemanButton compact reference={selectedReference} onAsk={onAskForeman} label={tr(locale, "@向厂长提要求")} />}
      <span className="operator-app-icon" aria-hidden="true">&gt;_</span>
      <h1>Operator</h1>
      <span className="operator-page-count">{operators.length} · {statusLabel("online", locale)}</span>
    </header>
    <div className="browser-window operator-window">
      <div className="browser-tabs operator-tabs" role="tablist" aria-label="Operator">
        {operators.map((operator) => <div className="browser-tab operator-tab" data-active={operator.id === current.id} key={operator.id}>
          <button role="tab" className="browser-tab-select" aria-selected={operator.id === current.id} title={operator.label} onClick={() => setSelected(operator.id)}>
            <span className="operator-tab-icon" aria-hidden="true">&gt;_</span>
            <span className="operator-tab-copy"><b>{operator.label}</b><small>{operator.businessSystemName}</small></span>
          </button>
        </div>)}
      </div>
      <div className="operator-toolbar">
        <span className="operator-toolbar-path">operator://{current.id}</span>
        <span className="operator-toolbar-status"><span className="status-dot good" />{tr(locale, "当前运行")}</span>
      </div>
      <OperatorTerminal key={`${current.id}:${current.runId}`} operator={current} revision={revision} />
    </div>
  </section>;
}
