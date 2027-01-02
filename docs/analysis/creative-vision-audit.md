# Idea / Work Item / Delegation / Human Lock / Professor Defaults 审计

## 审计范围

本报告记录 Creative Vision 实现前的静态审计基线。后续工作树已经出现 Creative Vision 默认 seed、domainType routing、Idea store/HTTP 和 archive 接线，因此报告中标为“没有实现”的条目表示审计时的缺口，不能作为当前实现状态。当前仍缺少完整 Idea-bound creative advisory、epistemic validation、前端投影和真实模型验收。

审计对象：

- Idea 与创意内容是否有独立领域模型、持久化和 HTTP
- development work item 及其 Epic、Feature、User Story、Task、Sub-task 层级
- Delegation、DelegationReply、DAG relation、context、evidence、receipt
- Human Lock、review、rework、人工接管
- 默认 Professor seed、prompt、skill/tool binding
- sync `/api/v1` 与 async `/api/async`
- Professor development archive/restore

## 结论摘要

1. 当前仓库没有独立的 Idea 领域。没有 `ideas` 表、Idea domain type、Idea revision、Idea HTTP route、Idea archive projection 或 Idea 专属 receipt。
2. `learning_records` 不是 Idea。它表示 reflect、ruminate、meditate、knowledge 四类学习记录，有 subject、sourceRefs、parentId、digest 和 revision，但没有 idea status、proposal、author intent、feasibility、candidate、conversion 或 approval 语义。不能把 learning record 描述成 Idea 系统。
3. 当前最接近“创意”的能力是 development work item 的 `domainType: "creative"`、subscription 的 `creativeVision`、work item event 的 `creativeVision` 元数据，以及 Professor prompt/skill 中的创意相关职责。这些字段只能筛选或标注工作项，不能表达独立 Idea 生命周期。
4. Work item 的层级和 revision 基础完整。Epic → Feature → User Story → Task → Sub-task 有 parent graph 校验、状态转换、revision fencing、claim 和事件记录。它适合作为 Idea 转化后的执行载体，不能作为 Idea 的替代品。
5. Delegation 基础设施已较完整。delegations、bodies、replies、relations、context snapshots、evidence refs 和 receipts 支持原文保真、DAG、follow-up、supersedes、rework 和 requestId 幂等。Idea 目前没有与这些记录的稳定 subject relation。
6. Human Lock 和统一 review 已形成对象级最终审批、advisory review、rework、三次失败和人工接管闭环。Idea 还没有作为 review subject 的独立对象，但统一 review 的 subject type 已可扩展。
7. 默认 Professor seed 已包含 chief architect、research、factory systems、frontend developer、backend developer、QA/Verification、devops/release、product/documentation 和 perf。seed 同步/异步、prompt revision、skill pack、tool binding、grant 和 group 基础完整。缺口主要在 Idea 专属职责、Idea 类型的 prompt/skill/tool、Idea project subscription 和 Idea archive。
8. Professor development HTTP 已在同步和异步入口复用 learning、delegation、work item、Professor config、review 和 Human Lock 路由。Idea 没有路由，因此目前无法通过 host 合同创建、修改、转化、评审、锁定或归档 Idea。
9. Archive 已经覆盖 learning、delegation、Professor、work item、review、Human Lock、research、factory 等表，并有 project remap、secret redaction、queued run 不重放和 rebind task。Idea 只要新增持久化表，就必须显式加入 archive allowlist、scope rewrite 和恢复策略。

## 当前实现盘点

### 1. Learning records

主要文件：

- `backend/src/learning-store.ts`
- `backend/src/learning-http.ts`
- `backend/src/learning-engine.ts`
- `backend/tests/learning-http.test.ts`
- `backend/src/professor-development-archive.ts`

当前模型：

- `learningKinds = reflect | ruminate | meditate | knowledge`
- 记录包含 id、projectId、kind、subjectType、subjectId、requestId、status、revision、generation、content、sourceRefs、parentId、tags、timestamps、digest、receiptId
- 支持 GET 列表、cursor、since、subjectId、kind 筛选
- 支持 POST/PUT、expectedRevision、requestId 幂等和 audit receipt
- reflect/ruminate/meditate 会读取 sourceIds 并生成摘要 digest 或 knowledge digest
- archive 会保留历史，恢复 queued reflection 时设置 needs_review 并禁止自动重放

