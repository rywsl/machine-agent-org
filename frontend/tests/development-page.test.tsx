import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { CreativeIdeaPanel, DevelopmentPage, SkillEvolutionPanel, type DevelopmentPageData } from "../src/components/DevelopmentPage";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createRequire } from "node:module";
import { createHumanLock, decideHumanLock, unlockHumanLock, updateHumanLock } from "../src/api";
import { decisionContext, developmentLockProjection, humanLockRule } from "../src/development-human-lock";

test("development page renders the complete empty-state shell", () => {
  const html = renderToStaticMarkup(<DevelopmentPage data={{ projectName: "Example" }} />);
  expect(html).toContain("Example");
  expect(html).toContain("项目开发视图已准备就绪");
  expect(html).toContain("项目开发导航");
  expect(html).toContain("工作项");
  expect(html).toContain("代码仓库");
  expect(html).toContain("MAO Action");
});

test("development page projects work items, repositories, environments and audit records", () => {
  const data: DevelopmentPageData = {
    projectName: "Video Studio",
    stage: "ready",
    workItems: [{ id: "epic-1", type: "epic", title: "Export pipeline", status: "todo", labels: ["architecture"] }],
    repositories: [{ id: "repo-1", name: "video-studio", provider: "github", purpose: "main", branch: "main", verification: "verified", private: true }],
    environments: [{ kind: "development", enabled: true, tag: "mao/dev", status: "ready", revision: "abc123" }],
    professors: [{ id: "prof-1", name: "Ada", kind: "developer", status: "active", currentWork: "Export pipeline" }],
    actions: [{ id: "action-1", name: "build", environment: "development", status: "succeeded" }],
    meetings: [{ id: "meeting-1", topic: "Export design", status: "approved", proposer: "Ada", participants: 3 }],
    audit: [{ id: "event-1", label: "Action succeeded", detail: "development build", tone: "success" }],
  };
  const html = renderToStaticMarkup(<DevelopmentPage data={data} readOnly />);
  for (const text of ["Video Studio", "Export pipeline", "video-studio", "mao/dev", "Ada", "Export design", "Action succeeded"]) expect(html).toContain(text);
  expect(html).toContain('data-read-only="true"');
  expect(html).toContain("id epic-1");
  expect(html).toContain("id repo-1");
  expect(html).toContain("id prof-1");
});

test("application exposes the development navigation and project projection endpoint", () => {
  const app = readFileSync(resolve(import.meta.dir, "../src/App.tsx"), "utf8");
  const api = readFileSync(resolve(import.meta.dir, "../src/api.ts"), "utf8");
  expect(app).toContain('id: "development"');
  expect(app).toContain('<DevelopmentPage');
  expect(api).toContain("/api/v1/development/projects/");
});

test("development page exposes professor governance, proof and blocker surfaces", () => {
  const html = renderToStaticMarkup(<DevelopmentPage data={{
    projectName: "Example",
    stage: "offline",
    groups: [{ id: "g1", name: "Architecture", memberCount: 2 }],
    prompts: [{ id: "p1", scope: "group", revision: 3, digest: "sha256:p" }],
    promotionProofs: [{ id: "proof-1", skill: "deploy", decision: "approved", receiptId: "receipt-1" }],
    blockers: [{ id: "b1", kind: "resource_required", status: "pending", summary: "扫码支付" }],
    rebindTasks: [{ id: "r1", kind: "git", status: "pending", summary: "重新绑定 Git" }],
  }} readOnly />);
  for (const text of ["Professor 组", "提示词", "晋升证明", "阻塞与待处理", "扫码支付", "重新绑定 Git", "离线或不可用", "生产配置和生产数据仅可查看"]) expect(html).toContain(text);
});

test("development page gives operational meaning to exceptional statuses", () => {
  const html = renderToStaticMarkup(<DevelopmentPage data={{
    projectName: "Example",
    stage: "needs_reconcile",
    blockers: [
      { id: "b1", kind: "resource_required", status: "resource_required", summary: "需要用户补充支付资源" },
      { id: "b2", kind: "unknown", status: "unknown", summary: "等待效果对账" },
    ],
  }} />);
  expect(html).toContain("等待对账");
  expect(html).toContain("需要人工资源");
  expect(html).toContain("未确认");
  expect(html).toContain('aria-label="等待对账"');
  expect(html).toContain('title="需要人工资源"');
});

