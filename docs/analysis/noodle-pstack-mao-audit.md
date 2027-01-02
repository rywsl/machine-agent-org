# Noodle / Pstack / MAO Skill 与 Harness 审计

## 审计范围

本报告只审计参考实现和 MAO 当前链路，没有修改运行时代码。

参考版本：

- Noodle `D:/Desktop/noodle-reference`，commit `82d2921c52370f23f29086de81ccfb600939c037`
- pstack `D:/Desktop/pstack-reference`，commit `6806285baa693aa11896f68bdb1b9d12d54ff779`
- MAO 当前工作树 `D:/Desktop/machine_agent_org`

重点对象：

- reflect、recall、architect、arena、benchmark-checklist
- skill-creator 的 grader、comparator、analyzer
- scheduling
- error envelope 与失败状态
- MAO Professor Skill、Capability Pack、Harness、Runtime、Pstack importer、scheduler

## 结论摘要

1. Noodle 的强项是把调度写入一个原子晋级文件，并把 schedule 自身作为可恢复的工作订单。MAO 的 ProfessorRuntime 已有 run、generation、lease、receipt 和 queued worker，但 scheduler、Harness failure、Professor run failure 仍然使用多套错误形态，缺少一个跨层稳定的 error envelope。
2. pstack 的 architect、arena、benchmark-checklist、recall 提供了很强的工作方法和验收纪律。它们是行为规范，不应直接作为 MAO 的普通 Professor Skill 正文注入。适合拆成 host-level policy、按需 Skill 和 acceptance test。
3. Noodle 的 skill-creator grader、comparator、analyzer 将评估拆成三个角色。MAO 已有 Skill version、review、trial/active 状态和 digest，但缺少通用的基于 evidence 的 grader/comparator/analyzer 运行合同。
4. MAO 的 Skill catalog 已经实现 metadata-first 和 lazy detail loading。它与 Noodle 的 first-match resolver 不能直接替换。MAO 需要继续由 host 依据 binding、project scope、Professor scope 和 status 决定可见性。
5. pstack 的错误处理明确区分“没有启动”和“启动后执行失败”。MAO 当前 HarnessEvent、FactoryError、ProviderError、scheduler dead-letter、Professor run error 仍然各自表达，调用方不能统一判断 retryable、unknown effect、blocked、needs_reconcile 或 human action。
6. pstack 的 arena 依赖外部模型池、独立 worktree、跨代理 judge。MAO 已有 Professor delegation、expert meeting 和 subagents，但缺少一个通用的 arena artifact、candidate score、judge receipt 和 graft lineage 模型。直接搬入会越过 MAO 的 Principal、project scope、Human Lock 和 generation fence。

## Noodle 参考实现

### 1. Skill 解析与懒加载

主要文件：

- `.agents/skills/schedule/SKILL.md`
- `.agents/skills/reflect/SKILL.md`
- `skill/resolver.go`
- `dispatcher/skill_bundle.go`
- `skill/watcher.go`

可复用模式：

- Skill 只在触发时加载正文，metadata 负责发现和触发。
- resolver 采用有序 search path 和 first-match-wins，明确了来源路径。
- watcher 让 Skill registry 可以重建，避免每次调用都扫描正文。
- schedule Skill 明确规定写 `orders-next.json`，由 loop 原子晋级到 `orders.json`，禁止直接覆盖当前订单。

与 MAO 的关系：

- MAO 的 `summarizeProfessorSkills`、`loadProfessorSkillDetails`、binding、pinnedVersion、hiddenByProfessor 和 digest 已覆盖 metadata-first、按需正文加载和版本绑定。
- MAO 比 Noodle 多了 project/group/personal scope、trial/active/blocked/trash/retired 状态、审计和 Professor run snapshot。
- Noodle 的 first-match resolver 不适合作为 MAO 的权限来源。MAO 必须保留 host-owned binding 和 project scope 校验。

当前缺口：

- Skill catalog 的“发现来源”与“运行时实际加载”之间还缺少统一的 load receipt。当前 run snapshot 记录 skill digest 和 version，但没有为每次 lazy detail load 记录独立的 actor、requestId、scope、runId 和 load result。
- Noodle 的 watcher/registry rebuild 语义在 MAO 中没有一个同等明确的“catalog revision changed”事件合同。
- reflect 强制把持久学习路由到 brain/skill/backlog，但 MAO 的 Professor 结果没有统一的 learning artifact 类型，也没有避免把模型隐藏推理写入共享记录的通用策略。