明确边界：

- learning record 的 subject 可以是 task 或系统对象，但它本身不是 Idea。
- content 可以包含“想法”文本，但没有 Idea ID、Idea revision、Idea status 或 Idea author intent。
- learning record 的 parentId 表示学习记录关系，不是 Idea 的 parent/child 关系。
- 把 learning record 投影成 Idea 会丢失来源语义并制造错误的生命周期。

建议：

- 保持 learning 与 Idea 分离。
- Idea 可以引用 learning record，使用稳定 `sourceLearningRecordIds`，但不能把 learning record 直接改名成 Idea。
- reflect 产生的 Idea candidate 应有独立 Idea record 和 conversion receipt。

### 2. Development work items

主要文件：

- `backend/src/development-work-items.ts`
- `backend/src/professor-development-http.ts`
- `backend/src/professor-development-store.ts`
- `backend/tests/development-http-state-machine.test.ts`
- `backend/tests/development-subscription-http-integration.test.ts`

当前模型：

- 类型：epic、feature、user_story、task、sub_task
- 状态：suspend、todo、in_progress、review、done、failed、cancelled
- parent 类型强约束，禁止跨项目 parent、错误 parent、cycle 和无效 root
- work item 有 projectId、parentId、title、description、labels、priority、repositoryIds、assigneeProfessorId、assigneeGroupId、revision、createdBy
- domainType 支持 business、product、creative、technical、mixed、unknown
- transitionDevelopmentWorkItem 以 expectedRevision fencing，写入 work item event
- suspend → todo 需要用户、Foreman 或已批准的 expert meeting。用户/Foreman override 必须提供 reason。
- subscription 可以按 type、status、label、repository、domainType、creativeVision 和 event type 匹配并产生 claim

缺口：

- 没有独立的 Idea 类型，Idea 无法在 work item parent graph 外独立存在。
- work item title/description 不区分“原始创意”“用户需求”“执行任务”和“验收结果”。
- creativeVision 只是订阅和 event metadata，不能保存创意的来源、主题、候选方案、受众、价值假设、风险、实验和转化记录。
- work item revision 可以表达执行变更，但不能证明 Idea 版本被保留，或 Idea 转化时哪些字段被采纳/舍弃。
- 没有 Idea → Epic/Feature 的 host-owned conversion contract。

### 3. Delegation

主要文件：

- `backend/src/delegation-service.ts`
- `backend/src/delegation-query.ts`
- `backend/src/delegation-http.ts`
- `backend/src/professor-development-store.ts`
- `backend/tests/foreman-delegations.test.ts`
- `backend/tests/professor-delegation-mailbox.test.ts`

当前能力：

- delegation request 原文独立保存为 delegation body，并记录 requestDigest/requestRef
- reply 原文、structured result、artifact refs、evidence refs、context snapshot 和 receipt 独立保存
- relation 支持 parent、depends_on、research_basis、architecture_basis、product_requirement、implementation_basis、review_basis、verification_basis、experiment_basis、followup、rework、supersedes、derived_from
- 创建 delegation 时 host 校验 project scope、直接 parent、reply/artifact 引用和 dependency stale
- follow-up 可以追加新 delegation，保持原始 delegation/reply 不可变
- delegation query 支持 inbox、outbox、search、get、reply、lineage、context、evidence、history、receipt、stale
- 原文读取有分页 cursor，避免首次返回无边界正文
- requestId 幂等使用精确的 sender/project/requestId 键
- `recordActionDelegation`、review handoff、rework、expert meeting 和 QA 流程已开始复用同一 delegation service

Idea 缺口：

- delegation 的 rootTaskId/workItemId 主要指向 work item，没有 Idea subject/ref。
- 没有 `idea_development`、`idea_research`、`idea_validation` 等标准 relation。
- Idea 提交、研究、可行性验证、转化和放弃没有稳定 delegation receipt。
- Idea 不能作为 Professor inbox/outbox 的明确 subject 进行 lineage 查询。
- Idea 来源 learning record、用户原始需求、research report、Factory candidate 和转化 work item 之间没有标准稳定关系。

### 4. Human Lock 与统一 review

主要文件：