test("development page localizes Human Lock lifecycle statuses", () => {
  const html = renderToStaticMarkup(<DevelopmentPage data={{
    projectName: "Human states",
    workItems: [
      { id: "locked", type: "task", title: "Locked", status: "human_locked" },
      { id: "pending", type: "task", title: "Pending", status: "human_approval_pending" },
      { id: "approved", type: "task", title: "Approved", status: "human_approved" },
      { id: "rejected", type: "task", title: "Rejected", status: "human_rejected" },
    ],
  }} />);
  for (const text of ["已加人工锁", "等待人类批准", "人类已批准", "人类已拒绝"]) expect(html).toContain(text);
});

test("development page includes a mobile detail return affordance", () => {
  const source = readFileSync(resolve(import.meta.dir, "../src/components/DevelopmentPage.tsx"), "utf8");
  const css = readFileSync(resolve(import.meta.dir, "../src/components/development-page.css"), "utf8");
  expect(source).toContain("返回概览");
  expect(source).toContain("data-mobile-detail");
  expect(css).toContain("development-mobile-detail-header");
  expect(css).toContain(".development-page[data-mobile-detail=\"true\"] .development-tabs");
});

test("development page explains stale and external-pending states", () => {
  const html = renderToStaticMarkup(<DevelopmentPage data={{
    projectName: "Example",
    stage: "stale",
    repositories: [{ id: "repo-1", name: "video", provider: "github", purpose: "main", verification: "external-pending" }],
  }} />);
  expect(html).toContain("数据可能过期");
  expect(html).toContain("等待外部提供方");
});

test("development page exposes Professor configuration controls and platform metadata", () => {
  const html = renderToStaticMarkup(<DevelopmentPage data={{
    projectName: "Example",
    professors: [{ id: "prof-architect", name: "Chief Architect", kind: "architect", scope: "platform", status: "active", defaultInstance: true, effort: "high", subagentEnabled: true, skillCount: 6, toolCount: 8, promptDigest: "sha256:prompt", skillPackRevision: "pack:v1" }],
  }} />);
  for (const text of ["Chief Architect", "platform", "配置"]) expect(html).toContain(text);
  const source = readFileSync(resolve(import.meta.dir, "../src/components/DevelopmentPage.tsx"), "utf8");
  for (const text of ["平台内置", "Skill", "Tools", "权限模板", "思考 effort", "允许 subagent", "Prompt digest", "Skill pack", "订阅到项目"]) expect(source).toContain(text);
});

test("Professor configuration UI exposes prompt, skill and tool binding actions", () => {
  const source = readFileSync(resolve(import.meta.dir, "../src/components/DevelopmentPage.tsx"), "utf8");
  const api = readFileSync(resolve(import.meta.dir, "../src/api.ts"), "utf8");
  for (const text of ["保存 prompt revision", "Tool bindings", "Skill bindings", "隐藏", "恢复显示", "onProfessorToolUpdate", "onProfessorSkillUpdate"]) expect(source).toContain(text);
  for (const text of ["updateProfessorPrompt", "updateProfessorSkillBinding", "updateProfessorToolBinding", "/tools/"]) expect(api).toContain(text);
});

test("Professor self-evolution view keeps skill bodies collapsed and exposes evolution evidence on expansion", () => {
  const data = {
    projectName: "Self-evolving project",
    professors: [{ id: "professor.perf", name: "Performance Optimization Professor", kind: "perf", status: "active" }],
    skills: [{
      id: "skill.perf", name: "Histogram optimization", scope: "personal", status: "active", professorId: "professor.perf", version: "2.1.0", digest: "sha256:skill",
      versions: [{ id: "version:2.1", version: "2.1.0", status: "active", contentDigest: "sha256:version", content: "private skill body" }],
      usage: [{ id: "use:1", kind: "run", status: "completed", createdAt: "2027-01-01T00:00:00Z" }],
      knowledge: [{ id: "knowledge:1", kind: "knowledge", status: "active", summary: "Histogram workload findings" }],
      reflections: [{ id: "reflect:1", kind: "reflect", status: "completed", summary: "Reflect summary" }, { id: "ruminate:1", kind: "ruminate", status: "completed", summary: "Ruminate summary" }, { id: "meditate:1", kind: "meditate", status: "completed", summary: "Meditate summary" }],
      evaluations: [{ id: "eval:1", status: "passed", score: 0.94 }],
      schedules: [{ id: "schedule:1", status: "scheduled", cadence: "weekly", nextRunAt: "2027-01-08T00:00:00Z" }],
      trash: [{ id: "trash:1", status: "draft", reason: "superseded" }],
      reviews: [{ id: "review:1", status: "completed", decision: "approved", reviewerId: "professor.qa_verification", receiptId: "receipt:1" }],
    }],
  } as DevelopmentPageData;
  const html = renderToStaticMarkup(<SkillEvolutionPanel skill={data.skills![0]} />);
  expect(html).toContain("development-skill-evolution-card");
  expect(html).toContain("展开详情");
  expect(html).toContain("version 2.1.0");
  expect(html).not.toContain("private skill body");
  const source = readFileSync(resolve(import.meta.dir, "../src/components/DevelopmentPage.tsx"), "utf8");
  for (const text of ["绑定 Professor", "使用记录", "知识", "Reflect", "Ruminate", "Meditate", "评测", "调度", "回收站", "对抗评审", "收起详情"]) expect(source).toContain(text);
});