### 2. Schedule 与恢复

Noodle 的 schedule Skill 和 `loop/schedule.go` 有几个重要约束：

- 一个计划一次只安排一个主 order，计划阶段作为有序 stages 执行。
- 空 backlog 也会写出 `{"orders":[]}`，防止 scheduler hot loop。
- schedule order 缺失时 bootstrap 一个 schedule order。
- schedule Skill 缺失时先 bootstrap Skill，而不是重复派发空调度。
- schedule order 自身不受普通 sticky failure 阻塞。
- startup reconcile 会恢复 stale active stage。

MAO 当前对应实现：

- `backend/src/legacy/async-scheduler.ts` 有 queued/claimed/dead-letter/admission/claim/release/quarantine。
- `ProfessorRuntimeWorker` 维护 queued run、claim、generation、pause、cancel 和 unknown effect。
- `professor-claim-worker.ts`、`development-subscription-dispatcher.ts` 和 Professor mailbox 形成了异步派发链。

冲突与缺口：

- MAO 有多个调度入口，Professor run、development subscription、legacy async scheduler、delegation worker 各自拥有状态机。不存在一个统一的“order/stage”视图。
- async scheduler 的 dead-letter error 只有 `errorCode` 和 JSON error。它没有统一记录 source run、generation、lease、retryability、unknown effect 和 reconcile requirement。
- ProfessorRuntime 在 unknown effect 时会暂停并写 receipt，但与 scheduler dead-letter 的状态不能直接互相导航。
- Noodle 的“一个计划一次一个主 order”不适合 MAO 的多 Professor DAG。可以复用“主计划 revision + 阶段顺序”概念，但不能限制独立 Professor delegation 并行执行。
- Noodle 的 schedule bootstrap 行为适合 MAO 的平台服务自恢复，不适合让普通 Professor 自己创建新的调度权限。

## pstack 参考实现

### 1. Architect

`harness/pstack/claude-code/skills/architect/SKILL.md` 要求：

- 编码前追踪所有受影响系统。
- 先提出两种类型、签名和模块边界。
- 按状态单一所有者、任务单一路径和最小调用者知识选择方案。
- 复杂或争议设计转入 arena。

可复用：

- 这与 MAO 的 Professor plan mode、publisher fork、reviewer fork 和 immutable candidate 非常契合。
- 可在 plan snapshot 增加“候选设计摘要”和“选择理由”字段。
- 可作为 Chief Architect 或 Perf Professor 的按需 Skill。

冲突：

- 它不能成为所有 Professor 的默认身份提示词。默认 prompt 只应描述身份、职责和边界。
- “先写两种方案”不适合简单任务和紧急停止。需要由 execution policy 根据任务复杂度触发。

### 2. Arena

`harness/pstack/claude-code/skills/arena/SKILL.md` 提供 Frame、Fan out、Cross-judge、Pick、Graft、Verify 六阶段：

- 所有候选得到相同 prompt contract。
- 每个候选独立 worktree 或输出目录。
- 先定义 3 到 6 条可评分标准。
- Cross-judge 只读比较候选。
- 选择可维护的 base，再手工 graft。
- 最终必须验证综合产物。

可复用：

- 与 MAO 的 expert meeting、Professor fork、QA independent verification、review receipt 和 immutable artifact 很接近。
- 可把 candidate、judge、rubric、graft 和 verification 记录为专家会议或 Performance Study 的结构化 artifact。
- 独立 worktree、candidate fork digest 和 judge receipt 可以直接复用现有 fork digest 设计。

冲突：

- pstack 依赖外部模型池配置、Task tool 和模型 vendor 选择。MAO 不能把这些当作可信权限来源。
- Arena 的“graft losers into base”必须通过新的 subject revision、patch digest、artifact digest 和 review cycle，不能覆盖原对象。
- Cross-judge 不能绕过 Human Lock。Human Lock 下只能产生 advisory review。

缺口：

