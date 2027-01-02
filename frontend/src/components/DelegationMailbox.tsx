import { useEffect, useRef, useState } from "react";
import { ApiError } from "../api";
import { readMailbox, type MailboxFolder, type MailboxItem, type MailboxPage, type MailboxQuery } from "../delegation-mailbox";
import { useLocale } from "../locale";
import { statusLabel } from "../status-labels";
import { tr } from "../translations";
import "./delegation-mailbox.css";

const folders = { search: "项目历史", inbox: "收件箱", outbox: "发件箱" } as const;
const views = {
  get: "委托原文", reply: "回传原文", upstream: "上游委托", downstream: "下游委托",
  context: "上下文", evidence: "证据来源", history: "历史", receipt: "执行回执",
} as const;
type Selection = { delegationId: string; replyId?: string; receiptId?: string; view: keyof typeof views; depth?: number; format?: "structured" };
type Professor = { id: string; name: string };
type OpenRecord = (selection: Selection) => void;

function useMailbox(query: MailboxQuery) {
  const [page, setPage] = useState<MailboxPage>();
  const [busy, setBusy] = useState(true);
  const [failed, setFailed] = useState(false);
  const request = useRef<AbortController | undefined>(undefined);
  const load = async (previous?: MailboxPage) => {
    request.current?.abort();
    const controller = request.current = new AbortController();
    setBusy(true);
    setFailed(false);
    try {
      const next = await readMailbox(query, controller.signal, previous);
      if (!controller.signal.aborted) setPage(next);
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof ApiError && [401, 403, 404].includes(error.status)) setPage(undefined);
      setFailed(true);
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  };
  // The parent keys this viewer by query, so a project or record switch drops all previous pages.
  useEffect(() => {
    void load();
    return () => request.current?.abort();
  }, []);
  return { page, busy, failed, more: () => load(page) };
}

function Summary({ item, professors }: { item: MailboxItem; professors: Professor[] }) {
  const locale = useLocale();
  const name = (id?: string) => professors.find(p => p.id === id)?.name || id;
  return <>
    <strong>{item.delegationId}</strong>
    {item.status && <span className="development-status">{statusLabel(item.status, locale)}</span>}
    {item.dependencyStale && <span className="development-status development-status-stale">{tr(locale, "依赖已更新")}</span>}
    <small>{name(item.senderPrincipalId)} → {name(item.recipientPrincipalId)}</small>
    <small>{[item.workItemId || item.rootTaskId, item.revision != null && "r" + item.revision, item.createdAt].filter(Boolean).join(" · ")}</small>
  </>;
}

function RecordData({ value }: { value: unknown }) {
  return <pre>{JSON.stringify(value, null, 2)}</pre>;
}

function LinkedRecord({ item, query, nodes, open }: {
  item: MailboxItem; query: MailboxQuery; nodes: MailboxItem[]; open: OpenRecord;
}) {
  const locale = useLocale();
  const upstream = item.upstreamDelegationId;
  const replyOwner = upstream ?? item.delegationId ?? query.delegationId!;
  const delegation = (id: string) => {
    const node = nodes.find(row => row.delegationId === id);
    return <button type="button" onClick={() => open({ delegationId: id, view: "get" })}>
      {id}{node?.recipientPrincipalId && " · " + node.recipientPrincipalId}
      {node?.dependencyStale && " · " + tr(locale, "依赖已更新")}
    </button>;
  };
  return <article className="delegation-record">
    <div className="delegation-controls">
      {item.delegationId && (upstream || item.delegationId !== query.delegationId) && delegation(item.delegationId)}
      {upstream && <>← {delegation(upstream)}</>}
      <strong>{item.relation === "followup" || item.kind === "followup" ? tr(locale, "追问") : item.relation || item.kind}</strong>
      {item.replyId && <button type="button" data-reply={item.replyId} onClick={() => open({ view: "reply", delegationId: replyOwner, replyId: item.replyId })}>
        {tr(locale, "回传原文")} · {item.replyId}
      </button>}
      {query.operation !== "receipt" && item.receiptId && <button type="button" onClick={() => open({
        view: "receipt", delegationId: item.delegationId ?? query.delegationId!, receiptId: item.receiptId,
      })}>{tr(locale, "执行回执")} · {item.receiptId}</button>}
      {item.revision != null && <small>r{item.revision}</small>}
      {item.createdAt && <small>{item.createdAt}</small>}
    </div>
    <RecordData value={item}/>
  </article>;
}