test("Creative Vision Professor keeps idea bodies collapsed and exposes advisory evidence on expansion", () => {
  const idea = {
    id: "idea:video-line", title: "One-click video line", status: "advisory", revision: 3, digest: "sha256:idea", receiptId: "receipt:idea",
    authorPrincipalId: "professor.creative_vision", authorKind: "professor", originalIdea: "Build a one-click video processing line", assumptions: ["Users provide source video"],
    uncertainties: ["Codec compatibility"], validation: { status: "needs_validation", evidence: "benchmark pending" }, advisoryStatus: "advisory", advisory: "Needs a codec benchmark before materialization",
    materializeGate: { status: "materialize_blocked", reason: "validation pending" }, materializeAllowed: false,
  } as NonNullable<DevelopmentPageData["creativeIdeas"]>[number];
  const html = renderToStaticMarkup(<DevelopmentPage data={{ projectName: "Creative project", creativeIdeas: [idea] }} />);
  for (const text of ["创意愿景教授", "One-click video line", "仅供参考", "实体化受阻", "sha256:idea", "receipt:idea"]) expect(html).toContain(text);
  expect(html).not.toContain("Build a one-click video processing line");
  const expanded = renderToStaticMarkup(<CreativeIdeaPanel idea={idea} />);
  expect(expanded).not.toContain("Build a one-click video processing line");
  const source = readFileSync(resolve(import.meta.dir, "../src/components/DevelopmentPage.tsx"), "utf8");
  for (const text of ["原始创意", "假设", "不确定性", "验证", "Advisory 状态", "Materialize gate", "Advisory 只提供建议，不代表最终批准"]) expect(source).toContain(text);
});

test("Professor prompt configuration exposes inherited scope metadata and host-owned save contract", () => {
  const source = readFileSync(resolve(import.meta.dir, "../src/components/DevelopmentPage.tsx"), "utf8");
  for (const text of ["Prompt 继承与覆盖", "总提示词", "项目覆盖", "任务覆盖", "updatedBy", "auditReceiptId", "expectedRevision", "scopeId", "promptLayerLabel"])
    expect(source).toContain(text === "promptLayerLabel" ? "promptScopeLabel" : text);
  const app = readFileSync(resolve(import.meta.dir, "../src/App.tsx"), "utf8");
  expect(app).toContain('String(body.layer ?? "default")');
});


test("development page exposes QA verification evidence, forks, questions and receipts", () => {
  const html = renderToStaticMarkup(<DevelopmentPage data={{
    projectName: "QA project",
    qaVerification: {
      status: "needs_clarification", professorName: "QA/Verification Professor", prId: "PR-7", taskId: "task-7",
      publisherForkId: "fork-publisher", publisherForkDigest: "sha256:publisher", reviewerForkId: "fork-reviewer", reviewerForkDigest: "sha256:reviewer",
      qaSnapshotDigest: "sha256:qa", headCommit: "abc123", diffDigest: "sha256:diff", testReceiptId: "test-receipt", reviewReceiptId: "review-receipt", verificationReceiptId: "verification-receipt", criteriaCoverage: 75,
      questions: [{ id: "question-1", status: "open", question: "请确认兼容性范围", targetKind: "task_publisher", blocking: true, targetForkDigest: "sha256:publisher" }],
      blockers: [{ id: "blocker-1", kind: "needs_clarification", status: "blocked", summary: "等待任务发布者回答" }],
    },
  }} readOnly />);
  for (const text of ["QA/Verification Professor", "需要澄清", "fork-publisher", "fork-reviewer", "sha256:qa", "abc123", "test-receipt", "review-receipt", "verification-receipt", "75%", "请确认兼容性范围", "等待任务发布者回答"]) expect(html).toContain(text);
});

