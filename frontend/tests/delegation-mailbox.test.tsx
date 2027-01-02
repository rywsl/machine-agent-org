import { expect, test } from "bun:test";
import { createRequire } from "node:module";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { DevelopmentPage } from "../src/components/DevelopmentPage";
import { readMailbox } from "../src/delegation-mailbox";
import { LocaleContext } from "../src/locale";

test("DevelopmentPage exposes a localized mailbox without loading it on the overview", () => {
  const overview = renderToStaticMarkup(<LocaleContext.Provider value="en-US">
    <DevelopmentPage data={{ projectId: "p", projectName: "Video Studio" }}/>
  </LocaleContext.Provider>);
  expect(overview).toContain("Delegation mailbox");
  expect(overview).not.toContain("delegation-results");
});

test("mailbox keeps original text and pins a reply across opaque cursors, rejecting revision drift", async () => {
  const oldFetch = globalThis.fetch;
  const requests: URL[] = [];
  const query = { projectId: "P&1", delegationId: "D+1", operation: "reply" } as const;
  const signal = new AbortController().signal;
  globalThis.fetch = (async (url, options) => {
    expect(options?.cache).toBe("no-store");
    requests.push(new URL(String(url), "http://localhost"));
    return Response.json({
      delegation: { delegationId: "D+1" },
      reply: { replyId: requests.length === 3 ? "R2" : "R1", originalBodyDigest: "original" },
      body: requests.length === 1 ? " # 研究\n" : " GPU\t✓\n",
      nextCursor: requests.length === 1 ? "opaque+&1=" : undefined,
    });
  }) as typeof fetch;
  try {
    const first = await readMailbox(query, signal);
    const full = await readMailbox(query, signal, first);
    expect(full.body).toBe(" # 研究\n GPU\t✓\n");
    expect(Object.fromEntries(requests[1].searchParams)).toEqual({ projectId: "P&1", delegationId: "D+1", replyId: "R1", cursor: "opaque+&1=" });
    await expect(readMailbox(query, signal, first)).rejects.toThrow("revision mismatch");
  } finally {
    globalThis.fetch = oldFetch;
  }
});

const chrome = process.env.MAO_ACCEPTANCE_CHROME ?? process.env.MAO_TEST_CHROME;
const puppeteer = () => createRequire(new URL("../../backend/package.json", import.meta.url))("rebrowser-puppeteer-core").default;
async function mailboxServer(handle: (req: Request, url: URL) => Response | Promise<Response>) {
  const assets = await Bun.build({
    entrypoints: [join(import.meta.dir, "fixtures/delegation-mailbox.tsx")],
    target: "browser", define: { "import.meta.env": "{}", "process.env.NODE_ENV": '"production"' },
  });
  const js = assets.outputs.find(output => output.path.endsWith(".js"))!;
  const css = assets.outputs.find(output => output.path.endsWith(".css"))!;
  return Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/") return new Response('<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/page.css"><div id="root"></div><script type="module" src="/page.js"></script>', { headers: { "Content-Type": "text/html" } });
      if (url.pathname === "/page.js") return new Response(js);
      if (url.pathname === "/page.css") return new Response(css);
      if (!url.pathname.startsWith("/api/v1/delegations/")) return new Response(null, { status: 404 });
      return handle(req, url);
    },
  });
}

