// Executable protocol peer for OfficialCliTransport. This process has only
// the rendered prompt and the run-local mailbox. No repository or service.
import { readdirSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";

const prompt = readFileSync(0, "utf8");
const packet = JSON.parse(prompt.split("[MAO_PROFESSOR_RUN]\n")[1]!.split("\n[/MAO_PROFESSOR_RUN]")[0]!);
const root = process.env.MAO_PROFESSOR_MAILBOX!;
const helper = prompt.match(/bun "([^"]+professor-mailbox\.mjs)" <operation>/)?.[1];
const mcp = prompt.includes("mao_professor.mailbox({op,args})");
if ((!helper && !mcp) || !root || process.env.MAO_FOREMAN_MAILBOX) throw new Error("No scoped Professor CLI");
const operations: string[] = [];

function openBridge() {
  const child = Bun.spawn([process.execPath, "--no-env-file", join(root, "responses", "professor-bridge.mjs"), root], {
    stdin: "pipe", stdout: "pipe", stderr: "inherit", windowsHide: true,
  });
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  async function rpc(method: string, id?: number, params?: object) {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    await child.stdin.flush();
    if (id === undefined) return;
    while (!pending.includes("\n")) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error("mailbox bridge disconnected");
      pending += decoder.decode(chunk.value, { stream: true });
    }
    const end = pending.indexOf("\n");
    const response = JSON.parse(pending.slice(0, end));
    pending = pending.slice(end + 1);
    if (response.id !== id || response.error) throw new Error("mailbox response invalid");
    return response.result;
  }
  return { rpc, async close() { await child.stdin.end(); await child.exited; } };
}
let bridge: ReturnType<typeof openBridge> | undefined;

