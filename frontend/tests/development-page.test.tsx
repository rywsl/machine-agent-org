import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { DevelopmentPage, type DevelopmentPageData } from "../src/components/DevelopmentPage";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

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
