/** Shared HTTP and compact Harness catalog. Measurements, approvals and
 * hardware identity never come from a request body. */
type Operation = { required: string[]; optional: string[]; write: boolean };
function fields(required: string, optional = "", write = true): Operation {
  return { required: ["projectId", ...(write ? ["requestId"] : []), ...required.split(" ").filter(Boolean)],
    optional: optional.split(" ").filter(Boolean), write };
}
export const perfOperations: Record<string, Operation> = {
  "perf.overview": fields("", "kind studyId capabilityId cursor limit", false),
  "perf.profile": fields("runId", "cursor limit", false),
  "perf.compatibility": fields("capabilityId", "implementationId environment", false),
  "perf.study": fields("title", "description workItemId repositoryId capabilityId"),
  "perf.benchmark": fields("implementationId", "studyId workload inputSize environment samples iterations warmup concurrency timeoutMs"),
  "perf.baseline": fields("runId expectedRevision"),
  "perf.compare": fields("baselineId runId", "verificationId"),
  "perf.verify": fields("referenceId implementationId", "studyId inputSize environment workload samples iterations warmup concurrency timeoutMs"),
  "perf.budget": fields("capabilityId expectedRevision limits", "enabled mandatory patrolIntervalMs autoClaim"),
  "perf.review": fields("runId subjectId subjectType subjectRevision", "comparisonId verificationId workItemId repositoryId"),
  "perf.propose": fields("comparisonId verificationId", "studyId workItemId rationale reviewId"),
  "perf.policy": fields("capabilityId expectedRevision", "autoSwitch preferredImplementationId minimumGainPct stableWindowMs"),
  "perf.select": fields("capabilityId inputSize", "environment"),
  "perf.execute": fields("capabilityId input", "environment"),
  "perf.cancel": fields("operationId generation"),
  "perf.reconcile": fields("operationId generation", "input"),
  "perf.activate": fields("variantId proposalId publicationId expectedRevision generation"),
  "perf.revoke": fields("variantId reason expectedRevision generation"),
  "perf.rollback": fields("variantId reason expectedRevision generation"),
  "perf.patrol": fields("capabilityId", "runId"),
};
