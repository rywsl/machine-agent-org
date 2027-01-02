import { join } from "node:path";
import { AcpTransport, acpSpawnForRoot, type AcpSpawn } from "./acp";
import {
  OfficialCliTransport,
  harnessControlPlaneRoot,
  harnessEndpointEnv,
  harnessEventOfficialFailure,
  harnessEventTerminal,
  harnessEventTransportFailure,
  harnessFailureReason,
  resolveOfficialHarness,
  useAcpProcess,
  type HarnessEvent,
  type OfficialSpawn,
  type HarnessSessionRequest,
} from "./harness";
import { HarnessTurn } from "./harness-turn";
import type { ProfessorExecutor, ProfessorTurnContext, ProfessorTurnResult } from "./professor-runtime";
import { getActivePlatformSettings, type PlatformLocale } from "./platform-settings";
import { renderPrompt } from "./prompt-library";
import { resolveProfessorExecutionPolicy } from "./professor-execution-policy";
import { openProfessorDelegationMailbox } from "./professor-delegation-mailbox";

/** Host-owned profile for a Professor Harness turn. Credentials must be
 * supplied by the host through `env` or a secret resolver. The control plane
 * never resolves provider credentials or calls a model API directly. */
export type ProfessorHarnessProfile = {
  runtime: string;
  model?: string;
  baseUrl?: string;
  base_url?: string;
  image?: string;
  containerImage?: string;
  network?: "none" | "egress" | "bridge";
  interfaceType?: "acp" | "official-cli";
  interface_type?: "acp" | "official-cli";
  cwd?: string;
  env?: Record<string, string>;
  thinkingEffort?: string;
  contextTokens?: number;
  maxTurns?: number;
  promptLocale?: PlatformLocale;
};