test("development page exposes Research, Factory Systems and automatic release evidence", () => {
  const html = renderToStaticMarkup(<DevelopmentPage data={{
    projectName: "Video factory",
    researchTasks: [{ id: "research-1", name: "Compare codecs", status: "researching", kind: "task" }],
    researchReports: [{ id: "report-1", name: "Codec report", status: "completed", kind: "report" }],
    researchDelegations: [{ id: "delegation-1", name: "Research receipt", status: "completed", kind: "delegation" }],
    factorySandboxes: [{ id: "sandbox-1", name: "Development sandbox", status: "ready", environment: "development" }],
    factoryUnits: [{ id: "unit-1", name: "Decode unit", status: "ready", kind: "production_unit" }],
    factoryLines: [{ id: "line-1", name: "Video line", status: "ready", kind: "production_line" }],
    factoryExperiments: [{ id: "experiment-1", name: "Stress replay", status: "succeeded", kind: "experiment" }],
    factoryCandidates: [{ id: "factory-candidate-1", name: "Factory candidate", status: "immutable", kind: "candidate" }],
    releaseCandidates: [{ id: "candidate-1", name: "Release candidate", status: "approved", kind: "candidate" }],
    releaseApprovals: [{ id: "approval-1", name: "Foreman approval", status: "approved", kind: "approval" }],
    releasePublications: [{ id: "publication-1", name: "Automatic publication", status: "published", kind: "publication" }],
    releaseEmergencyActions: [{ id: "emergency-1", name: "Emergency stop", status: "applied", kind: "emergency" }],
  }} />);
  for (const text of ["Research Professor", "Factory Systems", "自动发布", "Compare codecs", "Development sandbox", "Decode unit", "Video line", "Stress replay", "Release candidate", "Foreman approval", "Automatic publication", "Emergency stop"]) expect(html).toContain(text);
});

test("development page exposes unified comments, review history, rework and human takeover", () => {
  const html = renderToStaticMarkup(<DevelopmentPage data={{
    projectName: "Review project",
    workItems: [{ id: "task-1", type: "task", title: "Implement review flow", status: "changes_requested", revision: 2 }],
    comments: [{ id: "comment-1", subjectType: "work_item", subjectId: "task-1", authorPrincipalId: "professor.backend", authorKind: "professor", body: "请补充回滚证据", status: "active", reviewCycleId: "cycle-1", subjectRevision: 2, revision: 1 }],
    reviewCycles: [{ id: "cycle-1", subjectType: "work_item", subjectId: "task-1", subjectRevision: 2, status: "human_review_required", attempt: 3 }],
    reviews: [{ id: "review-1", reviewCycleId: "cycle-1", subjectType: "work_item", subjectId: "task-1", subjectRevision: 2, reviewerPrincipalId: "professor.qa_verification", reviewerForkDigest: "sha256:fork", criteriaDigest: "sha256:criteria", decision: "changes_requested", attempt: 3, recommendationCommentIds: ["comment-1"], reviewReceiptId: "receipt-review" }],
    reworkTasks: [{ id: "rework-1", reviewId: "review-1", reviewCycleId: "cycle-1", subjectType: "work_item", subjectId: "task-1", subjectRevision: 2, publisherPrincipalId: "professor.backend", publisherForkDigest: "sha256:publisher", runSnapshotDigest: "sha256:run", status: "rework_assigned" }],
    humanReviewBlockers: [{ id: "human-1", reviewCycleId: "cycle-1", subjectType: "work_item", subjectId: "task-1", status: "human_review_required", summary: "三次有效评审失败后交给 Foreman", attempt: 3, owner: "foreman-1", receiptId: "receipt-human" }],
  }} />);
  for (const text of ["评论与评审", "请补充回滚证据", "评审历史", "需要修改", "返工任务", "rework-1", "人工接管", "三次有效评审失败后交给 Foreman", "需要人工接管", "sha256:fork", "receipt-review"]) expect(html).toContain(text);
});

test("development page exposes Human Lock source and human-only approval boundary", () => {
  const html = renderToStaticMarkup(<DevelopmentPage data={{
    projectName: "Locked project",
    humanLocks: [{ id: "lock-1", lockId: "lock-1", selectorType: "project_item_type", subjectType: "user_story", subjectId: "story-1", enabled: true, reason: "需要人工最终批准", createdByPrincipalId: "human:owner", createdByPrincipalKind: "human", revision: 2, digest: "sha256:lock", auditReceiptId: "receipt-lock" }],
  }} readOnly />);
  for (const text of ["Human Lock 人工审批锁", "需要人工最终批准", "human:owner", "sha256:lock", "receipt-lock", "只能提供 advisory review，不能替代人类最终批准"]) expect(html).toContain(text);
});

