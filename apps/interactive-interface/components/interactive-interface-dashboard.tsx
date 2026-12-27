"use client";

import { useCallback, useEffect, useState } from "react";
import type { InteractiveInterfaceOperation, InteractiveInterfaceSnapshot } from "@/types/contracts";

export function statusText(status: InteractiveInterfaceSnapshot["observed"]): string {
  return ({ starting: "启动中", ready: "就绪", degraded: "降级", blocked: "阻塞", stopping: "停止中", stopped: "已停止" })[status] ?? "状态未知";
}

function statusClass(status: InteractiveInterfaceSnapshot["observed"]): string {
  return status === "ready" ? "status-ready" : status === "degraded" ? "status-degraded" : status === "blocked" ? "status-blocked" : "";
}

export function dependencyHealthText(health: InteractiveInterfaceSnapshot["bindings"][number]["health"]): string {
  return ({ ready: "就绪", degraded: "降级", blocked: "阻塞", stale: "已过期", rebind_required: "需要重新绑定" })[health];
}

export function operationStateText(state: string | undefined): string {
  return ({
    accepted: "已接受，等待 Machine 回执",
    returned: "已完成",
    failed: "失败",
    unknown: "结果未知，需要对账",
    cancelled: "已取消",
    pending: "等待处理",
    queued: "已排队，等待处理",
  } as Record<string, string>)[state ?? ""] ?? "已提交";
}

type OperationResponse = {
  state?: string;
  receiptId?: string;
  error?: string;
  errorCode?: string;
  code?: string;
  message?: string;
};

export function operationFeedback(response: OperationResponse): string {
  const parts = [operationStateText(response.state)];
  if (response.receiptId) parts.push(`回执 ${response.receiptId}`);
  if (response.errorCode || response.code) parts.push(`错误 ${response.errorCode ?? response.code}`);
  if (response.message && !response.state) parts.push(response.message);
  return parts.join(" · ");
}