- `backend/src/human-lock.ts`
- `backend/src/human-lock-http.ts`
- `backend/src/human-lock-actions.ts`
- `backend/src/unified-review.ts`
- `backend/src/unified-review-http.ts`
- `backend/tests/human-lock.test.ts`
- `backend/tests/human-lock-http.test.ts`
- `backend/tests/human-lock-actions.test.ts`

当前能力：

- Human Lock selector 支持 subject、project、item_type、project_item_type、label、repository、parent、subscription、platform
- 支持继承锁、specificity、snapshotDigest、override 和 principal scope
- 人类 Principal 才能创建、修改、解除、approve、reject、要求 QA、要求专家组和要求返工
- Professor/Foreman/QA/专家组不能完成最终 human_approved
- review record/cycle 支持 submitted、in_review、accepted、changes_requested、rejected、needs_clarification、blocked、human_review_required、stale、needs_reconcile、human_locked、human_approval_pending、human_approved、human_rejected 等状态
- changes_requested/rejected 可创建 publisher-bound rework task
- advisory QA/expert review 不能替代 human approval
- 三次有效失败会产生 human_review blocker
- action claim 使用 leaseToken、generation、leaseUntil、claimedByPrincipalId 和 snapshotDigest
- action completion 验证 review receipt、recommendation comments、meeting decision receipt、source/target cycle 和 artifact digest
- 归档恢复后的旧 lease token 和 redacted marker 都不能完成 action

Idea 缺口：

- reviewSubjectTypes 目前包含 epic、feature、user_story、task、sub_task、pr、research_report、factory_candidate、skill、design_document、release_candidate 等，但没有 idea。
- Human Lock 可以锁定具体 work item 或类别，却不能锁定独立 Idea。
- Human Lock 继承关系只能沿 work item parent chain 解析，不能沿 Idea → work item conversion 关系解析。
- review history、recommendation comments 和 rework task 没有 Idea subject contract。
- 需要新增 idea subjectType、Idea revision source、Idea conversion lock inheritance 和 Idea-specific acceptance criteria。

### 5. 默认 Professor 与 Professor HTTP

主要文件：

- `backend/src/professor-defaults.ts`
- `backend/src/professor-domain.ts`
- `backend/src/professor-catalog.ts`
- `backend/src/professor-capability-pack.ts`
- `backend/src/professor-development-http.ts`
- `backend/src/professor-runtime.ts`
- `backend/src/professor-harness.ts`
- `prompts/professor/*.yaml`

当前默认实例：

- `professor.chief_architect`
- `professor.research`
- `professor.factory_systems`
- `professor.frontend_developer`
- `professor.backend_developer`
- `professor.qa_verification`
- `professor.devops_release`
- `professor.product_documentation`
- `professor.perf`

当前 seed 能力：

- sync/async seed
- stable IDs 和旧 alias 规范化
- platform scope、active status、default prompt revision、default skill pack、tool bindings、grant
- seed 幂等，不覆盖已有用户配置
- group、subscription、grant 和 Professor-specific prompt
- prompt 从静态 `prompts/professor/*.yaml` 读取，写入 digest、revision、audit receipt
- Professor catalog 提供 metadata-first skill summary、lazy detail、tool summary 和 binding digest
- runtime snapshot 记录 prompt layers、skill versions、tool bindings、effort、subagents 和 execution policy
- Harness 通过 ACP/official CLI、Professor mailbox 和 run snapshot 执行

Idea 缺口：

- 没有 Idea Professor 或 idea-specific skill/tool pack。
- Research Professor 能研究外部方案，Architect 能设计，Product Documentation 能表达需求，Perf 能评估收益，但没有统一 Idea intake/triage/validation identity。
- 默认 prompt 没有规定 Idea 对象的身份边界、从创意到 work item 的 host-owned conversion 规则。
- Professor subscriptions 可以匹配 creativeVision work item，但没有订阅新 Idea。
- Professor grants/tool catalogs 没有 idea.read、idea.write、idea.propose、idea.convert 或 idea.review 能力。
- Professor run snapshot 没有 Idea subject ref 或 Idea revision。

### 6. HTTP 路由

当前同步/异步路由复用：

- `handleProfessorDevelopmentHttp`
- `handleDelegationHttp`
- `handleLearningHttp`
- `handleUnifiedReviewHttp`
- `handleHumanLockHttp`
- `handleResearchProfessorHttp`
- `handleFactorySystemsProfessorHttp`

当前已存在：