test("Human Lock final controls render only for a human Principal", () => {
  const lock = { id: "lock-1", lockId: "lock-1", subjectType: "task", subjectId: "task-1", enabled: true, reason: "manual gate" };
  const human = renderToStaticMarkup(<DevelopmentPage data={{ projectName: "Human", principalKind: "human", humanLocks: [lock] }} onHumanLockDecision={() => undefined} onHumanLockUnlock={() => undefined} />);
  expect(human).toContain("人类批准");
  expect(human).toContain("人类拒绝");
  expect(human).toContain("解除 Human Lock");
  const agent = renderToStaticMarkup(<DevelopmentPage data={{ projectName: "Agent", principalKind: "agent", humanLocks: [lock] }} onHumanLockDecision={() => undefined} onHumanLockUnlock={() => undefined} />);
  expect(agent).not.toContain("人类批准");
  expect(agent).not.toContain("人类拒绝");
});

test("Human Lock human workflow exposes rework, QA and expert actions with the matching rule", () => {
  const lock = { id: "lock-2", lockId: "lock-2", selectorType: "project_item_type", selector: { projectId: "project-1", itemType: "user_story" }, subjectType: "user_story", subjectId: "story-2", enabled: true, reason: "需要人工最终批准" };
  const html = renderToStaticMarkup(<DevelopmentPage data={{ projectName: "Human workflow", principalKind: "human", principalRole: "user", humanLocks: [lock], reviewCycles: [{ id: "cycle-2", subjectType: "user_story", subjectId: "story-2", status: "human_approval_pending", attempt: 2 }] }} onHumanLockDecision={() => undefined} onHumanLockAction={() => undefined} onHumanLockUnlock={() => undefined} />);
  for (const text of ["匹配规则", "project_item_type", "itemType", "当前 review cycle", "cycle-2", "要求原始 Agent 返工", "要求 QA 评审", "要求专家组评审", "要求专家组直接修改"]) expect(html).toContain(text);
});

test("Human Lock workflow actions remain hidden for agent or professor roles", () => {
  const lock = { id: "lock-3", lockId: "lock-3", selectorType: "subject", subjectType: "task", subjectId: "task-3", enabled: true, reason: "manual gate" };
  const professor = renderToStaticMarkup(<DevelopmentPage data={{ projectName: "Agent workflow", principalKind: "human", principalRole: "professor", humanLocks: [lock] }} onHumanLockAction={() => undefined} />);
  const agent = renderToStaticMarkup(<DevelopmentPage data={{ projectName: "Agent workflow", principalKind: "agent", humanLocks: [lock] }} onHumanLockAction={() => undefined} />);
  for (const html of [professor, agent]) {
    expect(html).not.toContain("要求原始 Agent 返工");
    expect(html).not.toContain("要求 QA 评审");
    expect(html).not.toContain("要求专家组直接修改");
  }
});

const projectedLock = { lockId: "rule:epic", selectorType: "subject", subjectType: "epic", subjectId: "epic:1", projectId: "p1", revision: 4, enabled: true };
const inheritedTarget = { projectId: "p1", subjectId: "task:1", subjectType: "task", subjectRevision: 8, reviewCycleId: "cycle:8", inherited: true,
  approved: false, snapshotDigest: "sha256:current", matchedLockIds: ["rule:epic", "rule:project"], lockId: "rule:epic" };

