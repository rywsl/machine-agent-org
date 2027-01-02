import { expect, test } from "bun:test";
import { createDevelopmentWorkItem, type ProfessorSubscription } from "../src/development-work-items";
import { domainRoutingDecision, domainRoutingSkipReason, subscriptionCanAutoClaimDomain } from "../src/development-domain-routing";
import { decideForemanExecution } from "../src/foreman-delegation-policy";

const makeItem = (domainType: "business" | "product" | "creative" | "technical" | "mixed" | "unknown") =>
  createDevelopmentWorkItem({ id: "item-" + domainType, projectId: "p", type: "task", title: domainType, createdBy: "human", at: "2027-01-02T00:00:00.000Z", domainType });
const sub = (extra: Partial<ProfessorSubscription> = {}): ProfessorSubscription =>
  ({ id: "sub", professorId: "professor.perf", enabled: true, priority: 1, revision: 1, ...extra });

test("domain routing allows business, product and creative only through matching creative vision subscription", () => {
  for (const domainType of ["business", "product"] as const) expect(domainRoutingDecision(makeItem(domainType)).automaticClaim).toBe(true);
  expect(domainRoutingSkipReason(makeItem("creative"), sub())).toBe("DOMAIN_NEEDS_CLARIFICATION");
  expect(domainRoutingSkipReason(makeItem("creative"), sub({ creativeVision: true, domainTypes: ["creative"] }))).toBeUndefined();
});

test("technical work never auto claims and mixed work is business-only", () => {
  expect(domainRoutingSkipReason(makeItem("technical"), sub({ domainTypes: ["technical"] }))).toBe("TECHNICAL_DOMAIN_NO_AUTO_CLAIM");
  expect(subscriptionCanAutoClaimDomain(makeItem("mixed"), sub({ domainTypes: ["business"] }))).toMatchObject({ automaticClaim: true, businessOnly: true });
  expect(domainRoutingSkipReason(makeItem("unknown"), sub())).toBe("DOMAIN_NEEDS_CLARIFICATION");
});

test("ordinary Principal to Foreman context has no subscription claim route", () => {
  const item = makeItem("business");
  expect(domainRoutingDecision(item)).toMatchObject({ automaticClaim: true, domainType: "business" });
  expect(item).not.toHaveProperty("foremanPrincipalId");
});

test("Foreman policy keeps technical work direct without automatic claim and marks unknown clarification", () => {
  const base = { taskId: "t", requestId: "r", estimatedCodeChanges: 1 };
  expect(decideForemanExecution({ ...base, domainType: "technical" })).toMatchObject({ automaticClaim: false, reason: "technical-domain-no-auto-claim" });
  expect(decideForemanExecution({ ...base, domainType: "unknown" })).toMatchObject({ automaticClaim: false, needsClarification: true });
  expect(decideForemanExecution({ ...base, domainType: "mixed" })).toMatchObject({ automaticClaim: true, reason: "mixed-domain-business-portion-only" });
});