export type ProfessorHarnessExecutorOptions = {
  profile: ProfessorHarnessProfile;
  spawn?: OfficialSpawn;
  acpSpawn?: AcpSpawn;
  factoryRoot?: string;
  contract?: string;
  /** Optional stable session prefix. It prevents Professor sessions from
   * sharing state with Foreman or Operator sessions. */
  sessionNamespace?: string;
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function collectArtifacts(event: HarnessEvent, artifacts: Set<string>): void {
  const metadata = asRecord(event.metadata);
  const candidates: unknown[] = [metadata?.artifact, metadata?.artifactRef, metadata?.artifact_ref, metadata?.ref];
  const record = asRecord(metadata?.record);
  if (record) candidates.push(record.ref, record.artifact_ref, record.artifactRef);
  for (const candidate of candidates) {
    if (typeof candidate === "string" && /^(?:artifact|record|material):\/\//.test(candidate)) artifacts.add(candidate);
  }
  if (event.type === "record" && typeof event.text === "string" && /^(?:artifact|record|material):\/\//.test(event.text.trim())) artifacts.add(event.text.trim());
}

function parseOutput(text: string): unknown {
  const value = text.trim();
  if (!value) return "";
  try { return JSON.parse(value); } catch { return value; }
}

/** Build a ProfessorExecutor backed by the same official Harness transports
 * used by Foreman and Operator. Every invocation gets a private HarnessTurn,
 * and the immutable Professor snapshot is copied into the task. */
export function professorHarnessExecutor(options: ProfessorHarnessExecutorOptions): ProfessorExecutor {
  const runtime = options.profile.runtime?.trim();
  if (!runtime) throw new Error("PROFESSOR_HARNESS_RUNTIME_REQUIRED");
  const definition = resolveOfficialHarness(runtime);
  if (!definition) throw new Error(`unknown official Harness: ${runtime}`);
  const namespace = options.sessionNamespace?.trim() || "professor";
  return async (context: ProfessorTurnContext): Promise<ProfessorTurnResult> => {
    const turn = new HarnessTurn();
    let mailbox: Awaited<ReturnType<typeof openProfessorDelegationMailbox>> | undefined;
    const abort = () => { void turn.close(); };
    if (context.signal.aborted) context.signal.throwIfAborted();
    context.signal.addEventListener("abort", abort, { once: true });
    try {
      const interfaceType = options.profile.interfaceType ?? options.profile.interface_type;
      const baseUrl = options.profile.baseUrl ?? options.profile.base_url;
      const image = options.profile.image ?? options.profile.containerImage;
      const requestedNetwork = options.profile.network;
      const network = requestedNetwork === "none" || requestedNetwork === "egress" || requestedNetwork === "bridge"
        ? requestedNetwork : image ? "egress" : "none";
      const acp = interfaceType === "acp" || interfaceType === undefined
        ? useAcpProcess(options.spawn, options.acpSpawn)
        : false;
      const transport = acp
        ? new AcpTransport(definition, turn.ownProcess(options.acpSpawn ?? acpSpawnForRoot(options.factoryRoot)))
        : new OfficialCliTransport(definition, turn.ownCliProcess(options.spawn));
      const { runId, generation, task, projectId, delegationId, senderPrincipalId, senderPrincipalKind, snapshot, input: data } = context;
      const escalationRequest = snapshot.allowAutonomousEscalation && !snapshot.subagentsEnabled
        ? { kind: "professor.escalate", runId, generation, reason: "" } : undefined;
      const input = JSON.stringify({ runId, generation, task, projectId, delegationId, senderPrincipalId, senderPrincipalKind,
        snapshot, input: data, escalationRequest });
      // The Harness profile is a configured fallback for simple work.  For
      // complex work and ordinary delegation the host-owned policy must still
      // select the highest compatible tier for this runtime.  Allowing a
      // profile's saved thinkingEffort to win here would silently downgrade a
      // board transformation or consultation even though the policy requires
      // the appropriate maximum.
      const selectEffort = (harnessOptions?: string[]) => resolveProfessorExecutionPolicy({
        intent: context.snapshot.executionIntent,
        configuredEffort: options.profile.thinkingEffort ?? context.snapshot.effort,
        professorSubagentsEnabled: context.snapshot.subagentsEnabled,
        harnessOptions,
        harnessTarget: {
          runtime,
          model: options.profile.model,
          base_url: baseUrl,
          execution_mode: image ? "trusted_container" : "native_host",
          image,
          transport: acp ? "acp" : "official-cli",
        },
      }).effort;
      // A CLI without an effort option runs at its native default. ACP can
      // negotiate on this turn, even before the capability cache is populated.
      const policyEffort = acp || definition.id === "codex" || definition.id === "claude-code" ? selectEffort() : undefined;
      let effectiveEffort = policyEffort;
      const executionPolicy = renderPrompt("shared.professor-runtime", context.snapshot.promptLocale ?? options.profile.promptLocale ?? getActivePlatformSettings().promptLocale);
      mailbox = await openProfessorDelegationMailbox(context, { factoryRoot: options.factoryRoot, containerImage: image,
        mailboxMcp: !acp && definition.id === "codex" && !image && process.platform === "win32" });
      const request: HarnessSessionRequest = {
        task: `${context.prompt}\n\n${executionPolicy}\n\n[MAO_PROFESSOR_RUN]\n${input}\n[/MAO_PROFESSOR_RUN]`,
        contract: [options.contract ?? "Professor must return a concise structured result. Do not write production configuration or data. Report blockers and unknown effects explicitly.",
          mailbox.contract].filter(Boolean).join("\n"),
        operatorMailbox: mailbox.root,
        professorMailbox: !!mailbox.root,
        professorMailboxMcp: mailbox.mcp,
        professorMailboxOperations: mailbox.operations,
        model: options.profile.model ?? "default",
        requireModelSelection: Boolean(options.profile.model),
        thinkingEffort: policyEffort,
        selectAcpEffort: levels => {
          effectiveEffort = levels.length ? selectEffort(levels)
            : definition.id === "codex" && options.profile.model ? policyEffort : undefined;
          return effectiveEffort;
        },
        onAcpConfiguration: info => { if (info.effort) effectiveEffort = info.effort; },
        subagentsEnabled: context.snapshot.subagentsEnabled === true,
        contextTokens: options.profile.contextTokens,
        maxTurns: options.profile.maxTurns,
        cwd: options.profile.cwd ?? (!image && mailbox.root ? join(mailbox.root, "workspace") : options.factoryRoot ?? harnessControlPlaneRoot),
        env: {
          ...(options.profile.env ?? {}),
          ...(baseUrl ? harnessEndpointEnv(definition, baseUrl) : {}),
          ...mailbox.env,
          MAO_PROFESSOR_SESSION_NAMESPACE: namespace,
          MAO_PROFESSOR_RUN_ID: context.runId,
        },
        containerImage: image,
        network,
        egressBaseUrl: baseUrl,
        onOfficialSession: async (sessionId) => { void sessionId; },
      };
      const session = await turn.start(transport, request);
      const output: string[] = [];
      let outputBytes = 0;
      let finalMessage: string | undefined;
      const artifacts = new Set<string>();
      let terminal = false;
      for await (const event of turn.events(session)) {
        context.signal.throwIfAborted();
        collectArtifacts(event, artifacts);
        if (harnessEventOfficialFailure(event) || harnessEventTransportFailure(event) || event.type === "session.failed") {
          throw new Error(harnessFailureReason(event));
        }
        if (event.type === "text.delta" && event.text) {
          outputBytes += Buffer.byteLength(event.text);
          if (outputBytes > 256 * 1024) throw new Error("professor-harness-output-too-large");
          output.push(event.text);
          // Codex emits one complete agent_message per item, including
          // progress updates. Only the final message is a control response.
          const raw = asRecord(event.raw);
          if (!acp && definition.id === "codex" && raw?.type === "item.completed" &&
              asRecord(raw.item)?.type === "agent_message") finalMessage = event.text;
        }
        if (harnessEventTerminal(event)) terminal = true;
      }
      if (!terminal) throw new Error("professor-harness-did-not-finish");
      const originalBody = finalMessage ?? output.join("");
      return {
        output: parseOutput(originalBody),
        originalBody,
        artifacts: [...artifacts],
        // The immutable run snapshot is created before the selected Harness
        // advertises its model-specific options. Persist the host-selected
        // value in run usage so the actual execution remains auditable even
        // when the static snapshot used its configured fallback effort.
        usage: {
          effectiveEffort: effectiveEffort ?? "harness_default",
          snapshotEffort: context.snapshot.effort,
          effortSelection: context.snapshot.effortSelection ?? "configured",
          subagentsEnabled: context.snapshot.subagentsEnabled === true,
          executionPolicyRevision: context.snapshot.executionPolicyRevision,
        },
      };
    } finally {
      context.signal.removeEventListener("abort", abort);
      await turn.close().catch(() => undefined);
      await mailbox?.close();
    }
  };
}

export function professorHarnessExecutorFromProfile(profile: ProfessorHarnessProfile, options: Omit<ProfessorHarnessExecutorOptions, "profile"> = {}): ProfessorExecutor {
  return professorHarnessExecutor({ ...options, profile });
}

export const createProfessorHarnessExecutor = professorHarnessExecutor;