export function InteractiveInterfaceDashboard({
  initialSnapshot,
  loadError,
}: {
  initialSnapshot: InteractiveInterfaceSnapshot;
  loadError?: string;
}) {
  const [snapshot, setSnapshot] = useState(initialSnapshot);
  const [operationState, setOperationState] = useState<string>();
  const [liveState, setLiveState] = useState("等待实时状态");
  const [busy, setBusy] = useState(false);
  const interfaceId = initialSnapshot.interfaceId;

  const refreshSnapshot = useCallback(async (): Promise<InteractiveInterfaceSnapshot> => {
    const response = await fetch(`/api/interactive-interfaces/${encodeURIComponent(interfaceId)}/snapshot`, {
      cache: "no-store",
      headers: { accept: "application/json" },
    });
    const body = await response.json().catch(() => null) as InteractiveInterfaceSnapshot | { message?: string } | null;
    if (!response.ok || !body || !("interfaceId" in body)) {
      throw new Error(body && "message" in body && body.message ? body.message : "状态刷新失败");
    }
    setSnapshot(body);
    return body;
  }, [interfaceId]);

  useEffect(() => {
    if (loadError) {
      setLiveState("实时状态未连接");
      return;
    }
    const source = new EventSource(`/api/interactive-interfaces/${encodeURIComponent(interfaceId)}/events`);
    const onEvent = (event: MessageEvent<string>) => {
      try {
        const value = JSON.parse(event.data) as { interfaceId?: string; acceptedAt?: string; type?: string };
        if (value.interfaceId && value.interfaceId !== interfaceId) return;
        void refreshSnapshot()
          .then(() => setLiveState(value.type ? `已收到 ${value.type}` : "实时状态已更新"))
          .catch(() => {
            setLiveState("状态已变更，但刷新快照失败");
            setSnapshot(current => ({ ...current, updatedAt: value.acceptedAt ?? new Date().toISOString() }));
          });
      } catch {
        setLiveState("实时状态事件格式无效");
      }
    };
    const onError = () => setLiveState("状态流暂时断开，正在等待重连");
    source.addEventListener("mao.event", onEvent as EventListener);
    source.addEventListener("error", onError);
    return () => {
      source.removeEventListener("mao.event", onEvent as EventListener);
      source.removeEventListener("error", onError);
      source.close();
    };
  }, [interfaceId, loadError, refreshSnapshot]);

  const execute = async (operation: InteractiveInterfaceOperation) => {
    setBusy(true); setOperationState("提交中");
    try {
      const response = await fetch(`/api/interactive-interfaces/${encodeURIComponent(snapshot.interfaceId)}/operations`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(operation),
      });
      const body = await response.json() as OperationResponse;
      setOperationState(operationFeedback(body));
      try {
        await refreshSnapshot();
      } catch {
        setLiveState("操作已返回，但状态刷新失败");
      }
    } catch (error) {
      setOperationState(error instanceof Error ? error.message : "操作失败");
    } finally { setBusy(false); }
  };
  const readyCount = snapshot.bindings.filter(binding => binding.health === "ready").length;
  const blockedCount = snapshot.bindings.filter(binding => binding.health === "blocked" || binding.health === "rebind_required").length;
  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="brand"><span className="brand-mark">I</span><span>交互界面</span></div>
        <nav className="nav" aria-label="交互界面导航">
          <a href="#overview" aria-current="page">总览</a>
          <a href="#production-units">生产单元</a>
          <a href="#operations">操作</a>
        </nav>
      </aside>
      <main className="main">
        <header className="topbar" id="overview">
          <div><span className="eyebrow">interactive interface</span><h1>{snapshot.name}</h1><p className="muted">{snapshot.description ?? "聚合多个生产单元的用户前台"}</p></div>
          <div className="status-stack"><span className={`status ${statusClass(snapshot.observed)}`}><span className="status-dot" />{statusText(snapshot.observed)}</span><span className="muted live-state" role="status">{liveState}</span></div>
        </header>
        {loadError && <p className="error" role="status">控制面暂不可用。{loadError}</p>}
        <section className="grid summary-grid" aria-label="交互界面摘要">
          <div className="card metric"><span className="muted">关联生产单元</span><strong>{snapshot.bindings.length}</strong></div>
          <div className="card metric"><span className="muted">正常依赖</span><strong>{readyCount}</strong></div>
          <div className="card metric"><span className="muted">需要处理</span><strong>{blockedCount}</strong></div>
          <div className="card metric"><span className="muted">运行代次</span><strong style={{ fontSize: 15 }}>{snapshot.generation}</strong></div>
        </section>
        <section className="grid content-grid">
          <div className="card" id="production-units">
            <div className="card-heading"><h2>生产单元</h2><span className="pill">{new Date(snapshot.updatedAt).toLocaleString("zh-CN")}</span></div>
            {snapshot.bindings.length === 0 ? <div className="empty">暂无关联生产单元</div> : <div className="binding-list">{snapshot.bindings.map(binding => (
              <div className="binding" key={binding.bindingId}>
                <div><div className="binding-name">{binding.productionUnitName}</div><div className="binding-meta">{binding.businessSystemId} · Machine {binding.machineName} · {binding.required ? "必需" : "可选"} · {binding.apiRevision ?? "current"}</div></div>
                <span className={`status ${binding.health === "ready" ? "status-ready" : binding.health === "blocked" || binding.health === "rebind_required" || binding.health === "stale" ? "status-blocked" : "status-degraded"}`}><span className="status-dot" />{dependencyHealthText(binding.health)}</span>
                {binding.health === "ready" && binding.apiRevision && <button
                  type="button"
                  className="binding-action"
                  disabled={busy || binding.access !== "control"}
                  aria-label={`提交 ${binding.productionUnitName} 的控制意图，Machine ${binding.machineName}，交互界面代次 ${snapshot.generation}，API ${binding.apiRevision}`}
                  title={`影响生产单元 ${binding.productionUnitName} · Machine ${binding.machineName} · 交互界面代次 ${snapshot.generation} · API ${binding.apiRevision}`}
                  onClick={() => execute({ operation: "interface.control", requestId: crypto.randomUUID(), bindingId: binding.bindingId, productionUnitId: binding.productionUnitId, machineId: binding.machineId, ...(binding.instanceRef && { instanceRef: binding.instanceRef }), apiRevision: binding.apiRevision!, args: { source: "interactive-interface" } })}
                >提交 {binding.productionUnitName} 控制意图</button>}
              </div>
            ))}</div>}
          </div>
          <div className="card" id="operations">
            <div className="card-heading"><h2>可用操作</h2></div>
            <div className="action-list">
              <div className="action"><span>刷新聚合状态<small>读取当前生产单元和依赖状态</small></span><button type="button" disabled={busy} onClick={() => execute({ operation: "refresh", requestId: crypto.randomUUID() })}>读取</button></div>
              <div className="action"><span>请求健康检查<small>只读检查，不改变生产事实</small></span><button type="button" disabled={busy} onClick={() => execute({ operation: "health.check", requestId: crypto.randomUUID() })}>读取</button></div>
            </div>
            {operationState && <p className="muted" role="status" style={{ marginBottom: 0 }}>{operationState}</p>}
          </div>
        </section>
      </main>
    </div>
  );
}
