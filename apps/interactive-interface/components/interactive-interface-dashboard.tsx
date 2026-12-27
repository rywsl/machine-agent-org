"use client";

import { useState } from "react";
import type { InteractiveInterfaceOperation, InteractiveInterfaceSnapshot } from "@/types/contracts";

function statusText(status: InteractiveInterfaceSnapshot["observed"]): string {
  return ({ starting: "启动中", ready: "就绪", degraded: "降级", blocked: "阻塞", stopping: "停止中", stopped: "已停止" })[status];
}

function statusClass(status: InteractiveInterfaceSnapshot["observed"]): string {
  return status === "ready" ? "status-ready" : status === "degraded" ? "status-degraded" : status === "blocked" ? "status-blocked" : "";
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
  const [busy, setBusy] = useState(false);
  const execute = async (operation: InteractiveInterfaceOperation) => {
    setBusy(true); setOperationState("提交中");
    try {
      const response = await fetch(`/api/interactive-interfaces/${encodeURIComponent(snapshot.interfaceId)}/operations`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(operation),
      });
      const body = await response.json() as { state?: string; error?: string };
      setOperationState(body.state ?? body.error ?? "已提交");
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
          <span className={`status ${statusClass(snapshot.observed)}`}><span className="status-dot" />{statusText(snapshot.observed)}</span>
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
                <div><div className="binding-name">{binding.productionUnitName}</div><div className="binding-meta">{binding.businessSystemId} · Machine {binding.machineName}</div></div>
                <span className={`status ${binding.health === "ready" ? "status-ready" : binding.health === "blocked" || binding.health === "rebind_required" ? "status-blocked" : "status-degraded"}`}><span className="status-dot" />{binding.health}</span>
              </div>
            ))}</div>}
          </div>
          <div className="card" id="operations">
            <div className="card-heading"><h2>可用操作</h2></div>
            <div className="action-list">
              <div className="action"><span>刷新聚合状态</span><button type="button" disabled={busy} onClick={() => execute({ operation: "refresh", requestId: crypto.randomUUID() })}>执行</button></div>
              <div className="action"><span>请求健康检查</span><button type="button" disabled={busy} onClick={() => execute({ operation: "health.check", requestId: crypto.randomUUID() })}>执行</button></div>
            </div>
            {operationState && <p className="muted" role="status" style={{ marginBottom: 0 }}>{operationState}</p>}
          </div>
        </section>
      </main>
    </div>
  );
}