test("project projection preserves host-resolved inheritance, requests, receipts and advisory decisions", () => {
  const projected = developmentLockProjection({
    principal: { id: "owner", kind: "human", role: "user", canManagePlatformLocks: true }, humanLocks: [{ payload: projectedLock }],
    humanLockTargets: [inheritedTarget, { ...inheritedTarget, projectId: "p2" }, { ...inheritedTarget, snapshotDigest: "" }, { ...inheritedTarget, matchedLockIds: [] }],
    humanLockReceipts: [{ receiptId: "release:1", lockId: "rule:epic", decision: "unlocked", reason: "expiry check", principalId: "human:owner", principalKind: "human", subjectId: "epic:1", subjectRevision: 1 }],
    humanLockActionRequests: [{ payload: { actionRequestId: "request:1", lockId: "rule:epic", action: "expert_review_requested", targetId: "expert:1", status: "pending" } },
      { actionRequestId: "other-project", lockId: "rule:epic", projectId: "p2" }],
  }, "p1");
  expect(projected.humanLockTargets).toEqual([inheritedTarget]);
  const data: DevelopmentPageData = {
    projectName: "Example", projectId: "p1", ...projected,
    workItems: [{ id: "task:1", type: "task", title: "Locked task", revision: 8, status: "submitted" }],
    reviewCycles: [{ id: "cycle:8", subjectType: "task", subjectId: "task:1", subjectRevision: 8, status: "submitted", attempt: 1 }],
    reviews: [{ id: "review:1", reviewCycleId: "cycle:8", subjectId: "task:1", subjectType: "task", advisory: true, advisoryDecision: "accepted", decision: "human_approval_pending" }],
  };
  const render = (overrides: Partial<DevelopmentPageData>) => renderToStaticMarkup(<DevelopmentPage data={{ ...data, ...overrides }}
    onHumanLockCreate={() => {}} onHumanLockDecision={() => {}} onReviewSubmit={() => {}}/>);
  const html = render({});
  for (const text of ["人类批准", "允许下游独立审批", "创建 Human Lock", "全平台工作项类型", "继承锁", "rule:project", "cycle:8", "评审意见（仅供参考）", "request:1", "expert:1", "release:1", "已解除人工锁", "expiry check", "human:owner"]) expect(html).toContain(text);
  expect(html).not.toContain("other-project");
  expect(html).not.toContain(">接受</button>");
  const agent = render({ principalRole: "foreman", principalKind: "agent" });
  expect(agent).toContain("建议通过");
  expect(agent).not.toContain(">人类批准</button>");
  expect(agent).not.toContain(">创建 Human Lock</button>");
  expect(render({ humanLockTargets: [] })).not.toContain(">人类批准</button>");
  expect(render({ humanLockTargets: [{ ...inheritedTarget, inherited: false }] })).not.toContain("允许下游独立审批");
  expect(agent).not.toContain("允许下游独立审批");
  const multiple = render({ humanLockTargets: [inheritedTarget, { ...inheritedTarget, subjectId: "task:2" }] });
  expect(multiple).toContain("选择锁定对象");
  expect(multiple).not.toContain(">人类批准</button>");
});

test("human lock commands carry host subject revision and snapshot, rule revision and unique request IDs", async () => {
  const data: DevelopmentPageData = { projectId: "p1", projectName: "Project", workItems: [{ id: "task:1", title: "Task", type: "task", status: "todo" }] };
  const lock = { ...projectedLock, id: projectedLock.lockId };
  expect(() => humanLockRule(data, "platform", "user_story", "all")).toThrow();
  expect(humanLockRule({ ...data, canManagePlatformLocks: true }, "platform", "user_story", "all")).toEqual({
    selectorType: "platform", selector: { platform: "mao", itemType: "user_story" }, reason: "all",
  });
  expect(humanLockRule(data, "subject", "task:1", "freeze")).toMatchObject({ subjectType: "task", subjectId: "task:1" });
  expect(() => decisionContext(lock, { ...inheritedTarget, projectId: "p2" })).toThrow();
  expect(() => decisionContext({ ...lock, revision: 0 }, inheritedTarget)).toThrow();
  const calls: { url: string; method: string; body: Record<string, unknown> }[] = [];
  const original = globalThis.fetch;
  try {
    globalThis.fetch = (async (url: string, options: RequestInit) => {
      calls.push({ url, method: String(options.method), body: JSON.parse(String(options.body)) });
      return Response.json({});
    }) as typeof fetch;
    await createHumanLock(humanLockRule(data, "project_item_type", "task", "manual gate"));
    await decideHumanLock(lock.id, { ...decisionContext(lock, inheritedTarget), decision: "human_approved", reason: "verified" });
    await updateHumanLock(lock.id, { expectedRevision: 4, reason: "new reason" });
    await unlockHumanLock(lock.id, { expectedRevision: 5, reason: "retired", requestId: "retry:1" });
  } finally {
    globalThis.fetch = original;
  }
  expect(calls[0]).toMatchObject({ url: "/api/v1/human-locks", method: "POST", body: { selector: { projectId: "p1", itemType: "task" } } });
  expect(calls[1]).toMatchObject({ url: "/api/v1/human-locks/rule%3Aepic/decide", body: { projectId: "p1", subjectId: "task:1", subjectType: "task", subjectRevision: 8, reviewCycleId: "cycle:8", expectedRevision: 4, snapshotDigest: "sha256:current" } });
  expect(calls[2]).toMatchObject({ method: "PATCH", body: { expectedRevision: 4 } });
  expect(calls[3]).toMatchObject({ url: "/api/v1/human-locks/rule%3Aepic/unlock", body: { expectedRevision: 5, requestId: "retry:1" } });
  expect(new Set(calls.map(call => call.body.requestId).filter(Boolean)).size).toBe(4);
});