- MAO 没有通用 `arena_session`、`arena_candidate`、`arena_judgement`、`arena_graft` receipt。
- Expert meeting 目前能保存 participants、fork、messages 和 decision，但不能表达同一任务的候选评分矩阵和 graft 来源。
- 缺少行为测试验证候选 prompt 相同、候选 worktree 隔离、judge 看不到作者身份、graft 生成新 revision。

### 3. Benchmark checklist

`harness/pstack/claude-code/skills/benchmark-checklist/SKILL.md` 的强项是把性能结论拆成证据问题：

- 先写清要发布的 claim。
- 检查 limiter、调优状态、物理上限和错误。
- 至少交替运行多次并报告 median/range。
- 区分 microbenchmark 和 end-to-end。
- 确认工作真的发生在 timed region。
- 没有 limiter、调优证据或 work proof 时必须判定 inconclusive。

MAO 当前新增的性能基准执行器已经覆盖了大部分核心行为：

- `backend/src/performance-benchmark.ts`
- 运行样本、warmup、iterations、concurrency、timeout、resource budget。
- 记录 p50/p95/p99、throughput、CPU、RSS/peak memory、cold start、execution cost。
- `verifyImplementations` 提供 differential、golden、boundary、randomized、property、error、repeatability 和 concurrency checks。
- `compareBenchmarks` 默认至少 7 个 sample，要求 workload digest、独立 correctness verification，并区分 confirmed improvement、regression、no_significant_change、inconclusive。
- 已覆盖 micro 结果不能直接声称 end-to-end 收益，以及序列化成本导致无实际收益的场景。

仍有缺口：

- MAO 的 limiter 证据目前是 profile stage 和 process-level metrics，尚未统一关联 CPU profiler、I/O wait、syscall、GPU 和远程 Machine metrics。
- Benchmark claim 还没有一个与 review comment/recommendation comment 统一的“claim evidence”引用模型。
- benchmark 结果与 Perf Professor 的 run snapshot、Machine revision、artifact、selection receipt 的关联需要在 HTTP 写入时强制校验，不能只依赖调用方传入 digest。

### 4. Recall 与 Reflect

pstack 的 recall 要求限定 workspace、时间窗口和主题，从聊天记录、共享记录和 live state 逐步重建 capsule，然后输出固定格式：

- Capsule
- Threads
- Problems
- Next move

pstack 的 reflect 只保留能持续六个月、会改变未来行为且能路由到既有 Skill 的学习，并要求先等待批准再修改 Skill。

Noodle 的 reflect 则强调：

- 读取 brain/index。
- 把学习路由到 brain、skill、structural enforcement 或 backlog。
- 能用 lint/script/runtime check 解决的，不写成 prose。
- 更新 brain index。

可复用：

- MAO 需要一个 host-owned context/learning boundary，把可持久化的项目事实、失败原因、性能结论、Skill 改进建议与模型内部隐藏推理分开。
- “结构化约束优先于记忆文本”适合 MAO。比如 lease、scope、revision、receipt 通过 schema/runtime 检查，不应只写在 prompt。
- recall 的 capsule 可作为 Foreman/Professor 的按需 delegation.context 返回格式，但必须从持久化关系和 revision 读取，不能扫描聊天文本猜因果关系。

冲突：

- 不能直接把聊天 transcript mining 接入生产 Professor context。MAO 需要 project scope、Principal scope、Human Lock 和 credential redaction。
- reflect 的“等待人工批准再修改 Skill”要与 MAO 的 Skill draft → trial → review → active 生命周期整合，而不是单独维护一套批准协议。

缺口：

- MAO 有 delegation context、run snapshot、review history、artifact 和 receipt，但没有一个统一的 capsule schema。
- 尚未有结构化 learning record 与 Skill candidate 的 lineage。
- 未定义哪些运行事实可以被下一次 Professor 自动查询，哪些必须由 human/Foreman 显式批准。

## Noodle skill-creator 评估角色

Noodle 在 `skills/skill-creator/agents` 提供：

### grader

- 对每个 expectation 输出 passed、evidence。
- 统计 passed/failed/total/pass_rate。
- 记录 execution_metrics、timing、claims、uncertainties、needs_review 和 workarounds。
- 强调 assertions 必须验证内容正确性，不只检查字段存在。

### comparator

