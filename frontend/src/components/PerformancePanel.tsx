import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { ApiError } from "../api";
import { useLocale } from "../locale";
import { tr } from "../translations";
import { statusLabel } from "../status-labels";
import {
  limitNames, loadPerformance, performanceLabel, performanceLimits, performanceTrends, submitPerformance,
  type PerformanceCommand, type PerformanceOverview, type PerformanceRow,
} from "../performance";
import "./performance-panel.css";

const sections = {
  study: "性能课题", run: "基准测试", comparison: "性能对比", budget: "性能预算",
  selection: "运行时选择", review: "评审记录", history: "审计证据",
} as const;
type Section = keyof typeof sections;
type Props = {
  projectId: string; readOnly?: boolean; principalRole?: string; professor: ReactNode;
  workItems: { id: string; title: string }[];
};
const byRevision = (a: PerformanceRow, b: PerformanceRow) => b.revision - a.revision;
const field = (form: FormData, key: string) => String(form.get(key) ?? "").trim();
const optionalNumber = (form: FormData, key: string) => field(form, key) ? Number(field(form, key)) : undefined;
function Metrics({ row }: { row: PerformanceRow }) {
  const locale = useLocale();
  const metrics = row.metrics;
  if (!metrics) return null;
  const value = (n?: number) => n == null ? "—" : n.toLocaleString(locale, { maximumSignificantDigits: 5 });
  return <dl className="perf-metrics">
    {[
      ["P50 · ms", value(metrics.p50Ms)], ["P95 · ms", value(metrics.p95Ms)], ["P99 · ms", value(metrics.p99Ms)],
      [tr(locale, "吞吐量") + " · /s", value(metrics.throughput)], ["CPU · ms", value(metrics.cpuMs)],
      [tr(locale, "内存") + " · B", value(metrics.memoryBytes)], ["GPU · ms", value(metrics.gpuMs)],
    ].map(([label, number]) => <div key={label}><dt>{label}</dt><dd>{number}</dd></div>)}
  </dl>;
}

function PerformanceDetail({ row, items, open }: { row: PerformanceRow; items: PerformanceRow[]; open: (id: string) => void }) {
  const locale = useLocale();
  const stages = row.profile?.stages ?? row.stages ?? [];
  const peak = Math.max(1, ...stages.map(stage => stage.elapsedMs));
  return <article className="perf-record" data-kind={row.kind}>
    <strong>{performanceLabel(row)}</strong>
    <small>{row.kind} · {statusLabel(row.status, locale)} · r{row.revision} · {row.createdAt}</small>
    <Metrics row={row}/>
    {!!stages.length && <div className="perf-list">
      <strong>{tr(locale, "性能分析")}</strong>
      {stages.map((stage, index) => <details key={index}>
        <summary>{stage.name} · {stage.elapsedMs.toLocaleString(locale)} ms</summary>
        <meter max={peak} value={stage.elapsedMs}/> × {stage.calls}
      </details>)}
    </div>}
    {!!row.attempts?.length && <div className="perf-list">
      <strong>{tr(locale, "运行时选择")}</strong>
      {row.attempts.map((attempt, index) => <div key={index}>
        {index > 0 && <strong>{tr(locale, "自动降级")} · </strong>}
        {attempt.selection?.implementationId} · {attempt.selection?.reason} · {attempt.status} · {attempt.receiptId}
      </div>)}
    </div>}
    <dl className="perf-details">
      {Object.entries(row).map(([key, value]) => {
        if (value == null) return null;
        const linked = key.endsWith("Id") && typeof value === "string" && value !== row.id && items.some(item => item.id === value);
        return <div key={key}><dt>{key}</dt><dd>{linked
          ? <button type="button" className="development-link-button" onClick={() => open(value)}>{value}</button>
          : typeof value === "object" ? <details><summary>{tr(locale, "详情")}</summary><pre>{JSON.stringify(value, null, 2)}</pre></details>
          : String(value)}</dd></div>;
      })}
    </dl>
  </article>;
}

function Trend({ runs, open }: { runs: PerformanceRow[]; open: (id: string) => void }) {
  const locale = useLocale();
  const groups = performanceTrends(runs);
  if (!groups.length) return null;
  return <section className="perf-list"><h3>{tr(locale, "性能趋势")} · P95</h3>
    {groups.map(group => {
      const peak = Math.max(Number.EPSILON, ...group.map(row => row.metrics!.p95Ms!));
      const first = group[0];
      return <article className="perf-record" key={first.id}>
        <strong>{[first.implementationId, first.workload, first.environmentRevision].filter(Boolean).join(" · ")}</strong>
        {group.map(row => <button key={row.id} className="perf-bar" type="button" onClick={() => open(row.id)}>
          <span>{row.commit ?? row.sourceRevision ?? row.createdAt}</span>
          <meter value={row.metrics!.p95Ms!} max={peak}/>
          <span>{row.metrics!.p95Ms!.toLocaleString(locale, { maximumSignificantDigits: 5 })} ms</span>
        </button>)}
      </article>;
    })}
  </section>;
}