if (chrome) test("desktop and mobile browse mailbox metadata, pinned originals, DAG, evidence, followups and receipts on demand", async () => {
  const calls: string[] = [];
  const server = await mailboxServer((_, url) => {
    const op = url.pathname.split("/").at(-1)!;
    const { projectId, delegationId = "D2", replyId, direction, professorId, cursor, depth, taskId } = Object.fromEntries(url.searchParams);
    calls.push(op);
    if (projectId !== "P1") return Response.json({ error: "hidden reason" }, { status: 403 });
    const delegation = {
      delegationId, rootTaskId: "T1", senderPrincipalId: "foreman",
      recipientPrincipalId: "professor.factory_systems", status: "completed", dependencyStale: true,
    };
    switch (op) {
      case "search": return Response.json(cursor ? { items: [{ ...delegation, delegationId: "D0" }] } : { items: [{ ...delegation, workItemId: taskId }], nextCursor: "older" });
      case "inbox":
      case "outbox": return Response.json({ items: [{ ...delegation, delegationId: op + "-" + (professorId ?? "self") }] });
      case "get": return Response.json({ delegation, body: "assemble video pipeline" });
      case "reply": return Response.json({
        delegation, reply: { replyId, receiptId: "receipt:R1", revision: 1, runId: "run:R1", artifactRefs: ["artifact:A"] },
        body: cursor ? "GPU <img src=x> ✓\n" : "# Research\n", nextCursor: cursor ? undefined : "tail",
      });
        case "lineage": return Response.json({ nodes: [delegation], items: direction === "upstream" ? [
          { delegationId, upstreamDelegationId: "D1", replyId: "R1", relation: "research_basis" },
          { delegationId, upstreamDelegationId: "D3", replyId: "R3", relation: "architecture_basis" },
          ...(depth === "2" ? [{ delegationId: "D1", upstreamDelegationId: "D0", relation: "parent" }] : []),
        ] : [{ delegationId: "D4", upstreamDelegationId: delegationId, relation: "followup" }] });
        case "context": return Response.json({ items: [{ forkId: "fork:F", reviewId: "review:Q" }] });
        case "evidence": return Response.json({ items: [{ artifactId: "artifact:A", source: "report:S" }] });
        case "history": return Response.json({ items: [{ kind: "followup", delegationId: "D4", replyId: "R4" }] });
        case "receipt": return Response.json({ items: [{ receiptId: url.searchParams.get("receiptId") }] });
      }
      return Response.json({}, { status: 400 });
  });
  try {
    const browser = await puppeteer().launch({ executablePath: chrome, headless: true });
    try {
      for (const width of [1280, 390]) {
        calls.length = 0;
        const page = await browser.newPage();
        page.setDefaultTimeout(5000);
        await page.setViewport({ width, height: 840 });
        await page.goto(String(server.url));
        const click = async (text: string) => page.evaluate((label: string) => {
          const button = [...document.querySelectorAll("button")].find(b => b.offsetWidth && b.textContent?.trim() === label);
          if (!button) throw new Error("Missing button " + label + " in " + document.body.innerText);
          button.click();
        }, text);
        const visible = (text: string) => page.waitForFunction((value: string) => document.body.innerText.includes(value), {}, text);
        await visible("委托信箱");
        expect(calls).toEqual([]);
        await click("委托信箱");
        await visible("依赖已更新");
        expect(calls).toEqual(["search"]);
        await click("加载更多");
        await visible("D0");
        await click("收件箱");
        await visible("inbox-professor.factory_systems");
        await page.select(".delegation-mailbox select", "professor.research");
        await visible("inbox-professor.research");
        await click("发件箱");
        await visible("outbox-professor.research");
        await click("项目历史");
        await visible("D2");
        expect(calls).toEqual(["search", "search", "inbox", "inbox", "outbox", "search"]);
        await page.click(".delegation-entry");
        await visible("assemble video pipeline");
        await click("上游委托");
        await visible("architecture_basis");
        await page.select(".delegation-mailbox label select", "2");
        await visible("parent");
        await click("回传原文 · R1");
        await visible("# Research");
        await click("加载更多");
        await visible("GPU <img src=x>");
        expect(await page.$eval("pre[data-original]", (pre: HTMLElement) => pre.textContent)).toBe("# Research\nGPU <img src=x> ✓\n");
        expect(await page.$("pre img")).toBeNull();
        await click("执行回执 · receipt:R1");
        await visible('"receiptId"');
        await click("上下文");
        await visible("review:Q");
        await click("证据来源");
        await visible("report:S");
        await click("历史");
        await visible("回传原文 · R4");
        await click("下游委托");
        await visible("追问");
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
        if (width === 390) await click("返回概览");
        else await click("概览");
        await page.waitForSelector(".development-work-item-entry .development-link-button");
        await page.click(".development-work-item-entry .development-link-button");
        await visible("Task+%1");
        expect(calls.at(-1)).toBe("search");
        await page.evaluate(() => window.dispatchEvent(new Event("switch-project")));
        await visible("读取失败，请重试。");
        const text = await page.evaluate(() => document.body.textContent);
        expect(text).not.toContain("D2");
        expect(text).not.toContain("hidden reason");
        await page.evaluate(() => window.dispatchEvent(new Event("switch-professor")));
        await visible("D2");
        await click("收件箱");
        await visible("inbox-self");
        expect(await page.$(".delegation-mailbox select")).toBeNull();
        await page.close();
      }
    } finally { await browser.close(); }
  } finally { server.stop(true); }
}, 60_000);

