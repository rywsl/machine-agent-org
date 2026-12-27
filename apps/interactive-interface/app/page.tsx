import Link from "next/link";

export default function HomePage() {
  return (
    <main className="main" style={{ minHeight: "100vh", display: "grid", placeItems: "center" }}>
      <section className="card" style={{ maxWidth: 620 }}>
        <span className="eyebrow">MAO interactive interface</span>
        <h1>选择一个交互界面</h1>
        <p className="muted">这是交互界面的 Next.js full-stack 中台入口。实际页面通过服务端 Bridge 读取控制面状态。</p>
        <Link className="status" href="/interactive-interface/demo" style={{ marginTop: 10 }}>打开示例交互界面 →</Link>
      </section>
    </main>
  );
}
