import type { Event } from "./models";

/**
 * Summarizes the existing durable Operator telemetry without introducing a
 * second execution counter. A harness-open event is the host-owned boundary
 * where an LLM/Agent turn can start. Script program events are emitted by
 * OperatorProgram and continue without opening another Harness session.
 */
export type OperatorScriptTelemetry = {
  harnessStarts: number;
  scriptStarts: number;
  scriptResumes: number;
  scriptExecutions: number;
  maintenanceWakeRequests: number;
  programCompletions: number;
  programNeedsAgent: number;
};

export function summarizeOperatorScriptTelemetry(events: readonly Pick<Event, "type">[]): OperatorScriptTelemetry {
  const count = (type: string) => events.filter(event => event.type === type).length;
  const scriptStarts = count("operator.program.started");
  const scriptResumes = count("operator.program.resumed");
  return {
    // operator.harness.opened is the existing durable Harness/LLM boundary.
    harnessStarts: count("operator.harness.opened"),
    scriptStarts,
    scriptResumes,
    scriptExecutions: scriptStarts + scriptResumes,
    // A needs_agent program event is the durable maintenance-agent wake
    // request. The subsequent harness launch is measured separately by the
    // existing Harness telemetry and test launch counter.
    maintenanceWakeRequests: count("operator.program.needs_agent"),
    programCompletions: count("operator.program.completed"),
    programNeedsAgent: count("operator.program.needs_agent"),
  };
}
