import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnOfficialProcess } from "../src/harness";
import { nativeCodexExecutable } from "../src/harness-local";
import { professorHarnessExecutor } from "../src/professor-harness";
import type { ProfessorTurnContext } from "../src/professor-runtime";

// Optional protocol replay against an installed Codex executable. The official
// CLI owns shell execution and tool round trips. No provider or real key.
export async function replayCodexInbox(context: ProfessorTurnContext, scenario: "delegation" | "performance" = "delegation") {
  const launcher = Bun.which(process.platform === "win32" ? "codex.cmd" : "codex") ?? Bun.which("codex");
  if (!launcher) throw new Error("Codex CLI required");
  const executable = nativeCodexExecutable(launcher);
  const home = mkdtempSync(join(tmpdir(), "mao-codex-mailbox-replay-"));
  if (process.platform === "win32") writeFileSync(join(home, "config.toml"), '[windows]\nsandbox = "unelevated"\n');
  const requests: string[] = [];
  let current = "", source = "", replyId = "", raw = "";
  let studyId = "", benchmarkId = "", measurementId = "", elapsedMs = 0;
  let contextCount = 0;
  let failure: unknown;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/responses") return new Response("missing", { status: 404 });
      try {
        const data = await request.json() as any;
        const round = requests.push(JSON.stringify(data.input));
        const text = data.input.flatMap((part: any) => Array.isArray(part.content) ? part.content.map((block: any) => block.text) : []).join("\n");
        const helper = text.match(/bun "([^"]+professor-mailbox\.mjs)" <operation>/)?.[1];
        if (data.tools.some((tool: any) => tool.name?.startsWith("multi_agent"))) throw new Error("unexpected multi-agent tools");
        const query = (op: string, args: Record<string, string | number>) => {
          if (!text.includes(op + "(")) throw new Error("no mailbox contract for " + op);
          const call = { type: "function_call", id: "fc_" + round, call_id: "call_" + round };
          if (!helper) {
            const ns = data.tools.find((tool: any) => tool.name === "mcp__mao_professor");
            if (!ns || ns.tools.length !== 1 || ns.tools[0].name !== "mailbox") throw new Error("CLI did not advertise one scoped mailbox");
            return { ...call, name: "mailbox", namespace: ns.name, arguments: JSON.stringify({ op, args }) };
          }
          const name = data.tools.find((tool: any) => ["exec_command", "shell_command"].includes(tool.name))?.name;
          if (!name || /["'$`]/.test(helper) || Object.values(args).some(value => !/^[\w.-]+$/.test(String(value)))) throw new Error("invalid CLI contract");
          const command = `bun "${helper}" ${op} '${JSON.stringify(args)}'`;
          return { ...call, name, arguments: JSON.stringify(name === "exec_command" ? { cmd: command, yield_time_ms: 20_000 } : { command, timeout_ms: 20_000 }) };
        };
        const readLast = () => {
          const output = data.input.find((part: any) => part.type === "function_call_output" && part.call_id === "call_" + (round - 1))?.output;
          const value = Array.isArray(output) ? output.map(part => part.text).join("\n") : String(output);
          const response = JSON.parse(value.slice(value.indexOf('{"id":"r-')));
          if (!response.ok) throw new Error(response.error.code);
          return response.result;
        };
        let item: object;
        if (scenario === "performance") {
          if (round === 1) {
            item = query("perf.study", { title: "Histogram", capabilityId: "mao.histogram", requestId: "native-study" });
          } else if (round === 2) {
            studyId = readLast().id;
            item = query("perf.benchmark", { studyId, implementationId: "mao.histogram.typed", requestId: "native-run",
              samples: 5, inputSize: 8192, iterations: 2, warmup: 1, environment: "development" });
          } else if (round === 3) {
            const measurement = readLast();
            benchmarkId = measurement.runId;
            measurementId = measurement.id;
            elapsedMs = measurement.metrics.elapsedMs;
            item = query("perf.profile", { runId: benchmarkId });
          } else if (round === 4) {
            const { profile } = readLast();
            const answer = { studyId, measurementId, benchmarkId, elapsedMs, samples: profile.samples.length };
            item = { type: "message", id: "msg_perf", role: "assistant", status: "completed", content: [
              { type: "output_text", text: JSON.stringify(answer), annotations: [] },
            ] };
          } else throw new Error("unexpected performance repeat");
        } else if (round === 1) {
          current = JSON.parse(text.split("[MAO_PROFESSOR_RUN]\n")[1].split("\n[/MAO_PROFESSOR_RUN]")[0]).delegationId;
          item = query("delegation.inbox", {});
        } else if (round === 2) {
          if (!readLast().items.some((entry: any) => entry.delegationId === current)) throw new Error("missing current delegation");
          item = query("delegation.lineage", { delegationId: current });
        } else if (round === 3) {
          const edge = readLast().items.find((entry: any) => entry.relation === "research_basis");
          source = edge.upstreamDelegationId;
          replyId = edge.replyId;
          item = query("delegation.reply", { delegationId: source, replyId });
        } else if (round === 4) {
          raw = readLast().body;
          item = query("delegation.context", { delegationId: source });
        } else if (round === 5) {
          contextCount = readLast().items.length;
          item = query("delegation.evidence", { delegationId: source });
        } else if (round === 6) {
          const evidenceCount = readLast().items.length;
          const answer = { source, replyId, contextCount, evidenceCount, sourceDigest: createHash("sha256").update(raw).digest("hex"),
            capacity: JSON.parse(raw).throughput * 2 };
          item = { type: "message", id: "msg_result", role: "assistant", status: "completed", content: [
            { type: "output_text", text: JSON.stringify(answer), annotations: [] },
          ] };
        } else throw new Error("unexpected repeat");
        const id = "resp_" + round;
        const frames = [
          { type: "response.created", response: { id, status: "in_progress" } },
          { type: "response.output_item.done", output_index: 0, item },
          { type: "response.completed", response: { id, status: "completed", output: [item] } },
        ];
        return new Response(frames.map(frame => "event: " + frame.type + "\ndata: " + JSON.stringify(frame) + "\n\n").join(""),
          { headers: { "content-type": "text/event-stream" } });
      } catch (error) {
        failure = error;
        return new Response("invalid fixture request", { status: 400 });
      }
    },
  });
  try {
    const executor = professorHarnessExecutor({ profile: {
      runtime: "codex", interfaceType: "official-cli", model: "gpt-5.4", baseUrl: server.url.origin + "/v1",
      env: { OPENAI_API_KEY: "fixture-only", CODEX_HOME: home, NO_PROXY: "localhost,127.0.0.1" },
    }, spawn: (argv, options) => spawnOfficialProcess(argv, { ...options, localLaunch: [executable] }) });
    const result = await executor({ ...context, signal: AbortSignal.any([context.signal, AbortSignal.timeout(60_000)]) });
    return { result, requests };
  } catch (error) { throw failure ?? error; }
  finally {
    await server.stop(true);
    rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  }
}