function MailboxResults({ query, professors, open }: {
  query: MailboxQuery; professors: Professor[]; open: OpenRecord;
}) {
  const locale = useLocale();
  const { page, failed, busy, more } = useMailbox(query);
  const details = page?.reply ?? page?.delegation;
  return <div className="delegation-results" aria-busy={busy}>
    {page?.body !== undefined && <article className="delegation-record">
      {page.delegation && <div className="delegation-controls"><Summary item={page.delegation} professors={professors}/></div>}
      {details?.replyId && <strong>{details.replyId} · r{details.revision}</strong>}
      {query.format && <strong>{tr(locale, "返回结果")}</strong>}
      <pre data-original={query.format ?? query.operation}>{page.body}</pre>
      {page.structuredResultPaged && details?.replyId && <button type="button" onClick={() => open({
        view: "reply", format: "structured", delegationId: query.delegationId!, replyId: details.replyId,
      })}>{tr(locale, "返回结果")}</button>}
      {details?.receiptId && <button type="button" onClick={() => open({
        delegationId: query.delegationId!, receiptId: details.receiptId, view: "receipt",
      })}>{tr(locale, "执行回执")} · {details.receiptId}</button>}
      <details><summary>{tr(locale, "详情")}</summary><RecordData value={details}/></details>
      {page.structuredResult != null && <details><summary>{tr(locale, "返回结果")}</summary><RecordData value={page.structuredResult}/></details>}
    </article>}
    {page?.items?.map((item, i) => query.delegationId
      ? <LinkedRecord key={i} item={item} nodes={page.nodes ?? []} query={query} open={open}/>
      : item.delegationId && <button className="delegation-entry" key={item.delegationId} type="button" data-delegation={item.delegationId}
          onClick={() => open({ delegationId: item.delegationId!, view: "get" })}>
          <Summary item={item} professors={professors}/>
        </button>)}
    {!busy && !failed && page?.items?.length === 0 && <div className="development-empty">{tr(locale, "暂无记录")}</div>}
    {busy && <span role="status">{tr(locale, "正在加载…")}</span>}
    {failed && <span role="alert">{tr(locale, "读取失败，请重试。")}</span>}
    {!busy && (page?.nextCursor || failed) && <button type="button" onClick={more}>{tr(locale, failed ? "查询" : "加载更多")}</button>}
  </div>;
}

export function DelegationMailbox({ projectId, professors, initialTaskId = "", personal = false }: {
  projectId?: string; professors: Professor[]; initialTaskId?: string; personal?: boolean;
}) {
  const locale = useLocale();
  const [filters, setFilters] = useState({ operation: "search" as MailboxFolder, professorId: "", q: "", taskId: initialTaskId, status: "" });
  const [applied, setApplied] = useState(filters);
  const [refresh, setRefresh] = useState(0);
  const [stack, setStack] = useState<Selection[]>([]);
  if (!projectId) return <div className="development-empty">{tr(locale, "暂无记录")}</div>;
  const current = stack.at(-1);
  const open: OpenRecord = row => setStack(previous => [...previous, row]);
  const replace = (row: Selection) => setStack(previous => [...previous.slice(0, -1), row]);
  const submit = (next: typeof filters) => {
    setFilters(next);
    setApplied(next);
    setRefresh(r => r + 1);
    setStack([]);
  };
  const detailQuery: MailboxQuery | undefined = current && {
    projectId, delegationId: current.delegationId,
    ...(current.view === "upstream" || current.view === "downstream"
      ? { operation: "lineage", direction: current.view, depth: current.depth ?? 1 }
      : {
          operation: current.view,
          format: current.format,
          replyId: ["reply", "context", "evidence"].includes(current.view) ? current.replyId : undefined,
          receiptId: current.receiptId,
        }),
  };
  return <div className="delegation-mailbox">
    <div hidden={!!current}>
      <form className="delegation-controls" onSubmit={event => { event.preventDefault(); submit(filters); }}>
        {(Object.keys(folders) as MailboxFolder[]).map(operation => <button type="button" key={operation}
          disabled={!personal && operation !== "search" && !professors.length} aria-pressed={applied.operation === operation}
          onClick={() => submit({ ...filters, operation, professorId: personal || operation === "search" ? "" : filters.professorId || professors[0].id })}>
          {tr(locale, folders[operation])}
        </button>)}
        {(!personal || filters.operation === "search") && <select aria-label="Professor" value={filters.professorId} onChange={event => submit({ ...filters, professorId: event.target.value })}>
          {filters.operation === "search" && <option value="">{tr(locale, "所有教授")}</option>}
          {professors.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>}
        <input type="search" aria-label={tr(locale, "查询")} placeholder={tr(locale, "输入关键词筛选，展开后读取记录")}
          value={filters.q} onChange={event => setFilters({ ...filters, q: event.target.value })}/>
        {(["taskId", "status"] as const).map(field => <input key={field} aria-label={tr(locale, field === "taskId" ? "任务 ID" : "状态")}
          placeholder={tr(locale, field === "taskId" ? "任务 ID" : "状态")} value={filters[field]}
          onChange={event => setFilters({ ...filters, [field]: event.target.value })}/>)}
        <button type="submit">{tr(locale, "查询")}</button>
      </form>
      <MailboxResults key={refresh} query={{ ...applied, projectId }} professors={professors} open={open}/>
    </div>
    {current && detailQuery && <>
      <div className="delegation-controls">
        {stack.length > 1 && <button type="button" onClick={() => setStack(stack.slice(0, -1))}>← {tr(locale, "返回上一条")}</button>}
        <button type="button" onClick={() => setStack([])}>{tr(locale, "关闭详情")}</button>
        <strong>{current.delegationId}</strong>
        {detailQuery.replyId && <small>{detailQuery.replyId}</small>}
      </div>
      <div className="delegation-controls">
        {(Object.keys(views) as Selection["view"][]).map(view => <button key={view} data-view={view} type="button"
          aria-pressed={!current.format && view === current.view} onClick={() => replace({
            delegationId: current.delegationId, replyId: current.replyId, view,
          })}>{tr(locale, views[view])}</button>)}
        {detailQuery.direction && <label>{tr(locale, "追溯深度")} <select value={current.depth ?? 1}
          onChange={event => replace({ ...current, depth: Number(event.target.value) })}>
          {[1, 2, 3, 4].map(depth => <option key={depth}>{depth}</option>)}
        </select></label>}
      </div>
      <MailboxResults key={JSON.stringify(detailQuery)} query={detailQuery} professors={professors} open={open}/>
    </>}
  </div>;
}