- 对两个匿名 output 生成 content/structure rubric。
- 先读输出，再按 correctness、completeness、accuracy、organization、formatting、usability 评分。
- 保存 winner、reasoning、rubric、quality 和 expectation_results。
- 先比较实际 artifact，不依据 Skill 名称做判断。

### analyzer

- 读取 benchmark runs、skill、transcript 和 comparison。
- 区分始终通过、始终失败、只在有 Skill 时通过、只在无 Skill 时通过和高方差。
- 识别资源使用和异常样本。
- 输出可执行的 Skill 改进建议。

可复用：

- MAO 的 QA/Verification Professor 可以采用 grader 的 evidence-first expectation 结构。
- Unified review 可以引用 comparator 的 rubric digest 和匿名 candidate artifact。
- Performance review 可以吸收 analyzer 的 variance、outlier 和 cross-run pattern。
- 所有结果都适合写入 immutable receipt，并绑定 run snapshot、candidate digest 和 reviewer fork。

冲突：

- grader/comparator/analyzer 是评估角色，不应直接变成 Professor 权限或自动 accepted。
- Comparator 的 blind assumption 在 MAO 中需要由 Host 隐藏 candidate identity，而不是依靠 prompt。
- Analyzer 的 transcript 读取不能泄露系统私密指令、凭据或隐藏推理。

缺口：

- MAO 没有统一的 `evaluation_run` 或 `rubric_result` schema。
- QA receipt 目前偏 PR/test evidence，缺少“expectation -> evidence -> verdict”通用结构。
- Performance comparison 具备 digest，但 review receipt 尚未统一保存每个 criterion 的 evidence refs、score 和 uncertainty。
- 没有一个 reviewer-independent comparator service，来保证候选匿名和稳定排序。

## MAO 当前 Skill / Harness 链审计

### Skill 链

已有：

- `professor-skills.ts` 定义 platform/group/project/personal scope。
- Skill version 有 immutable contentDigest、stable versionId、provenance。
- Skill 状态有 draft/trial/active/blocked/trash/retired。
- `bindProfessorSkill` 校验 pinnedVersion、enabled、hiddenByProfessor。
- `professor-capability-pack.ts` 提供 metadata-only catalog 和显式 detail loading。
- `professor-catalog.ts` 提供 builtin skills、binding、tool pack revision、digest。
- `pstack-importer.ts` 只导入允许目录和 md/json/yaml 文件，排除 node_modules、.git、assets、scripts，并记录 excludedPaths/externalDependencies。
- HTTP 已有 `/professors/:id/skills/catalog` 和 `/skills/details`。

风险和缺口：

- Pstack importer 的默认根路径是硬编码的 `D:\Desktop\pstack-reference\pstack`。这适合本机 fixture，不适合部署、归档恢复或多租户环境。
- importer 允许导入整个 `agents/`、`docs/`、`automations/` 文件树，但 `pstackSkillCandidates` 只把 `skills/*/SKILL.md` 和 poteto-mode playbooks 变成候选。候选与被保留的 imported files 之间没有显式 mapping receipt。
- 外部依赖只通过 marker 文本探测，不能证明依赖可用或版本兼容。
- Skill review 仅校验 trial → active 时存在 approved review receipt，尚未要求 grader/comparator evidence。
- “hiddenByProfessor” 是 binding 层行为，未看到统一的 load receipt 来证明被隐藏 Skill 没有进入 Harness。
- Skills 的正文加载路径和 Professor mailbox/tool discovery 是两套链路，缺少一个 run-scoped loaded capability receipt。

### Harness 链

已有：

- `professor-harness.ts` 复用官方 ACP/CLI transport。
- 每次调用使用独立 HarnessTurn。
- prompt 中注入 Professor snapshot、runId、generation、delegationId、sender Principal 和 input。
- 使用 `resolveProfessorExecutionPolicy` 选择 effort/subagents。
- mailbox 通过 `openProfessorDelegationMailbox` 注入，提供 delegation 查询和 follow-up 工具。
- Harness 事件解析将 tool、subagent、web_search、file_change 等保留为结构化事件。
- 输出大小有限制，官方失败/transport failure/session.failed 会转为失败。
- 使用 run snapshot 记录 prompt、skill、tool、effort、subagents 和 execution policy。