const chrome = process.env.MAO_ACCEPTANCE_CHROME ?? process.env.MAO_TEST_CHROME;
if (chrome) test("desktop and mobile choose an explicit lock target, persist human approval and unlock through project HTTP", { timeout: 90_000 }, async () => {
  const { SqliteStore } = await import("../../backend/src/db");
  const { professorDevelopmentRepository } = await import("../../backend/src/professor-development-store");
  const { createDevelopmentWorkItem } = await import("../../backend/src/development-work-items");
  const { handleHumanLockHttp } = await import("../../backend/src/human-lock-http");
  const { handleProfessorDevelopmentHttp } = await import("../../backend/src/professor-development-http");
  const puppeteer = createRequire(new URL("../../backend/package.json", import.meta.url))("rebrowser-puppeteer-core").default;
  const bundle = await Bun.build({
    entrypoints: [resolve(import.meta.dir, "fixtures/development-human-lock.tsx")],
    target: "browser", define: { "import.meta.env": "{}", "process.env.NODE_ENV": '"production"' },
  });
  const js = bundle.outputs.find(output => output.path.endsWith(".js"))!;
  const css = bundle.outputs.find(output => output.path.endsWith(".css"))!;
  const browser = await puppeteer.launch({ executablePath: chrome, headless: true });
  try {
    for (const width of [1366, 390]) {
      const store = new SqliteStore(":memory:", ":memory:");
      const repo = professorDevelopmentRepository(store.db);
      const projectId = "project:lock-browser";
      const principal = { role: "user", principalKind: "human", principalId: "user:browser" } as const;
      for (const id of ["task-1", "task-2"]) {
        const item = createDevelopmentWorkItem({ id, projectId, type: "task", title: id, createdBy: principal.principalId, at: new Date().toISOString() });
        await repo.saveWorkItem({ id, payload: { ...item }, status: item.status, revision: item.revision, createdAt: item.createdAt, updatedAt: item.updatedAt });
      }
      const writes: Record<string, unknown>[] = [];
      const server = Bun.serve({
        hostname: "127.0.0.1", port: 0,
        async fetch(request) {
          const path = new URL(request.url).pathname;
          if (path === "/") return new Response('<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/page.css"><div id="root"></div><script type="module" src="/page.js"></script>', { headers: { "Content-Type": "text/html" } });
          if (path === "/page.js") return new Response(js);
          if (path === "/page.css") return new Response(css);
          if (!path.startsWith("/api/v1/")) return new Response(null, { status: 404 });
          const respond = (body: unknown, status = 200) => Response.json(body, { status });
          if (request.method !== "GET") writes.push(await request.clone().json());
          const result = path.startsWith("/api/v1/human-locks")
            ? await handleHumanLockHttp(request, path, principal, repo, respond, "/api/v1")
            : await handleProfessorDevelopmentHttp(request, path, principal, repo, respond, "/api/v1");
          return result ?? new Response(null, { status: 404 });
        },
      });
      const page = await browser.newPage();
      try {
        page.setDefaultTimeout(7000);
        await page.setViewport({ width, height: 840 });
        page.on("dialog", (dialog: { accept: (reason: string) => Promise<void> }) => dialog.accept("verified by owner"));
        await page.goto(server.url.href);
        const scope = '[aria-label="锁定范围"]';
        await page.waitForSelector(scope);
        await page.select(scope, "project_item_type");
        await page.select('[aria-label="选择锁定范围值"]', "task");
        await page.type('[aria-label="锁定原因"]', "manual gate");
        await page.click(".development-comment-form button[type=submit]:enabled");
        const selector = '[aria-label="选择锁定对象"]';
        await page.waitForSelector(selector);
        expect(await page.evaluate(() => document.body.innerText.includes("人类批准"))).toBe(false);
        const key = await page.$eval(selector, (select: HTMLSelectElement) => Array.from(select.options).find(option => option.textContent?.includes("task-2"))!.value);
        await page.select(selector, key);
        await page.evaluate(() => Array.from(document.querySelectorAll("button")).find(button => button.textContent === "人类批准")!.click());
        await page.waitForFunction(() => document.body.innerText.includes("人类已批准"));
        expect(writes[1]).toMatchObject({ subjectId: "task-2", subjectType: "task", expectedRevision: 1, subjectRevision: 1, decision: "human_approved" });
        expect(writes[1].snapshotDigest).toBeTruthy();
        expect(writes[1].requestId).toBeTruthy();
        await page.reload();
        await page.waitForFunction(() => document.body.innerText.includes("人类已批准"));
        await page.evaluate(() => Array.from(document.querySelectorAll("button")).find(button => button.textContent === "解除 Human Lock")!.click());
        await page.waitForFunction(() => document.body.innerText.includes("已解除人工锁"));
        const receipts = (await repo.list("human_lock_receipts")).map(row => row.payload);
        expect(receipts.some(row => row.subjectId === "task-2" && row.decision === "human_approved" && row.principalId === principal.principalId)).toBe(true);
        expect(receipts.some(row => row.subjectId === "task-1" && row.decision === "human_approved")).toBe(false);
        expect(receipts.some(row => row.decision === "unlocked")).toBe(true);
        expect(await page.evaluate(() => {
          const section = document.querySelector(".development-review-surface")!;
          return section.scrollWidth - section.clientWidth;
        })).toBe(0);
      } finally {
        await page.close();
        server.stop(true);
        store.db.close();
      }
    }
  } finally {
    await browser.close();
  }
});