async function call(op: string, args: Record<string, unknown> = {}) {
  if (!prompt.includes(op + "(")) throw new Error("undiscovered command " + op);
  operations.push(op);
  if (mcp) {
    if (!bridge) {
      bridge = openBridge();
      await bridge.rpc("initialize", 1, { protocolVersion: "2025-11-25", capabilities: {} });
      await bridge.rpc("notifications/initialized");
      const { tools } = await bridge.rpc("tools/list", 2);
      if (tools.length !== 1 || tools[0].name !== "mailbox") throw new Error("unexpected Professor MCP tools");
    }
    const result = await bridge.rpc("tools/call", 2 + operations.length, { name: "mailbox", arguments: { op, args } });
    const response = JSON.parse(result.content[0].text);
    if (!response.ok) throw new Error(op + " " + response.error?.code);
    return response.result;
  }
  const child = Bun.spawn([process.execPath, "--no-env-file", helper!, op, JSON.stringify(args)], {
    stdout: "pipe", stderr: "inherit", windowsHide: true,
  });
  const response = await new Response(child.stdout).json() as { ok: boolean; result: any; error?: { code: string } };
  if (await child.exited || !response.ok) throw new Error(op + " " + response.error?.code);
  return response.result;
}
async function readAll(delegationId: string, replyId: string) {
  let body = "", cursor: string | undefined;
  do {
    const page = await call("delegation.reply", { delegationId, replyId, cursor });
    body += page.body;
    cursor = page.nextCursor;
  } while (cursor);
  return body;
}
async function runTurn(): Promise<string> {
  const { delegationId, task } = packet;
  if (task === "simple") {
    return JSON.stringify({ answer: 42, calls: readdirSync(join(root, "requests")).length });
  }
  if (task === "support-tools") {
    const reflect = await call("learning.reflect", { requestId: "support-reflect", subjectType: "run", subjectId: delegationId, content: { note: "reflect" } });
    const ruminate = await call("learning.ruminate", { requestId: "support-ruminate", subjectType: "run", subjectId: delegationId, sourceIds: [reflect.record.id], content: { note: "ruminate" } });
    const meditate = await call("learning.meditate", { requestId: "support-meditate", subjectType: "run", subjectId: delegationId, sourceIds: [reflect.record.id], content: { note: "meditate" } });
    const learning = await call("learning.list", { kind: "reflect", limit: 25 });
    const knowledge = await call("knowledge.query", { q: "trace", limit: 25 });
    const schedules = await call("skill.schedule.get");
    const adversarial = await call("adversarial.query", { limit: 25 });
    const creative = await call("creative_advisory", { requestId: "support-creative", question: "How could this workflow feel clearer?", context: { trace: "fixture" } });
    return JSON.stringify({ reflect: reflect.record ? 1 : 0, ruminate: ruminate.record ? 1 : 0, meditate: meditate.record ? 1 : 0,
      learning: learning.records.length, knowledge: knowledge.records.length,
      schedules: schedules.schedules.length, adversarial: adversarial.records.length,
      creative: { advisoryOnly: creative.advisoryOnly, creativePerspective: creative.creativePerspective,
        executionAllowed: creative.executionAllowed, verificationRequired: creative.verificationRequired,
        epistemicStatus: creative.epistemicStatus, receiptId: creative.receiptId }, operations });
  }
  if (task === "creative-advisory") {
    const creative = await call("creative_advisory", { requestId: "creative-subprocess", question: "What interaction should users notice first?", context: { mode: "fixture" } });
    let rejected = false;
    try { await call("creative_advisory", { requestId: "creative-forged", question: "forged", executionAllowed: true }); }
    catch { rejected = true; }
    return JSON.stringify({ creative, rejected, operations });
  }
  if (task === "performance-trial") {
    const input = { title: "Video histogram", requestId: "trial-study", capabilityId: "mao.histogram" };
    const study = await call("perf.study", input);
    const repeated = await call("perf.study", input);
    const measurement = await call("perf.benchmark", {
      requestId: "trial-run", implementationId: "mao.histogram.reference", studyId: study.id, inputSize: 8192,
      samples: 5, warmup: 1, iterations: 2, environment: "development",
    });
    const { profile } = await call("perf.profile", { runId: measurement.runId });
    const overview = await call("perf.overview");
    const production = await call("production.read");
    return JSON.stringify({
      studyId: study.id, repeatedId: repeated.id, measurementId: measurement.id,
      runId: measurement.runId, status: measurement.status, sampleCount: profile.samples.length,
      phases: profile.stages.map((item: any) => item.name), elapsedMs: measurement.metrics.elapsedMs,
      found: overview.items.some((item: any) => item.id === study.id), production, operations,
    });
  }
  if (task === "research") {
    return "\n  " + JSON.stringify({
      report: "# Video\r\n测试源，保留尾随空格  \n", sources: ["https://example.test/video-42"],
      evidence: ["artifact://benchmark/video-42"], throughput: 42,
    }, null, 2) + "\n ";
  }
  if (task === "factory") {
    const graph = await call("delegation.lineage", { delegationId });
    const edge = graph.items.find((item: any) => item.relation === "research_basis");
    if (!edge?.replyId) throw new Error("missing research basis");
    const source = { delegationId: edge.upstreamDelegationId };
    const request = await call("delegation.get", source);
    const raw = await readAll(source.delegationId, edge.replyId);
    const context = await call("delegation.context", source);
    const evidence = await call("delegation.evidence", source);
    const followup = await call("delegation.followup", {
      ...source, replyId: edge.replyId, question: "8GB?", requestId: "ask-memory-1",
    });
    return JSON.stringify({
      source: source.delegationId, replyId: edge.replyId, request: request.body,
      sourceDigest: createHash("sha256").update(raw).digest("hex"),
      evidence: evidence.items.map((item: any) => item.refId),
      context: context.items.map((item: any) => item.refId),
      capacity: JSON.parse(raw).throughput * 2, followup: followup.delegation.delegationId, operations,
    });
  }
  if (task === "8GB?") {
    const graph = await call("delegation.lineage", { delegationId });
    const original = graph.items.find((item: any) => item.relation === "followup");
    const context = await call("delegation.context", { delegationId: original.upstreamDelegationId });
    return JSON.stringify({ memory: "8 GB", context: context.items.length, replyTo: original.replyId });
  }
  await call("delegation.inbox");
  return JSON.stringify({ operations });
}

try {
  const text = await runTurn();
  console.log(JSON.stringify({ type: "assistant", text }));
  console.log(JSON.stringify({ type: "result", result: "" }));
} catch (error) {
  console.log(JSON.stringify({ type: "error", message: String(error) }));
} finally { await bridge?.close(); }