if (chrome) test("a scoped human follows Factory → Research in Chrome through project HTTP and SQLite without preloading either body", async () => {
  const { SqliteStore } = await import("../../backend/src/db");
  const { professorDevelopmentRepository } = await import("../../backend/src/professor-development-store");
  const { createDelegation, finishDelegation } = await import("../../backend/src/delegation-service");
  const { withReviewTransaction } = await import("../../backend/src/human-lock-context");
  const { handleProfessorDevelopmentHttp } = await import("../../backend/src/professor-development-http");
  const { db } = new SqliteStore(":memory:", ":memory:");
  const repo = professorDevelopmentRepository(db);
  const principal = { role: "viewer", principalKind: "human", principalId: "user", scoped: true, projects: new Set(["P1"]) };
  const original = "\n# Video source\nGPU memory 8GB ✓  \n";
  const request = "Design the video line";
  const calls: string[] = [];
  try {
    const { research, reply, factory } = await withReviewTransaction(repo, async tx => {
      const at = new Date().toISOString();
      const input = { projectId: "P1", senderPrincipalId: "foreman", senderPrincipalKind: "foreman", recipientPrincipalKind: "professor" };
      const research = await createDelegation(tx, {
        ...input, requestId: "research", recipientPrincipalId: "professor.research", body: "Research video deployment",
        context: [{ kind: "research_task", taskId: "task:deployment", revision: 1 }],
      }, at);
      const reply = await finishDelegation(tx, research.delegationId, {
        originalBody: original, status: "completed", structuredResult: { gpu: "8GB", evidence: "🎥".repeat(270_000) },
        evidence: [{ kind: "research_source", sourceId: "source:deployment" }],
      }, at);
      const factory = await createDelegation(tx, {
        ...input, requestId: "factory", recipientPrincipalId: "professor.factory_systems", body: request,
        dependencies: [{ delegationId: research.delegationId, replyId: reply.replyId, relation: "research_basis" }],
      }, at);
      await finishDelegation(tx, research.delegationId, {
        originalBody: "Later correction", supersedesReplyId: reply.replyId,
        context: [{ kind: "run", runId: "run:later" }], evidence: [{ kind: "research_source", sourceId: "source:later" }],
      }, at);
      return { research, reply, factory };
    });
    const server = await mailboxServer(async (req, url) => {
      calls.push(url.pathname.split("/").at(-1)!);
      return await handleProfessorDevelopmentHttp(req, url.pathname, principal, repo,
        (data, status = 200) => Response.json(data, { status }), "/api/v1") ?? new Response(null, { status: 404 });
    });
    try {
      const browser = await puppeteer().launch({ executablePath: chrome, headless: true });
      try {
        const page = await browser.newPage();
        page.setDefaultTimeout(7000);
        await page.goto(String(server.url));
        const click = async (selector: string) => {
          await page.waitForSelector(selector);
          await page.click(selector);
        };
        await page.waitForSelector(".development-tabs");
        await page.evaluate(() => Array.from(document.querySelectorAll("button")).find(node => node.textContent === "委托信箱")!.click());
        await click('[data-delegation="' + factory.delegationId + '"]');
        await page.waitForSelector('pre[data-original="get"]');
        expect(await page.$eval("pre[data-original]", (node: HTMLElement) => node.textContent)).toBe(request);
        expect(calls).toEqual(["search", "get"]);
        await click('[data-view="upstream"]');
        await click('[data-reply="' + reply.replyId + '"]');
        await page.waitForSelector('pre[data-original="reply"]');
        expect(await page.$eval("pre[data-original]", (node: HTMLElement) => node.textContent)).toBe(original);
        expect(await page.$eval(".delegation-mailbox > .delegation-controls strong", (node: HTMLElement) => node.textContent)).toBe(research.delegationId);
        await page.evaluate(() => Array.from(document.querySelectorAll("button")).find(node => node.textContent === "返回结果")!.click());
        await page.waitForSelector('pre[data-original="structured"]');
        const chunk = await page.$eval("pre[data-original]", (node: HTMLElement) => node.textContent);
        expect(chunk).toContain('"gpu":"8GB"');
        expect(chunk.length).toBeLessThanOrEqual(8193);
        await click('[data-view="context"]');
        await page.waitForFunction(() => document.body.innerText.includes("task:deployment"));
        expect(await page.evaluate(() => document.body.innerText)).not.toContain("run:later");
        await click('[data-view="evidence"]');
        await page.waitForFunction(() => document.body.innerText.includes("source:deployment"));
        expect(await page.evaluate(() => document.body.innerText)).not.toContain("source:later");
        expect(calls).toEqual(["search", "get", "lineage", "reply", "reply", "context", "evidence"]);
      } finally { await browser.close(); }
    } finally { server.stop(true); }
  } finally { db.close(); }
}, 60_000);