test("Human Lock displays durable action requests and targets", () => {
  const html = renderToStaticMarkup(<DevelopmentPage data={{
    projectName: "Action requests",
    principalKind: "human",
    principalRole: "user",
    humanLocks: [{ id: "lock-action", lockId: "lock-action", subjectType: "task", subjectId: "task-action", enabled: true }],
    humanLockActionRequests: [{ id: "action-request-1", lockId: "lock-action", subjectId: "task-action", action: "qa_review_requested", targetKind: "professor", targetId: "professor.qa_verification", status: "pending", receiptId: "receipt-action" }],
  }} />);
  for (const text of ["人工请求", "qa_review_requested", "professor.qa_verification", "pending", "receipt-action"]) expect(html).toContain(text);
});

test("unified review composer can target reviewable subjects and shows lifecycle states", () => {
  const html = renderToStaticMarkup(<DevelopmentPage data={{
    projectName: "Subject project",
    workItems: [{ id: "task-1", type: "task", title: "Task subject", status: "revised", revision: 2 }],
    meetings: [{ id: "meeting-1", topic: "Architecture review", status: "submitted", proposer: "professor", participants: 2 }],
    researchReports: [{ id: "research-1", name: "Browser study", kind: "research_report", status: "accepted" }],
    reviewCycles: [{ id: "cycle-1", subjectType: "work_item", subjectId: "task-1", status: "in_review", subjectRevision: 2 }],
  }} onCommentCreate={() => undefined} onReviewSubmit={() => undefined} />);
  expect(html).toContain("评审对象");
  expect(html).toContain("Task · Task subject");
  expect(html).toContain("专家会议 · Architecture review");
  expect(html).toContain("Research · Browser study");
  expect(html).toContain("评审中");
});

test("development page exposes SSH Machines, project transfers and machine calls", () => {
  const html = renderToStaticMarkup(<DevelopmentPage data={{
    projectName: "SSH project",
    sshMachines: [{ id: "machine.ssh.01", machineId: "machine.ssh.01", serverId: "server-01", host: "host.example", port: 22, user: "mao", hostKeyFingerprint: "SHA256:host", skillPackRevision: "skills:v2", status: "ready" }],
    sshTransfers: [{ id: "transfer-1", transferId: "transfer-1", machineId: "machine.ssh.01", archiveDigest: "sha256:archive", remotePath: "/srv/staging/project", status: "needs_reconcile", reconcileReceiptId: "reconcile-1" }],
    sshCalls: [{ id: "call-1", machineId: "machine.ssh.01", operation: "check_ssh_config", skillId: "linux.security.audit", status: "succeeded", receiptId: "call-receipt-1" }],
  }} />);
  for (const text of ["SSH Machine", "host.example:22", "SHA256:host", "Project uploads", "sha256:archive", "等待对账", "check_ssh_config", "call-receipt-1"]) expect(html).toContain(text);
});