export function PerformancePanel({ projectId, readOnly, principalRole, workItems, professor }: Props) {
  const locale = useLocale();
  const [data, setData] = useState<PerformanceOverview>();
  const [section, setSection] = useState<Section>("study");
  const [stack, setStack] = useState<string[]>([]);
  const [target, setTarget] = useState("");
  const [comparePair, setComparePair] = useState({ baseline: "", run: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState("");
  const [mandatoryLimit, setMandatoryLimit] = useState(false);
  const inflight = useRef<AbortController | undefined>(undefined);
  const retry = useRef<{ key: string; requestId: string } | undefined>(undefined);
  const rows = data?.items ?? [];
  const selected = rows.find(row => row.id === stack.at(-1));
  const of = (kind: string) => rows.filter(row => row.kind === kind);
  const completed = of("run").filter(row => row.status === "completed");
  const capabilities = data?.capabilities ?? [];
  const capabilityIds = [...new Set([...capabilities.map(c => c.capabilityId), ...of("budget").map(row => row.capabilityId).filter((id): id is string => !!id)])];
  const capabilityId = target || capabilityIds[0];
  const budget = of("budget").filter(row => row.capabilityId === capabilityId).sort(byRevision)[0];
  const canManage = data?.canManage === true && !readOnly;
  const comparisonRows = [rows.find(row => row.id === comparePair.baseline), rows.find(row => row.id === comparePair.run)];
  const open = (id: string) => setStack(previous => [...previous, id]);

  async function refresh(command?: PerformanceCommand, cursor?: string) {
    if (command && (busy || !canManage)) return;
    inflight.current?.abort();
    const controller = inflight.current = new AbortController();
    setBusy(true);
    setError("");
    setSaved("");
    try {
      if (command) {
        const key = JSON.stringify(command);
        if (retry.current?.key !== key) retry.current = { key, requestId: crypto.randomUUID() };
        const row = await submitPerformance(projectId, command, retry.current.requestId, controller.signal);
        if (controller.signal.aborted) return;
        retry.current = undefined;
        setSaved(row.id);
      }
      const next = await loadPerformance(projectId, controller.signal, cursor);
      if (controller.signal.aborted) return;
      if (cursor) {
        const seen = new Set(rows.map(row => row.id));
        next.items = [...rows, ...next.items.filter(row => !seen.has(row.id))];
      }
      setData(next);
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (cause instanceof ApiError && [401, 403].includes(cause.status)) setData(undefined);
      const code = cause instanceof ApiError ? (cause.payload as { code?: unknown } | null)?.code : undefined;
      setError(tr(locale, command ? "运行操作失败" : "读取失败，请重试。") +
        (typeof code === "string" && /^[A-Z0-9_]+$/.test(code) ? " · " + code : ""));
    } finally { if (!controller.signal.aborted) setBusy(false); }
  }
  useEffect(() => {
    void refresh();
    return () => inflight.current?.abort();
  }, [projectId]);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const action = event.currentTarget.dataset.action;
    const implementationId = field(form, "implementationId");
    const inputSize = optionalNumber(form, "inputSize");
    const runId = field(form, "runId");
    switch (action) {
      case "study": return void refresh({ action, title: field(form, "title"), description: field(form, "description"), workItemId: field(form, "workItemId") || undefined });
      case "benchmark": return void refresh({ action, implementationId, inputSize, studyId: field(form, "studyId") || undefined, workload: field(form, "workload") || undefined });
      case "baseline": {
        const run = completed.find(row => row.id === runId);
        if (!run) return;
        const baseline = of("baseline").filter(row => row.capabilityId === run.capabilityId && row.environment === run.environment).sort(byRevision)[0];
        return void refresh({ action, runId, expectedRevision: baseline?.revision ?? 0 });
      }
      case "verify": return void refresh({ action, referenceId: field(form, "referenceId"), implementationId, inputSize });
      case "compare": return void refresh({ action, runId, baselineId: field(form, "baselineId"), verificationId: field(form, "verificationId") || undefined });
      case "budget": {
        const limits = performanceLimits(form);
        if (!Object.keys(limits).length) { setMandatoryLimit(true); return; }
        setMandatoryLimit(false);
        return void refresh({ action, capabilityId, expectedRevision: budget?.revision ?? 0, limits,
          mandatory: form.has("mandatory"), enabled: budget?.enabled, autoClaim: budget?.autoClaim,
          patrolIntervalMs: budget?.patrolIntervalMs || undefined });
      }
    }
  }
  const select = (key: string, label: string, options: { id: string; name: string }[], required = true, compare?: "baseline" | "run") => <label>{label}
    <select name={key} required={required} defaultValue={compare ? comparePair[compare] : ""}
      onChange={compare ? event => setComparePair({ ...comparePair, [compare]: event.target.value }) : undefined}>
      <option value="">{tr(locale, "请选择")}</option>
      {options.map(option => <option key={option.id} value={option.id}>{option.name}</option>)}
    </select>
  </label>;
  const option = (row: PerformanceRow) => ({ id: row.id, name: performanceLabel(row) });
  const variants = capabilities.map(c => ({ id: c.implementationId, name: c.implementationId + " · r" + c.revision }));
  const limitLabel = (key: keyof typeof limitNames) => {
    const [metric, unit] = limitNames[key];
    const title = metric === "P95" || metric === "P99" || metric === "CPU" || metric === "GPU" || metric === "Tokens"
      ? metric : tr(locale, metric);
    return [title, tr(locale, key === "minThroughput" ? "下限" : "上限"), unit].filter(Boolean).join(" · ");
  };
  const input = <label>{tr(locale, "输入规模")}<input name="inputSize" type="number" min={1} max={65536} placeholder="4096"/></label>;
  const action = (op: PerformanceCommand["action"], label: string, fields: ReactNode) =>
    canManage && !(principalRole === "user" && ["baseline", "verify", "benchmark"].includes(op)) &&
    <form className="perf-form" data-action={op} onSubmit={submit}>
      {fields}<button type="submit" className="primary-button" disabled={busy}>{label}</button>
    </form>;

  const list = (label: string, items: PerformanceRow[]) => <section className="perf-list"><h3>{label}</h3>
    {!items.length && <small>{tr(locale, "暂无记录")}</small>}
    {items.map(row => <button type="button" className="perf-record" key={row.id} onClick={() => open(row.id)} data-kind={row.kind}>
      <strong>{performanceLabel(row)}</strong>
      <small>{row.kind} · {statusLabel(row.status, locale)} · r{row.revision} · {row.createdAt}</small>
      {row.description && <span>{row.description}</span>}
      {row.workItemId && <span>{tr(locale, "工作项")} · {workItems.find(item => item.id === row.workItemId)?.title} · {row.workItemId}</span>}
      {row.metrics && <Metrics row={row}/>}
      {row.improvementPct != null && <strong>{row.outcome} · {row.improvementPct.toFixed(2)}%</strong>}
      {(row.reason || row.reasons?.length || row.selection?.reason) && <span>{row.reason ?? row.selection?.reason ?? row.reasons?.join(" · ")}</span>}
      {!!row.attempts && row.attempts.length > 1 && <span>{tr(locale, "自动降级")} · {row.attempts.map(a => a.selection?.implementationId).join(" → ")}</span>}
      <small>{[row.prId && "PR " + row.prId, row.decision, row.reviewId, row.receiptId ?? row.reviewReceiptId, row.auditEventId].filter(Boolean).join(" · ")}</small>
    </button>)}
  </section>;
  return <div className="performance-panel" data-detail={!!selected} aria-busy={busy}>
    {selected ? <>
      <div className="perf-toolbar">
        <button type="button" onClick={() => setStack([])}>{tr(locale, "返回列表")}</button>
        {stack.length > 1 && <button type="button" onClick={() => setStack(stack.slice(0, -1))}>{tr(locale, "返回上一条")}</button>}
      </div>
      <PerformanceDetail row={selected} items={rows} open={open}/>
    </> : <>
      <div className="perf-toolbar">
        {(Object.keys(sections) as Section[]).map(id => <button type="button" key={id} aria-pressed={section === id}
          data-section={id} onClick={() => setSection(id)}>{tr(locale, sections[id])}</button>)}
        <button type="button" disabled={busy} onClick={() => void refresh()}>{tr(locale, "刷新")}</button>
      </div>
      {busy && <small role="status">{tr(locale, "正在加载…")}</small>}
      {error && <span role="alert">{error}</span>}
      {saved && <span role="status">{tr(locale, "操作已提交。")} · <button type="button" className="development-link-button" onClick={() => open(saved)}>{saved}</button></span>}
      {section === "study" && <>
        {professor}
        {action("study", tr(locale, "发起课题"), <>
          <label>{tr(locale, "标题")}<input name="title" required pattern=".*\S.*"/></label>
          <label>{tr(locale, "描述")}<textarea name="description" rows={2}/></label>
          {select("workItemId", tr(locale, "工作项"), workItems.map(item => ({ id: item.id, name: item.title })), false)}
        </>)}
        {list(tr(locale, "性能课题"), of("study"))}
      </>}
      {section === "run" && <>
        {action("benchmark", tr(locale, "运行"), <>
          {select("implementationId", tr(locale, "实现"), variants)}
          {select("studyId", tr(locale, "性能课题"), of("study").map(option), false)}
          <label>{tr(locale, "工作负载")}<input name="workload"/></label>
          {input}
        </>)}
        <Trend runs={completed} open={open}/>
        {list(tr(locale, "历史"), of("run"))}
        {list(tr(locale, "基准测试定义"), of("definition"))}
        {list(tr(locale, "性能分析"), of("profile"))}
      </>}
      {section === "comparison" && <>
        {action("baseline", tr(locale, "设为基线"), select("runId", tr(locale, "运行"), completed.map(option)))}
        {action("verify", tr(locale, "验证"), <>
          {select("referenceId", tr(locale, "基线"), variants)}
          {select("implementationId", tr(locale, "实现"), variants)}{input}
        </>)}
        {action("compare", tr(locale, "比较"), <>
          {select("baselineId", tr(locale, "基线"), of("baseline").map(option), true, "baseline")}
          {select("runId", tr(locale, "运行"), completed.map(option), true, "run")}
          {select("verificationId", tr(locale, "验证"), of("verification").map(option), false)}
        </>)}
        {comparisonRows.every(Boolean) && <div className="perf-pair">
          {comparisonRows.map(row => row && <button key={row.id} className="perf-record" type="button" onClick={() => open(row.id)}>
            <strong>{performanceLabel(row)}</strong><Metrics row={row}/>
          </button>)}
        </div>}
        {list(tr(locale, "性能对比"), of("comparison"))}
        {list(tr(locale, "基线"), of("baseline"))}
        {list(tr(locale, "验证"), of("verification"))}
      </>}
      {section === "budget" && <>
        {!!capabilityIds.length && action("budget", tr(locale, "保存"), <>
          <label>{tr(locale, "能力")}<select name="capabilityId" value={capabilityId} onChange={event => setTarget(event.target.value)}>
            {capabilityIds.map(id => <option key={id}>{id}</option>)}
          </select></label>
          <fieldset key={[capabilityId, budget?.revision].join("/")}><legend>{tr(locale, "性能预算")}</legend>
            {(Object.keys(limitNames) as (keyof typeof limitNames)[]).map(key => <label key={key}>{limitLabel(key)}
              <input name={key} type="number" min={0} max={key === "maxErrorRate" ? 1 : undefined} step="any" defaultValue={budget?.limits?.[key]}/>
            </label>)}
            <label>{tr(locale, "强制")}<input name="mandatory" type="checkbox" defaultChecked={budget?.mandatory}/></label>
          </fieldset>
          {mandatoryLimit && <span role="alert">{tr(locale, "操作未通过校验，请核对后重试")}</span>}
        </>)}
        {list(tr(locale, "性能预算"), of("budget"))}
        {list(tr(locale, "性能回归"), of("regression"))}
      </>}
      {section === "selection" && <>
        <section className="perf-list"><h3>{tr(locale, "实现")}</h3>
          {capabilities.map(c => <div key={c.implementationId} className="perf-record">
            <strong>{c.capabilityId} · {c.implementationId} · r{c.revision}</strong>
            {c.currentImplementationId === c.implementationId && <strong>{tr(locale, "本次运行已选")}</strong>}
            <small>{tr(locale, "兼容性")} · {c.compatible == null ? "—" : statusLabel(c.compatible ? "verified" : "incompatible", locale)}</small>
            <details><summary>{tr(locale, "详情")}</summary><pre>{JSON.stringify(c, null, 2)}</pre></details>
          </div>)}
        </section>
        {list(tr(locale, "运行时选择"), of("selection"))}
        {list(tr(locale, "运行"), of("execution"))}
        {list(tr(locale, "兼容性"), of("variant"))}
        {list(tr(locale, "当前生效配置"), of("policy"))}
      </>}
      {section === "review" && <>
        {list(tr(locale, "优化候选"), of("proposal"))}
        {list(tr(locale, "评审记录"), of("review"))}
        {list(tr(locale, "性能回归"), of("regression"))}
      </>}
      {section === "history" && list(tr(locale, "审计证据"), rows)}
      {data?.nextCursor && <button type="button" disabled={busy} onClick={() => void refresh(undefined, data.nextCursor)}>{tr(locale, "加载更多")}</button>}
    </>}
  </div>;
}