风险和缺口：

- Harness 失败仍然主要通过普通 Error message 返回，和官方 transport error、provider unavailable、tool forbidden、unknown effect、needs_reconcile 没有统一 envelope。
- mailbox tool 是通过受控 helper/permission 注入的，但详细错误和 retryability 仍由字符串错误表示。
- 运行时收到的 Skill details 没有和 mailbox 查询结果共享同一个 capability receipt。
- tool discovery 的 compact catalog 已存在，但没有一个端到端测试证明 Skill detail load、tool call、receipt 和 run snapshot 的绑定一致。
- ACP 和 official CLI 对 effort 选项能力不一致，当前以 runtime-specific fallback 处理。需要把 fallback、downgrade reason 和 actual effective effort 纳入统一 envelope/receipt。

### Runtime 链

已有：

- `ProfessorRuntime.start` 创建不可变 run snapshot。
- run 有 generation、claim、lease、pause/cancel/escalate、terminal receipt。
- subagents 必须由 snapshot.subagentsEnabled 允许。
- parent run 和 child run 有 inherited prompt layer 和 parentRunId。
- run progress 保存 originalBody、artifacts、usage。
- `resolveProfessorExecutionPolicy` 处理 complex_work、ordinary_delegation、simple_work。

风险和缺口：

- run error 字段仍是字符串，无法在 worker、Harness、delegation、review 和 scheduler 之间稳定分类。
- 子任务失败和父任务 failure 没有统一的 error lineage。
- ProfessorRuntime 的 unknown 状态和 async scheduler dead-letter 之间缺少共同的 error code/receipt contract。
- 需要定义 retry policy 和 auto-reconcile policy 的 host-owned mapping，禁止 Skill/prompt 自己决定重放外部副作用。

## Error envelope 审计

当前 MAO 已有多个局部错误类型：

- `FactoryError`，有 code 和 detail。
- `ProviderError`，有 code、redacted detail、details alias。
- HarnessEvent 通过 event type、officialFailure、transportFailure 和 stopReason 表达失败。
- async scheduler dead-letter 有 errorCode 和 error JSON。
- ProfessorRuntime 保存 error 字符串和 receipt。
- Human Lock、Review、SSH、delegation、performance 代码各自定义领域错误字符串。

现状问题：

- 没有统一字段集合，例如 `code`、`category`、`retryable`、`unknownEffect`、`needsReconcile`、`blocked`、`humanActionRequired`、`source`、`requestId`、`runId`、`generation`、`leaseTokenDigest`、`receiptId`、`causeChain`。
- 字符串错误无法可靠区分 provider unavailable、timeout、started-and-failed、unknown effect 和 permission denied。
- 某些 HTTP handlers 将所有 Error 统一映射为 400，导致 retryability 和 blocker 语义丢失。
- 错误 detail 的脱敏规则并未统一覆盖所有领域。ProviderError 有 redaction，Professor/Review/Harness errors 没有一个共享 sanitizer。
- 没有一份可供 CLI、MCP、Harness 和 HTTP 共用的 error envelope schema。
- 现有 error categories 不能统一驱动 scheduler retry、delegation follow-up、Human Lock blocker、reconcile 和 QA status。

## 可复用设计建议

### P0：统一 ErrorEnvelope

定义 host-owned 结构，建议字段：

```text
code
category
message
retryable
unknownEffect
needsReconcile
blocked
humanActionRequired
source
operation
projectId
requestId
runId
delegationId
generation
receiptId
causeChain
safeDetail
```

要求：

- 领域错误只产生 code/category/detail，Host 负责 envelope。
- 所有 HTTP、async worker、Harness、CLI、MCP 和 scheduler 复用同一映射。
- safeDetail 经过统一 redaction。
- 不把 token、credential、cookie、private key、Vault reference、系统提示词和隐藏推理写入 envelope。
- unknown effect 一律禁止自动重放，除非已有 reconcile receipt。

### P0：统一 Skill Load / Capability Receipt

每次实际加载 Skill detail 或发现 tool contract 时写入：

```text
runId
professorId
projectId
skillId
skillVersion
skillDigest
toolBindingIds
source
loadedAt
requestId
```

run snapshot 只记录最终实际使用的 entries，并保留 load receipt refs。