- `/learning/records`
- `/learning/reflect`
- `/learning/ruminate`
- `/learning/meditate`
- `/delegations/*`
- `/projects/:projectId/work-items`
- `/review/*`
- `/human-locks/*`
- Professor config/skills/tools/runs routes
- research、factory、QA、archive/rebind routes

缺口：

- 没有 `/ideas`、`/ideas/:id`、`/ideas/:id/revisions`、`/ideas/:id/convert`、`/ideas/:id/delegate`、`/ideas/:id/review`。
- 没有 sync/async Idea schema parity。
- 没有 Idea requestId 幂等、expectedRevision、project scope、generation、lease 或 receipt。
- 没有 Idea 与 comments/reviews/Human Lock/delegation 的稳定导航。
- 不能通过 API 区分“创建一个 Idea”与“创建一个普通 creative work item”。

### 7. Archive / Restore

主要文件：

- `backend/src/professor-development-archive.ts`
- `backend/src/professor-development-store.ts`
- `backend/tests/professor-review-archive.test.ts`
- `backend/tests/adversarial-review.test.ts`
- `backend/tests/learning-http.test.ts`

当前 archive allowlist 已覆盖：

- Professor agents/groups/grants/prompts/runs/messages/skills/tools
- delegations、bodies、replies、relations、context snapshots、evidence refs、receipts
- learning_records、performance_records、adversarial_reviews、scheduling snapshots
- development_work_items/events/subscriptions/claims
- review comments/revisions/cycles/records/rework/blockers/receipts
- human_locks/receipts/action_requests
- research、factory、SSH、QA、production candidate 和发布相关表

当前恢复安全策略：

- projectId 关联重写
- secret/token/cookie/Vault reference 脱敏
- queued/running/paused run 不重放
- unfinished rework、performance execution、control records 会变成 blocked/cancelled/needs_reconcile
- generation 递增，lease token 删除
- 必要时创建 archive rebind task
- stable ID、revision、digest 和历史 receipt 保留

Idea 缺口：

- 没有 Idea 表进入 archive allowlist。
- 没有 Idea revision、Idea conversion、Idea review 或 Idea delegation relation 的 remap。
- 没有恢复中的 Idea 状态策略，例如 draft/validated/converted/abandoned。
- 没有防止“已转化 Idea”在恢复时重复生成 Epic/Feature 的 conversion idempotency。
- 没有 Idea 外部附件/来源的脱敏和 rebind contract。
- 归档后的 Idea 依赖 learning/research/report/work-item 时没有统一 dependency stale 标记。

## 明确的可复用能力

可以直接复用：

1. Work item graph、revision 和 transition event 作为 Idea 转化后的执行树。
2. Delegation service 的原文保真、DAG relation、context/evidence refs 和 follow-up。
3. Unified review/comment/rework/Human Lock 的 subject revision 约束。
4. Professor catalog 的 static prompt、skill pack、tool binding、scope 和 run snapshot。
5. `withReviewTransaction`、requestId 幂等、audit event 和 durable receipt。
6. Professor development archive 的 project remap、secret redaction、generation fence 和 rebind task。
7. Learning record 作为 Idea 的可选 evidence/source ref，而不是 Idea 本体。
8. Research report、Factory candidate、Performance comparison 作为 Idea 的 evidence 或 candidate references。
9. 现有 DevelopmentPage 的 work item/review timeline 作为 Idea review/conversion UI 的基础，但不能只增加一个标签就当作完整 Idea UI。

## 明确的缺口

P0：

- 独立 Idea domain model 和 schema。
- Idea revision append-only history。
- Idea status machine。
- Idea HTTP sync/async parity。
- Idea project/Principal scope、requestId、expectedRevision、receipt/audit。
- Idea 与 work item/delegation/review/Human Lock/archive 的稳定关系。

P1：

- Idea intake 与用户原始需求关联。
- Idea → Epic/Feature/User Story 的 host-owned conversion。
- Idea research、feasibility、experiment、candidate 和 evidence。
- Idea 的 Human Lock selector/inheritance。
- Idea-specific Professor subscription、skills/tools 和 prompts。
- Idea archive/restore/rebind。
- Idea UI timeline、comments、reviews、conversion graph 和 history。

P2：

