export default function HomePage() {
  const defaultInterfaceId = process.env.MAO_DEFAULT_INTERFACE_ID?.trim();
  return (
    <main className="main" style={{ minHeight: "100vh", display: "grid", placeItems: "center" }}>
      <section className="card" style={{ maxWidth: 620 }}>
        <span className="eyebrow">MAO interactive interface</span>
        <h1>选择一个交互界面</h1>
        <p className="muted">这是交互界面的 Next.js full-stack 中台入口。实际页面通过服务端 Bridge 读取控制面状态。</p>
        {defaultInterfaceId ? <a className="status" href={`/interactive-interface/${encodeURIComponent(defaultInterfaceId)}`} style={{ marginTop: 10 }}>打开已配置交互界面 →</a> : <p className="muted">请由部署配置 MAO_DEFAULT_INTERFACE_ID 后打开具体交互界面。当前页面不创建示例数据。</p>}
      </section>
    </main>
  );
}