### P1：统一 Evaluation Artifact

把 grader、comparator、analyzer 的输出统一为：

- evaluationId
- subjectId
- candidateId
- rubricDigest
- expectationResults
- evidenceRefs
- score
- uncertainty
- verdict
- reviewerForkDigest
- runSnapshotDigest
- receiptId

将其接入 QA review、Performance review、Skill review 和 Expert meeting。

### P1：Delegation-aware scheduling

保留 MAO 多 Professor DAG，同时增加 plan/stage projection：

- plan revision
- stage order
- dependency IDs
- stage status
- scheduler receipt
- error envelope
- retry/reconcile decision

不要用 Noodle 的单一 order 限制 Professor 并行 delegation。

### P1：Arena adapter

以 Expert meeting + fork + review 为基础增加：

- candidate artifact
- anonymous candidate ID
- rubric
- judge receipt
- graft patch
- source candidate refs
- target revision

所有 graft 必须生成新 revision，受 Human Lock 和 review cycle 约束。

### P2：Context capsule

在 delegation.context 上提供有限、按需、可分页的 capsule：

- current task
- parent plan revision
- upstream delegation refs
- selected evidence
- prior decisions
- unresolved blockers
- relevant Skill/tool load receipts

禁止自动注入完整 transcript 或隐藏推理。

## 建议验收测试

### Skill 与 Harness

1. 同一个 Professor 首次启动只收到 compact skill/tool catalog，不收到正文。
2. Professor 在 Harness 中调用 detail load 后，返回完整正文、skill version、digest 和 load receipt。
3. hiddenByProfessor 的 Skill 不会进入 Harness。
4. stale Skill version 在 run snapshot 和 receipt 中被拒绝。
5. pstack import 记录 source digest、file digest、excludedPaths、externalDependencies 和 candidate mapping。
6. 外部依赖缺失时 Skill 进入 blocked/incompatible，而不是 active。
7. Skill trial → active 必须绑定 grader/comparator evidence。

### Scheduling

1. 空队列不会产生 scheduler hot loop。
2. schedule order 缺失会 bootstrap 一次并保持幂等。
3. 多 Professor delegation DAG 可以并行，不会被单一 order 限制。
4. stale generation、lease expired、unknown effect、provider unavailable、timeout 分别产生不同 envelope。
5. unknown effect 只能进入 reconcile/human action，不能自动重放。
6. 归档恢复后已完成 run、delegation 和 schedule 不会重复执行。

### Error envelope

1. Harness 未启动和 Harness 已启动后失败产生不同 category。
2. timeout、provider unavailable、permission denied、unknown effect、needs_reconcile 具有稳定 code 和 retryable 映射。
3. HTTP、CLI、async worker、MCP 返回同样的 envelope 字段。
4. token、credential、cookie、Vault reference、系统指令和隐藏推理不会出现在 message/detail/causeChain。
5. generation、requestId、runId、delegationId、receiptId 能从错误直接导航到原记录。

### Evaluation / Arena

1. grader 不能只检查字段存在，必须验证内容正确性。
2. comparator 看不到候选作者身份，输出稳定 rubric digest。
3. analyzer 能区分 always-pass、always-fail、skill-only-pass、high-variance。
4. arena candidate 之间隔离 worktree/fork。
5. graft 生成新 subject revision、patch digest、artifact digest 和新 review cycle。
6. Human Lock 下 judge/QA/expert 只能产生 advisory review，不能 accepted/published。

## 建议实施顺序

1. 先实现 ErrorEnvelope 和统一 redaction/mapping，接入 ProfessorRuntime、Harness、delegation、scheduler、HTTP。
2. 再实现 Skill load receipt，并把 run snapshot 与 mailbox/tool discovery 绑定。
3. 将 Performance benchmark、QA review、Skill review 统一到 Evaluation Artifact。
4. 基于 Expert meeting/fork 增加 Arena adapter。
5. 最后增加 plan/stage projection 和 context capsule，不改变现有 Professor DAG 拓扑。

## 证据边界

- 本报告来自指定的两个参考 commit 和当前工作树静态审计。
- 没有把参考仓库的实现宣称为 MAO 已实现功能。
- 没有修改 MAO 运行时代码，也没有新增运行时测试。