- Idea clustering、duplicate detection、similarity、portfolio view。
- Idea scoring/rubric、impact/cost/risk/novelty。
- Idea lifecycle analytics 和 learning feedback。
- Idea 与 Performance Study、Research Professor、Factory Systems Professor 的直接协作模板。

## 建议的 Idea 领域边界

不要把 Idea 直接塞进 work item 或 learning record。建议新增：

- `ideas`
- `idea_revisions`
- `idea_sources`
- `idea_evidence_refs`
- `idea_conversions`
- `idea_receipts`

Idea 最低语义：

- `ideaId`
- `projectId`
- `title`
- `body`
- `domainType`
- `status`: draft、submitted、triage、researching、validated、rejected、converted、abandoned、stale
- `authorPrincipalId`
- `authorPrincipalKind`
- `revision`
- `parentIdeaId?`
- `sourceLearningRecordIds?`
- `sourceDelegationIds?`
- `sourceResearchReportIds?`
- `sourceArtifactRefs?`
- `createdAt`
- `updatedAt`
- `digest`

Idea conversion 必须是独立的不可变记录：

- `conversionId`
- `ideaId`
- `ideaRevision`
- `targetWorkItemType`
- `targetWorkItemId`
- `targetWorkItemRevision`
- `mappingDigest`
- `actorPrincipalId`
- `receiptId`
- `requestId`

转换必须幂等，不能因为 archive restore 或 retry 重复创建 work item。

## 建议的 Professor / Delegation 接入

- Research Professor 负责外部可行性研究，回传 delegation/research receipt。
- Chief Architect 或 Product Documentation Professor 可给 Idea 提出结构化改写建议。
- Factory Systems Professor 只在 Idea 已转换为明确生产需求后参与，不直接把聊天意见当作 Idea conversion。
- QA/Verification Professor 对 Idea 的验收只能是 advisory，除非项目策略要求 Human Lock。
- Foreman 负责把 Idea 转换为 work item 或计划，host 记录 conversion receipt。
- 普通 Professor 可读取授权项目内 Idea 的 source/evidence/delegation，但不能由查询历史获得额外生产权限。

## 建议验收测试

### Idea 基础

1. 任意项目可以创建 Idea，跨项目创建被拒绝。
2. Idea 编辑追加 revision，不覆盖旧正文。
3. 相同 requestId 返回原 Idea 和 receipt。
4. stale expectedRevision 被拒绝。
5. Idea status transition 按状态机执行。
6. Idea source learning record 只作为引用，learning record 不变成 Idea。
7. Idea comments/reviews 绑定 Idea revision。

### Delegation 与研究

1. Idea delegation 保留原始 request/reply 原文。
2. Research Professor 的 report 可由 Idea 读取，但不自动注入下一次 Professor prompt。
3. Idea → Research → Idea evidence relation 可沿稳定 ID 导航。
4. follow-up 和 supersedes 保留历史版本。
5. 未授权项目不能通过 delegation search 或 source refs 读取 Idea。

### Work item conversion

1. Idea revision 1 转换为 Epic 后生成 conversion receipt。
2. 同一 requestId 重试不生成第二个 Epic。
3. Idea revision 2 可以创建新的 conversion 或被拒绝，不能静默覆盖旧 conversion。
4. conversion 绑定 source Idea revision 和 target work item revision。
5. work item parent graph 仍然通过现有 graph validation。

### Human Lock / Review

1. Idea subject lock 阻止自动 accepted/published。
2. Idea 的 QA/专家意见是 advisory。
3. 三次有效失败后创建 human review blocker。
4. 人工批准绑定 Idea revision 和 lock snapshot。
5. Idea 转化后，旧 Idea approval 不能直接批准新的 work item revision。
6. Idea archive restore 后不重复 conversion/research/rework。

### Archive

1. Idea、revision、source、conversion、receipt 全部归档。
2. project remap 同步重写 Idea relations。
3. secret/token/cookie/Vault reference 脱敏。
4. unfinished Idea research/conversion 不自动重放。
5. 已转换 Idea 保留 target work item ref。
6. 外部 source unavailable 时创建 rebind task 或 dependency stale。

## 证据边界

- 本报告只基于当前工作树静态代码、schema、测试和规范索引。
- 现有 learning records 明确不被描述为 Idea。
- 当前没有声称 Idea 领域已经实现。
- 当前没有修改运行时代码、HTTP、archive 或测试。

