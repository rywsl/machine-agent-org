import type { DevelopmentDomainType, DevelopmentWorkItem, ProfessorSubscription } from "./development-work-items";

export type DomainRoutingDecision = {
  domainType: DevelopmentDomainType;
  automaticClaim: boolean;
  reason: "business" | "product" | "creative" | "technical_no_auto_claim" | "mixed_business_only" | "needs_clarification";
  businessOnly: boolean;
};

export function resolveDevelopmentDomainType(item: DevelopmentWorkItem): DevelopmentDomainType {
  return item.domainType ?? "unknown";
}

export function domainRoutingDecision(item: DevelopmentWorkItem): DomainRoutingDecision {
  const domainType = resolveDevelopmentDomainType(item);
  if (domainType === "technical") return { domainType, automaticClaim: false, reason: "technical_no_auto_claim", businessOnly: false };
  if (domainType === "mixed") return { domainType, automaticClaim: true, reason: "mixed_business_only", businessOnly: true };
  if (domainType === "unknown") return { domainType, automaticClaim: false, reason: "needs_clarification", businessOnly: false };
  return { domainType, automaticClaim: true, reason: domainType, businessOnly: false };
}

export function subscriptionCanAutoClaimDomain(item: DevelopmentWorkItem, subscription: ProfessorSubscription): DomainRoutingDecision {
  const decision = domainRoutingDecision(item);
  if (!decision.automaticClaim) return decision;
  if (subscription.domainTypes?.length && !subscription.domainTypes.includes(decision.domainType)
    && !(decision.domainType === "mixed" && subscription.domainTypes.includes("business"))) {
    return { ...decision, automaticClaim: false, reason: "needs_clarification" };
  }
  const creativeVisionBound = subscription.creativeVision === true
    || String(subscription.groupId ?? "").toLowerCase().includes("creative")
    || String(subscription.professorId ?? "").toLowerCase().includes("creative");
  if (decision.domainType === "creative" && !creativeVisionBound) {
    return { ...decision, automaticClaim: false, reason: "needs_clarification" };
  }
  return decision;
}

export function domainRoutingSkipReason(item: DevelopmentWorkItem, subscription: ProfessorSubscription): string | undefined {
  const decision = subscriptionCanAutoClaimDomain(item, subscription);
  return decision.automaticClaim ? undefined
    : decision.reason === "technical_no_auto_claim" ? "TECHNICAL_DOMAIN_NO_AUTO_CLAIM"
    : decision.reason === "needs_clarification" ? "DOMAIN_NEEDS_CLARIFICATION"
    : undefined;
}
