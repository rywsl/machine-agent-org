# Professor 闭环实现计划

## 1. 目的与范围

本文件是 [Professor、项目研发编排与脚本晋升](professor-development.md) 的实施计划。它把已经冻结的角色哲学、pstack 参考边界、项目研发编排、Machine 资源阻塞、Operator 唯一脚本晋升和形式化验证拆成可执行的缺口、数据合同、API、状态机、阶段和验收门槛。

Professor 是常驻的开发与研究 Agent。它可以直接开发、研究、写代码、提交代码、维护文档和积累 skills，也可以直接与其他 Professor 联系或组建临时专家会议。Professor 默认获得平台和项目的大部分读取权限以及 development/test 写权限，不需要先向 Foreman 请求初始化权限。production 配置和生产数据始终只读。

Foreman 负责一次性判断、生产治理、人工阻塞、付款、登录、验证码、额度、外部 Git 授权和用户沟通。Operator 负责重复业务的 script-primary 执行。脚本的输入和输出都由 script 负责，Agent 只在后台维护、修复和升级 script。CrossDesk、浏览器、SaaS、开源项目、CLI、API 和代码仓库都使用这套统一 Machine 控制哲学。

## 2. 依赖

- 实现：`backend/src/professor-domain.ts#validateProfessorAgent`
- 实现：`backend/src/professor-runtime.ts#ProfessorRuntime`
- 实现：`backend/src/operator-promotion-gate.ts#evaluateScriptPromotion`
- 实现：`backend/src/professor-development-archive.ts#captureProfessorDevelopmentArchive`

### 2.1 已存在的领域合同

- `backend/src/professor-domain.ts#validateProfessorAgent`
- `backend/src/professor-domain.ts#resolveProfessorPrompt`
- `backend/src/professor-domain.ts#createProfessorRunSnapshot`
- `backend/src/professor-auth.ts#resolveProfessorAuthorization`
- `backend/src/professor-auth.ts#professorCapabilityAllowed`
- `backend/src/professor-skills.ts#validateProfessorSkill`
- `backend/src/professor-skills.ts#transitionProfessorSkillStatus`
- `backend/src/professor-skills.ts#hideProfessorSkill`
- `backend/src/pstack-importer.ts#importPstack`
- `backend/src/development-work-items.ts#validateDevelopmentWorkItemGraph`
- `backend/src/development-work-items.ts#matchesProfessorSubscription`
- `backend/src/project-repositories.ts#validateProjectRepository`
- `backend/src/project-repositories.ts#createGitOAuthPkceStart`
- `backend/src/development-environments.ts#createProjectEnvironments`
- `backend/src/mao-actions.ts#validateActionDefinition`
- `backend/src/mao-actions.ts#assertActionPermission`
- `backend/src/expert-meetings.ts#createProfessorStateFork`
- `backend/src/expert-meetings.ts#authorizeSuspendToTodo`
- `backend/src/operator-promotion-gate.ts#evaluateScriptPromotion`
- `backend/src/operator-promotion-gate.ts#assertPerceptionCompatible`
- `backend/src/professor-development-store.ts#professorDevelopmentRepository`
- `backend/src/professor-development-archive.ts#captureProfessorDevelopmentArchive`
- `backend/src/professor-development-archive.ts#restoreProfessorDevelopmentArchive`
- `backend/src/professor-development-archive.ts#captureProfessorDevelopmentArchiveSync`
- `backend/src/professor-development-archive.ts#restoreProfessorDevelopmentArchiveSync`

这些模块提供领域校验和部分 SQLite 持久化，但不能单独证明 HTTP、worker、前端、真实 provider 或生产执行已闭环。

- 实现：`backend/src/development-subscription-dispatcher.ts#professorSubscriptionDispatcher`

### 2.2 当前缺口基线

本计划以仓库提交 `3751825c` 为基线。该提交已经接入 Professor runtime worker 的同步和异步生命周期、订阅 todo 分发的幂等 claim 与 lease fencing、typed MAO Action 的 receipt 和 revision fencing、Git OAuth/token 路由、归档脱敏与项目 ID 重写，以及 Operator managed script 的唯一 promotion gate。下表中的“未闭环”表示仍缺跨入口、跨进程、恢复、真实 provider 或用户界面的证据，不能因为领域单测通过而标记完成。

| 领域 | 当前状态 | 必须补齐 |
|---|---|---|
| Principal 和 grant | 有领域校验，HTTP 仍有宽泛写入分支 | 所有同步、异步、worker 和 action 都使用 host 注入的 principal，调用方不能提交自由 capabilities |
| Store | additive 表和 sync/async provider 已存在，关键字段多数在 JSON payload | audit、receipt、幂等键、generation fencing、promotion proof 和结构化索引 |
| Runtime | run、snapshot、pause、resume、cancel 基础存在 | durable worker、lease、重启恢复、消息投递、订阅触发、取消和 executor 接线 |
| Skills | 版本 digest、hide、restore、trash、版本表、回收站记录、依赖记录和 pstack draft 导入已接入领域与 HTTP | 仍需补 review receipt 的强制审批、运行时 snapshot 的 skill binding、异步/重启导入 worker 和跨项目引用的统一 reference index |
| 看板 | 图校验、suspend/todo 规则和 matcher 存在 | HTTP 状态机接线、事件游标、claim lease、过期回收和重启恢复 |
| Git | 多仓库、OAuth PKCE、token 和 grant 领域合同存在 | callback、Vault 绑定、provider API、private 创建、旧设置迁移和 receipt |
| Environment/Action | typed argv、tag 和权限合同存在，runtime 仍需接线 | worker、receipt、reconcile、promotion order、rollback 和 production approval |
| Meeting | fork、消息和 decision 领域函数存在 | 冻结真实状态、消息 fork 归属、批准 receipt 和 work item 授权 |
| Operator 晋升 | gate 独立存在，`OperatorSkills.publish()` 仍是旧检查 | `publish()` 强制调用 gate、持久 promotion proof、MCU 结构来源和输出证据 |
| 人工阻塞 | 既有 Operator/Foreman 信号 | 统一 `resource_required`、human action receipt 和 reconcile |
| UI | API 和部分路由存在 | 前端编排下的完整开发页面、只读生产视图、离线和空状态 |
| Archive | Professor/development 归档使用 `mao.professor-development/2`，覆盖 promotion proof、perception structure、script binding、human blocker、audit、run claim、subscription delivery、Git provider session、MAO Action receipt、meeting message 和 rebind task。捕获使用 canonical digest 和递归 secret 脱敏，恢复重写 project ID、拒绝重放 run，并为每个外部凭据生成 durable pending rebind task | 前端 rebind task 操作、真实跨服务端到端恢复和后续 schema 版本迁移仍需在集成验收阶段完成。schema `/1` 已可验证 digest 后导入并按当前恢复规则升级 |

### 2.3 缺口登记册

缺口使用稳定编号，实施、测试、审计和发布记录都必须引用编号。每个缺口关闭时要保存代码提交、迁移版本、定向测试输出和仍未执行的外部验收。

| 编号 | 当前旁路或缺失证据 | 实现边界 | 关闭证据 |
|---|---|---|---|
| G-01 | `professor-development-http.ts` 的 legacy `/projects/:id/work-items` 写入仍可直接保存 payload，`status: todo` 可绕过 `transitionDevelopmentWorkItem` | legacy 与 canonical 路由统一调用一个 `DevelopmentWorkItemService`。服务先读取当前 revision，再执行图校验、状态机、actor scope、meeting/manual receipt 校验、审计和 outbox。请求体中的 `status` 只能作为期望值，不能强制状态 | sync/async 对同一 item 得到相同 revision、receipt 和错误码。直接提交 todo、旧 revision、越权 project 和缺少批准 receipt 的请求均拒绝 |
| G-02 | Expert meeting HTTP 接受调用方给出的 `professorId`、`forkDigest`，approve 只检查存在 fork | host 根据 principal 解析真实 Professor，冻结 prompt、skills、grant、effort、subagent、代码 revision 和 artifact digest。消息写入 `expert_meeting_messages`，带单调 sequence 和 fork 绑定。approve 必须校验 decision sequence、消息 receipt、批准 receipt、绑定 work item 和 expected revision | 伪造 professor、fork、消息顺序、批准对象和重复 approve 均拒绝。批准只把指定 work item 从 suspend 转为 todo |
| G-03 | `canWrite` 是宽泛角色判断，缺少统一 host principal、scope、grant、revision CAS 和审计事件 | 新增 `resolveProfessorHostPrincipal` 与 `assertDevelopmentCommand`，所有写命令由同一 command service 调用。production 只读在领域层、HTTP 层和 action runner 三层拒绝 | Professor 不能扩大 project、group 或 production scope。Foreman/Admin 的治理写入有 grant 和 audit receipt。同步、异步、内部 worker 共用同一授权结果 |
| G-04 | Professor worker 只有注入 `executor` 或 `resolveExecutor` 才运行，默认 HTTP 创建的 run 会停在 queued | 增加 host-owned Harness/ACP adapter。adapter 只接收 immutable run snapshot，使用独立 Professor owner/session namespace，返回结构化 output、artifact、blocker 或 unknown effect。控制面不得直接调用模型 API | 默认应用创建的 run 能被 worker 领取并产生 terminal receipt。进程重启、取消、过期 lease、重复 terminal 回执不重复执行 |
| G-05 | subscription claim 创建后没有统一 worker 绑定 Professor runtime，也没有完成、失败和唤醒回执 | 增加 `ProfessorClaimWorker`。它按 claim lease 读取 run snapshot，创建或复用 Professor run，保存 claim-to-run receipt，消费 terminal receipt，再原子更新 claim、work item、outbox 和 audit。内部领域状态变更必须写入同一 outbox，不依赖 HTTP 触发 | todo 事件、meeting approve 和人工 override 都能触发一次 claim。成功、失败、blocked、unknown 和过期重派都有可追溯链路，重启不重复领取 |
| G-06 | MAO Action output schema 尚未真正验证，artifact digest、rollback、promotion order 和 HTTP background execution 证据不足 | `ActionRunner` 在每个 step 校验 typed output schema，持久化 stdout/stderr artifact digest，不把原文 secret 写入 event。实现 queued/running/terminal/unknown 的 durable worker、cancel/drain、reconcile、rollback 和 environment tag order | output schema 错误进入 failed 或 schema_drift。unknown 必须有 reconcile receipt。development/test/production 的 tag 顺序和 Foreman approval 在 sync/async、重启和取消演练中保持一致 |
| G-07 | `OperatorSkills.publish()` 仍信任调用方提交的 outputContract、output.value 以及部分 proof 字段 | promotion service 从 durable trial 的 `accepted_output_contract`、`outputs`、真实 artifact、author run snapshot、MCU structure registry 和 script binding 重新构建 proof。调用方只能提交引用和 expected revision | 修改任何 proof 字段、结构 revision、author generation、output postcondition、trial receipt 或 head 后均拒绝。proof 可由独立 checker 重算，publication 只在 gate 通过后产生 |
| G-08 | `operator_perception_structures`、`operator_script_bindings`、blocker、receipt 相关 registry 和 HTTP 读取不完整 | 建立结构化 registry、版本索引和只读投影。每次 capture、binding、trial、promotion、resource blocker 和 reconcile 都写 receipt。结构漂移必须阻止 script publication | 结构 revision、binding digest、promotion proof 和 production publication 可由 ID 逐边导航。旧 revision 不能更新新代次 |
| G-09 | archive 缺少 audit、blocker、meeting message、MAO receipt、provider session、perception/binding 和 rebind task 的完整 schema | 扩展 archive schema version，定义每张表的 redaction、foreign-key 重写、canonical digest、restore order 和 rebind task 状态机。恢复只写元数据，不自动执行 run 或 provider callback | 归档不含 secret。恢复后旧 run 不重放，外部 Git、付款、登录和设备凭据生成明确的 pending rebind task，并可在 UI 完成、失败、撤销和重试 |
| G-10 | Git OAuth flow 主要在内存 `oauthFlows` 中，callback 缺 durable receipt、重启恢复和跨进程幂等。provider verify/create remote 仍是 stub | `git_provider_sessions` 持久化 state hash、PKCE verifier reference、expiry、callback receipt 和 provider identity。实现 GitHub/GitLab adapter、verify、默认 private create、旧 token identity 迁移和 Foreman grant | callback 重放返回原 receipt。重启后仍可完成或过期。创建仓库返回 provider receipt、remote ID、default private 设置和审计记录，secret 只保存在 Vault reference |
| G-11 | DevelopmentPage 只展示部分 Professor、skills、subscriptions，缺 groups、prompt revisions、meetings、Action receipt/reconcile、promotion proof、audit、blocker 和 rebind task | 前端编排页按 project 聚合后端投影，所有卡片显示稳定 ID、revision、digest、receipt 和状态。生产配置与数据为只读，offline、empty、blocked、unknown、pending 和 stale 明确区分 | `frontend/dist` 由 served build 验证。sync/async 数据一致，桌面和普通浏览器布局均可导航到看板、仓库、环境、Professor、会议、证明、回执和审计 |
| G-12 | 全链路缺少形式化的异常覆盖证明与可保存 proof artifact | 定义异常全集、动作集合、责任人、重试条件、终态和 receipt 要求。proof checker 检查穷举、互斥、未知落点、output contract、结构绑定、责任归属和 generation fencing。Lean 或等价 checker 作为可选加强层，基础 checker 必须在生产 gate 中运行 | 缺一类异常、错误动作、无责任人、无验证用例或 proof digest 漂移均进入 blocked，不能发布。proof artifact 与 scriptVersion、boundaryRevision、author run 和 trial receipt 绑定 |

### 2.4 当前集成状态

以下状态是在提交 `d015ed62` 之后、完成本计划新增定向验收前记录的。`closed-code` 表示实现和本地定向测试已闭合，仍需按 Phase 12 保存发布证据。`external-pending` 只用于需要真实第三方凭据或在线环境的验收。

| 缺口 | 状态 | 已落地实现 | 仍需的发布证据 |
|---|---|---|---|
| G-01 | closed-code | legacy/canonical work-item command、状态机、项目范围和 revision CAS 共用收口 | sync/async 跨进程回放记录 |
| G-02 | closed-code | host Professor fork、消息 sequence、decision receipt、绑定 work item 批准和重复批准幂等 | 多表事务故障注入记录 |
| G-03 | closed-code | host body sanitizer、Professor scope、production 三层只读和 worker principal | 真实多 principal 部署验收 |
| G-04 | closed-code | Host Harness/ACP adapter、同步/异步 worker、恢复和 terminal receipt | 真实 Harness/ACP 进程重启演练 |
| G-05 | closed-code | `ProfessorClaimWorker` 将 claim 绑定 runtime run，保存 claim-to-run delivery，处理 completed/failed/blocked/unknown 并接入 sync/async recovery | 真实跨进程 lease 过期演练 |
| G-06 | partial | typed Action、unknown reconcile、revision fencing 和环境顺序已在领域与 HTTP 接入 | stdout/stderr artifact、rollback 和 background worker 完整演练 |
| G-07 | closed-code | promotion 从 durable trial 重建 output contract、output 和 receipt，拒绝 forged proof | 生产 trial 数据回放 |
| G-08 | partial | perception/binding/promotion 表和投影已接入 | MCU 实机 structure capture 与漂移回放 |
| G-09 | closed-code | archive v2、secret redaction、旧 schema restore 和 durable rebind task | 备份介质恢复演练 |
| G-10 | partial | OAuth session、token identity、provider receipt 和 GitHub/GitLab fetch adapter 已接入 | 真实 GitHub/GitLab OAuth、创建仓库和 provider reconcile |
| G-11 | partial | 开发看板覆盖 groups、prompts、skills、meetings、proofs、blockers、rebind 和 audit | served dist、浏览器移动详情和离线状态验收 |
| G-12 | partial | 异常覆盖字段、promotion checker 和 generation fencing 已接入 | 全异常全集的独立 proof artifact 与反例演练 |

## 3. 接口

### 3.1 角色约束

| 角色 | 可做 | 不可做 |
|---|---|---|
| Foreman | 单次 CrossDesk MCP、生产治理、外部 Git、人工资源和用户沟通 | 把重复任务留在每次重新推理的 LLM 路径 |
| Operator | 执行已晋升、已绑定、未漂移的 managed script | 绕过 gate、伪造 author context 或临时调用 LLM 完成重复任务 |
| Professor | 读取大部分 MAO/项目/生产状态，写代码、文档、skills、development/test，调整 effort 和 subagent，联系其他 Professor | 写 production 配置或数据，访问未授权外部 Git，伪造 Foreman grant |
| Agent author | 在后台维护 Operator script，生成异常覆盖和修复候选 | 直接作为 production actor |
| User | 付款、登录、扫码、验证码、授权和确认人工阻塞 | 绕过 MAO receipt 直接改变生产状态 |

Professor 的默认高权限由 host 根据 Professor ID、scope、project 和 group 计算。请求体中的 capabilities、productionWrite、author 或 grant 字段一律忽略或拒绝。Professor 对 production 只有结构化只读投影。

### 3.2 状态机

- Professor 由 `provisioned → active → paused → active → disabled → retired` 组成，终态不可重启。
- Skill 由 `draft → trial → active → hidden/trash → restored/retired` 组成。内容变更必须生成新版本。
- Work item 由 `suspend → todo → claimed → in_progress → review → done` 组成。`suspend → todo` 只接受 approved meeting receipt 或有原因的人工 override。
- Action run 由 `queued → running → succeeded/failed/unknown/cancelled` 组成。`unknown` 必须 reconcile，不可直接改成 succeeded。
- Expert meeting 由 `draft → active → deliberating → decision_pending → approved/rejected → archived` 组成。批准只授权绑定的 work item。
- Script candidate 由 `draft → trial → gate_pending → promoted` 或 `rejected/blocked/schema_drift` 组成。只有 promoted 才能产生 production publication。

所有转换都要求 expected revision 或 generation。旧代次回执不能更新新代次。

## 4. 数据格式

### 4.1 必须存在的持久化对象

现有 additive 表继续使用，并新增或补齐以下表。关键字段不得只保存在不可查询的 payload 中。

- `professor_audit_events`，保存 actor、action、target、beforeRevision、afterRevision、receiptId 和 digest
- `professor_skill_versions` 与 `professor_skill_trash`，保存不可变内容、来源 provenance、回收和恢复回执
- `professor_run_claims`，保存 run generation、leaseToken、workerId、leaseUntil 和 terminalReceipt
- `development_subscription_deliveries`，保存 eventId、claimKey、attempt、status 和 lease
- `git_provider_sessions`，保存 provider、remote、stateHash、cookieHash、verifierRef、expiry 和 callbackReceipt
- `mao_action_receipts`，保存 step、attempt、effectState、outputDigest、errorClass 和 reconcileReceipt
- `expert_meeting_messages`，保存 meetingId、forkId、senderId、sequence、bodyDigest 和 receipt
- `operator_perception_structures`，保存 machineId、sourceGeneration、schemaVersion、structureRevisionId、structureDigest、labels 和 captureReceipt
- `operator_script_bindings`，保存 scriptVersionId、entry、structureRevisionId、compatibilityDigest、verifiedBy 和 verifiedAt
- `operator_skill_promotion_proofs`，保存 boundaryRevision、authorContextDigest、coverageDigest、perceptionBindingDigest、structureDigest、outputContractDigest、outputEvidenceDigest、trialReceiptDigest、gateDecisionDigest 和 decision
- `human_action_blockers`，保存 businessId、projectId、machineId、runId、attempt、resourceKind、messageDigest、state、foremanReceipt 和 userReceipt

每个对象都有稳定 ID、revision、createdAt、updatedAt 和 canonical digest。跨服务关系使用显式 ID，不能依赖时间窗口、相邻序号或哈希推断。

### 4.2 API 统一要求

同步 `/api/v1` 和异步 `/api/async` 暴露同一资源、权限、状态码和错误码。异步可以额外返回 operationId，但最终实体、revision、receipt 和 error code 必须一致。

- Professor API 提供创建、状态、effort、prompt、run、message 和 group 操作。Professor 只能更新自己，Foreman/Admin 才能改治理字段。
- Project API 提供 Epic、Feature、User Story、Task、Sub-task、repository、environment、Action、subscription 和审计查询。
- Skill API 提供版本创建、trial、activate、hide、restore、trash 和 usage。个人屏蔽是 binding 属性，共享 skill 本体不能被个人删除。
- Git API 提供 OAuth2 PKCE、token 兼容、verify、request-external-access 和 create-private-remote。secret 只保存 Vault reference。
- Environment/Action API 必须经过领域 validator 和 runtime。production run 需要 Foreman approval 和 bound Operator。
- Meeting API 必须从 host 读取参与者当前 snapshot，不能接受调用方直接上传完整 fork 状态。
- `POST /operator/skills/:versionId/promote` 仅作为显式审核端点，内部必须调用唯一的 `OperatorSkills.publish` service。

### 4.3 唯一晋升服务

`OperatorSkills.publish(scope, versionId, targetSystemId, promotionContext)` 执行以下固定步骤。

1. 重新读取 active head、bundle、source lineage 和 promoted trial。
2. 从 MCU 权威存储读取当前 structure revision，拒绝请求体提供的 current structure。
3. 从脚本作者 Agent 的 immutable run snapshot 读取 author context 和 exception coverage。
4. 从独立 trial 的 `unit_runs` 与 trial receipt 读取 output evidence、accepted output contract、durable outputs 和 production receipt。请求体中的 output contract、output value、evidence digest 和 trial passed 标志一律不作为权威输入。
5. 从上述 durable 字段重建 postcondition contract 与 output value，再重算 bundle、structure、binding、coverage、output 和 receipt digest。伪造或替换 promotion envelope 中的 output 字段不能改变 gate 结果。
6. 调用 `evaluateScriptPromotion`，把 decision、reasons、checks 和 digest 写入 `operator_skill_promotion_proofs`。
7. 只有 `promoted=true` 且 target system、unit、boundary revision 和 head 仍匹配时，才写 `operator_skill_publications`。
8. 写入 production publication receipt。并发 head、structure 或 author generation 变化返回冲突，不产生半成功。

`unknown_effect` 必须 reconcile 或 Foreman，`resource_required` 必须 Foreman，`schema_drift` 直接阻断。legacy inline source 只能兼容读取，不能创建 publication。

## 5. 行为

### 5.1 人工资源路径

CrossDesk、浏览器、SaaS、Action、Git、Professor 和 Operator 都把付款、登录、验证码、授权、额度和设备配置表示为 `resource_required`。Machine 产生结构化 blocker，Foreman 将可执行说明传给用户。用户操作后写入绑定 business、project、machine、run、attempt 和 blocker ID 的 human action receipt。系统先 reconcile 外部效果，再恢复原 generation。重复 receipt 只返回已有结果，不重放写操作。

### 5.2 异常覆盖证明

脚本 author Agent 必须生成 machine、application、schema、resource 和 unknown effect 五类覆盖。每条记录包含触发条件、处理动作、终态、责任人、可重试条件、receipt 要求和验证用例。覆盖证明绑定 `boundaryRevision`、`scriptVersionId`、author context 和 bundle digest。

晋升检查必须证明以下性质。

- 每个异常类别有唯一动作，动作属于该类别允许集合。
- 未匹配输入落入 `unknown_effect`，不能默认成功。
- `resource_required`、`schema_drift` 和 `unknown_effect` 不能被标成业务成功。
- 所有成功输出满足 output contract，evidence digest 可追溯到 trial receipt。
- script binding、trial 和 production 使用同一 MCU structure revision。
- production 责任人为 Operator，修复责任人为 author Agent 或 Foreman，责任不能互换。

MRL 负责责任人、备用责任人、lease、generation、unknown effect 和有限下一步证明。需要更强证明时用 Lean 或同等 proof checker。证明失败只能进入 `suspend`、`blocked` 或 `needs_reconcile`。

### 5.3 pstack 参考边界

唯一参考目录是 `D:\Desktop\pstack-reference\pstack`。应吸收 `poteto-mode` 的常驻工作循环、playbook、暂停恢复、过夜运行、工作树审计和验证优先顺序，`agents` 的角色声明，`skills` 的模块化版本和 verification skill 方法，`automations` 的事件触发和幂等领取，以及 formal verification skill 对不变量、反例、证明义务和证明产物的组织方式。

不得复制 Cursor 专属协议、外部模型调用、只适用于本地工作树的路径假设、没有 receipt 的命令执行或没有机器证据的自然语言验证。导入器必须记录原始路径、文件 digest、manifest 版本、排除项和外部依赖。导入 skill 先进入 draft 或 trial，不能因来源是 pstack 就自动激活。

## 6. 错误

每阶段都要先更新规格和测试映射，再提交代码和定向测试。阶段未满足退出条件时不得宣称闭环完成。

### 6.1 统一 command 执行骨架

所有写入命令，无论来自同步 HTTP、异步 HTTP、Professor worker、订阅 worker、Action worker 还是前端操作，都遵循同一顺序。实现时禁止在路由中复制其中任一步骤。

1. Host 根据认证上下文解析 principal、Professor ID、project scope、group scope、grant、production read-only 标志和当前 generation。
2. Command service 读取目标实体和 expected revision。请求体中的 actor、capabilities、grant、fork、perception structure 和 output proof 只作为引用，不能覆盖 host 事实。
3. 领域校验器检查状态机、项目层级、环境权限、资源绑定、幂等键和 revision CAS。
4. 在同一事务中写入实体、receipt、audit event 和 outbox event。外部副作用只记录 queued intent，不在事务内假定成功。
5. worker 领取 outbox 或 run claim 时使用 lease token 和 generation。执行完成后用 token 和 expected revision 提交 terminal receipt。
6. 发生 `resource_required`、`unknown_effect` 或 provider 断开时保留原状态，创建 blocker 或 reconcile task，禁止自动把结果改成成功。
7. response projector 根据 durable 状态返回实体、revision、receipt、next action 和错误码。异步入口额外返回 operationId，但不得改变领域结果。

### 6.2 关键表与索引实施细节

新增表应采用 additive migration。SQLite 与异步数据库必须使用同一逻辑 schema version，并在启动时执行索引和 foreign-key 检查。以下字段是最小可查询合同，其他扩展字段可以放在受 digest 保护的 payload 中。

| 表 | 最小字段 | 必须索引或唯一约束 |
|---|---|---|
| `professor_audit_events` | `id`, `actor_kind`, `actor_id`, `action`, `target_kind`, `target_id`, `before_revision`, `after_revision`, `receipt_id`, `digest`, `created_at` | `(target_kind,target_id,created_at)`, `(receipt_id)`, `(actor_id,created_at)` |
| `professor_run_claims` | `run_id`, `generation`, `lease_token`, `worker_id`, `lease_until`, `status`, `terminal_receipt_id` | unique `(run_id,generation)`, active lease lookup `(status,lease_until)` |
| `development_subscription_deliveries` | `claim_key`, `subscription_id`, `work_item_id`, `event_id`, `attempt`, `status`, `lease_token`, `lease_until`, `run_id`, `receipt_id` | unique `claim_key`, `(status,lease_until)`, `(work_item_id,subscription_id)` |
| `expert_meeting_messages` | `id`, `meeting_id`, `fork_id`, `author_professor_id`, `sequence`, `body_digest`, `receipt_id`, `created_at` | unique `(meeting_id,sequence)`, `(meeting_id,fork_id)` |
| `mao_action_receipts` | `id`, `run_id`, `step`, `attempt`, `effect_state`, `output_digest`, `artifact_digest`, `error_class`, `reconcile_receipt_id` | unique `(run_id,step,attempt)`, `(effect_state,created_at)` |
| `git_provider_sessions` | `id`, `provider`, `remote`, `state_hash`, `verifier_ref`, `expires_at`, `callback_receipt_id`, `status` | unique `state_hash`, `(status,expires_at)` |
| `human_action_blockers` | `id`, `business_id`, `project_id`, `machine_id`, `run_id`, `attempt`, `resource_kind`, `message_digest`, `state`, `foreman_receipt_id`, `user_receipt_id` | `(state,created_at)`, `(run_id,attempt)`, `(project_id,state)` |
| `operator_perception_structures` | `id`, `machine_id`, `source_generation`, `schema_version`, `structure_revision_id`, `structure_digest`, `capture_receipt_id` | unique `(machine_id,source_generation,structure_revision_id)`, `(machine_id,structure_revision_id)` |
| `operator_script_bindings` | `id`, `script_version_id`, `entry`, `structure_revision_id`, `compatibility_digest`, `verified_by`, `verified_at` | unique `(script_version_id,structure_revision_id)`, `(entry,structure_revision_id)` |
| `operator_skill_promotion_proofs` | existing proof fields plus `checker_version`, `source_trial_id`, `recomputed_at`, `decision_receipt_id` | unique `(script_version_id,target_system_id,boundary_revision)`, `(decision,created_at)` |

Migrations must expose a dry-run report, a rollback marker and a post-migration digest. A failed migration blocks startup of the affected development worker while read-only project inspection remains available.

### 6.3 Professor runtime 与 claim worker 合同

`ProfessorExecutor` is a host-owned adapter with the following logical input and output. The concrete Harness or ACP implementation can vary by deployment, but it must not call an LLM from the control plane.

```ts
type ProfessorExecutionInput = {
  runId: string;
  generation: number;
  owner: { professorId: string; sessionNamespace: string };
  snapshotDigest: string;
  task: unknown;
  cancellation: AbortSignal;
};

type ProfessorExecutionResult =
  | { kind: "completed"; output: unknown; outputDigest: string; artifacts: string[] }
  | { kind: "blocked"; blockerId: string; reason: string }
  | { kind: "unknown"; effectId: string; evidenceDigest: string };
```

The worker must claim the run before adapter invocation, renew the lease while the adapter is alive, and commit only when `runId`, `generation` and `leaseToken` still match. A terminal receipt is written before the lease is released. Recovery changes a stale running row to a new generation and records the prior generation as `recovered`, never as a second active execution.

`ProfessorClaimWorker` uses the same contract for subscription claims. Its state transitions are `pending → leased → dispatched → completed`, with `failed`, `blocked`, `unknown` and `expired` side states. The worker stores `claim_to_run`, `run_to_terminal_receipt` and `claim_to_work_item` links. A claim may be retried only after an expired lease or an explicit reconcile result.

### 6.4 Work item and meeting HTTP closure

The legacy and canonical routes must call the same service methods.

| Operation | Canonical command | Required input | Forbidden caller input |
|---|---|---|---|
| create work item | `createDevelopmentWorkItem` | project, parent, type, title, labels, expected parent revision | `status=todo`, arbitrary creator identity, direct claim |
| transition status | `transitionDevelopmentWorkItem` | item ID, target status, expected revision, meeting/manual receipt reference | direct status mutation, missing reason for override |
| create meeting | `createExpertMeeting` | project, work item, proposer Professor ID resolved by host, participant IDs | caller-supplied fork digest or grant |
| post message | `appendExpertMeetingMessage` | meeting ID, body, expected sequence | caller-supplied author fork, sequence overwrite |
| approve meeting | `approveExpertMeeting` | meeting ID, expected meeting revision, work item ID, rationale | approving unbound item, approving without decision sequence |

The approve command must create an approval receipt and the work-item transition in one transaction. If either write fails, neither status nor meeting decision changes.

### 6.5 Action and provider recovery drills

Each Action and Git provider integration needs a deterministic failure fixture in addition to its happy path.

- Action process exits after external side effect and before receipt. Expected result is `unknown`, followed by reconcile before retry.
- Action output violates schema. Expected result is `schema_drift` or `failed`, with no promotion.
- Action cancellation arrives during drain. Expected result is a terminal cancelled receipt or unknown if effect status cannot be proven.
- OAuth callback is replayed after restart. Expected result is the original callback receipt with no second token exchange.
- Provider create-remote succeeds but response is lost. Expected result is provider reconcile by idempotency key before another create attempt.
- Vault reference is revoked during a run. Expected result is blocked with a human or Foreman action task, not credential text in the event stream.

Each drill must run against sync HTTP, async HTTP, direct worker invocation and a restart boundary. The saved evidence includes request ID, durable row IDs, receipt digests, generation changes and final state.

### Phase 0  基线和迁移

盘点所有 sync、async、HTTP、worker、前端和备份入口。新增 proof、structure、blocker、receipt 表和索引，建立 revision CAS、foreign-key 检查和 outbox。退出条件是旧数据可读、迁移可回滚、`bun run docs:check` 通过。

### Phase 1  Principal 和双入口

移除宽泛 `canWrite`，所有 command 使用 host 注入 principal、scope 和 grant。production 写在领域层和 HTTP 层都拒绝。同步和异步错误码、审计和 receipt 一致。

### Phase 2  Professor runtime

接入 durable worker、run claim、lease、generation、取消、重启恢复、mailbox 和 message receipt。executor 由 host 注入，控制面不调用 LLM。退出条件是重启不重复领取，所有 run 有 terminal receipt 或明确 blocked 状态。

### Phase 3  Skills 和 pstack

导入固定目录 `D:\Desktop\pstack-reference\pstack`，持久化 provenance、digest、manifest、依赖和排除项。当前实现已经提供 `POST /professor-skills/import-pstack`，每个候选 skill 以 `draft` 创建，并写入 `professor_skill_versions` 与 `professor_skill_dependencies`，不会因为来源是 pstack 自动激活。个人、组、项目、平台 scope 使用同一 immutable version 合同，个人 binding 通过 hide/restore 控制可见性，个人拥有的 skill 才能 trash。

本阶段剩余工作必须沿以下顺序完成。先从 `professor_skill_reviews` 写入 reviewer、version、decision 和 receipt，再允许 `trial → active`。随后建立统一 reference index，把 active binding、运行 snapshot、专家会议 fork 和项目订阅作为引用，引用存在时拒绝 trash 或返回 `PROFESSOR_SKILL_REFERENCES_ACTIVE`。最后由 Professor runtime 在创建 immutable run snapshot 时记录 skill version IDs 和 provenance digests，确保重启、恢复和 expert meeting fork 使用同一版本。同步与异步导入必须共享 importer、幂等 sourceDigest 和 terminal receipt。

### Phase 4  看板和订阅

实现 Epic 到 Sub-task 图校验、suspend/todo 状态机、subscription matcher、delivery 幂等、claim lease、过期回收和恢复。Professor 产出默认 suspend，批准或人工 override 才能重新投递。

### Phase 5  Git 多仓库

接入 GitHub/GitLab OAuth2 PKCE、token 兼容、provider callback、Vault reference、remote verify、private 创建和 Foreman grant。迁移旧设置并保留 identity binding。新外部仓库访问必须有 action receipt。

### Phase 6  Environment 和 MAO Action

创建 development、可选 test、production 并绑定 MAO tag。Action 只接受 typed argv 和 allowlist step。接入 worker、receipt、unknown reconcile、promotion order、rollback 和 production approval。

### Phase 7  专家会议

冻结 proposer 和 participant 的 prompt、skills、grant、effort、subagent、代码 revision 和 artifact digest。每条消息绑定 fork。批准 receipt 只授权指定 work item 从 suspend 到 todo。

### Phase 8  MCU 到 script 晋升

接入 perception structure registry、binding、trial evidence、exception coverage 和 promotion proof。把 `OperatorSkills.publish()` 改成唯一 gate，补齐结构漂移、作者不匹配、覆盖缺失、输出失败、trial 缺失、并发修改和 legacy source 拒绝测试。

### Phase 9  人工阻塞

将所有 Machine 的资源阻塞映射到 `human_action_blockers`。Foreman 向用户传递付款、登录、扫码、验证码和授权说明，收到 receipt 后 reconcile 并恢复 generation。

### Phase 10  前端开发页

在前端编排下新增开发页面，展示看板、仓库、多环境、Action、Professor/组、提示词、skill registry、订阅、专家会议、晋升证明和审计时间线。生产只读，离线、空、blocked、unknown 和 pending 状态明确显示。验证 served dist。

### Phase 11  归档和全量验收

扩展 archive schema 覆盖新表和 proof。恢复只写元数据，不含 secret，不自动执行 run，生成 credential rebind task，重建索引和 generation。运行 sync、async、HTTP、worker、前端和外部 provider 验收矩阵。

### Phase 12  交付编排和回归证据

Phase 12 是发布阶段，不增加新的产品功能。它负责在全部实现阶段完成后闭合证据链。

1. Run `bun run docs:check` after every specification or test-map change.
2. Run focused backend suites for the phase and save their output under the phase evidence directory.
3. Run `bun run check:web` and the frontend DevelopmentPage tests. Build the served frontend and verify the served `frontend/dist` against the same source revision.
4. Run `bun run verify:bun`. If a named existing flaky test fails, rerun that file in isolation, record the failure classification and do not call the full suite green unless the full command passes.
5. Run restart, cancel, provider, archive restore and unknown-effect drills. These are required evidence, not optional smoke tests.
6. Review `git status`, restore unrelated generated artifacts, commit each phase with a Conventional Commit title and push the complete series only after the final validation succeeds.

The release record must list every G-01 through G-12 result as `closed`, `blocked` or `external-pending`. A result of `external-pending` is allowed only for explicitly unavailable CrossDesk, provider, Lean or production infrastructure and must include the exact missing prerequisite and a replay command.

## 7. 验收测试

### 7.1 定向验收


- 验收：`backend/tests/professor-domain.test.ts#creates immutable run snapshots and detects drift`
- 验收：`backend/tests/professor-auth.test.ts#narrows Professor grants to the principal scope`
- 验收：`backend/tests/professor-skills.test.ts#Professor skill versions are immutable and digest-bound`
- 验收：`backend/tests/development-work-items.test.ts#new Professor work is suspend and suspend to todo requires review or manual override`
- 验收：`backend/tests/project-repositories.test.ts#GitHub OAuth PKCE state, cookie and expiry are validated`
- 验收：`backend/tests/development-environments-actions.test.ts#MAO Action definitions require typed argv and reject shell execution`
- 验收：`backend/tests/expert-meetings.test.ts#freeze the proposer state and expose a stable digest`
- 验收：`backend/tests/operator-promotion-gate.test.ts#script promotion requires author-bound coverage, immutable bundle, MCU binding, output proof and trial receipt`


- `backend/tests/professor-domain.test.ts`
- `backend/tests/professor-auth.test.ts`
- `backend/tests/professor-auth-routes.test.ts`
- `backend/tests/professor-skills.test.ts`
- `backend/tests/professor-runtime.test.ts`
- `backend/tests/development-work-items.test.ts`
- `backend/tests/development-subscriptions.test.ts`
- `backend/tests/project-repositories.test.ts`
- `backend/tests/development-environments-actions.test.ts`
- `backend/tests/expert-meetings.test.ts`
- `backend/tests/operator-promotion-gate.test.ts`
- `backend/tests/operator-skills.test.ts`
- `backend/tests/professor-development-http.test.ts`
- 验收：`backend/tests/professor-development-store.test.ts#development archive redacts credentials, validates its digest and remaps project IDs`
- 验收：`backend/tests/professor-development-store.test.ts#async archive capture and restore share the same contract`
- 验收：`backend/tests/professor-development-store.test.ts#archive v2 captures operational proof tables and creates durable rebind tasks`
- 验收：`backend/tests/professor-development-store.test.ts#archive v1 remains importable and is upgraded during restore`
- 后续新增 Operator promotion integration、Professor development end-to-end 和前端开发页验收。
新增集成测试必须证明直接调用 `OperatorSkills.publish()` 缺 proof 会拒绝，完整 proof 可以发布，结构 revision 改变、author context 改变、output postcondition 失败、unknown/resource 动作错误和 legacy inline source 都会拒绝。同步与异步入口必须得到同一 gate 结果。

### 7.2 缺口到验收矩阵

下表是实现阶段必须新增或扩展的测试族。测试名称可以按仓库现有命名调整，但每个缺口都必须保留对应的可执行证据，不得只写静态断言。

| 缺口 | 测试族 | 最小场景 |
|---|---|---|
| G-01 | `professor-development-http.test.ts`, `development-work-items.test.ts` | legacy/canonical 同语义、todo 绕过拒绝、manual/meeting receipt、revision CAS、sync/async parity |
| G-02 | `expert-meetings.test.ts`, `professor-development-http.test.ts` | host snapshot、伪造 fork 拒绝、消息 sequence、重复 approve、绑定 work item 原子转换 |
| G-03 | `professor-auth-routes.test.ts`, `professor-development-http.test.ts` | project/group scope、production write 三层拒绝、worker principal、audit receipt |
| G-04 | `professor-runtime.test.ts`, `professor-runtime-http-integration.test.ts` | 默认 Harness adapter、独立 session namespace、重启恢复、取消、terminal receipt 幂等 |
| G-05 | `development-subscriptions.test.ts`, `professor-claim-worker.test.ts` | outbox 触发、claim-to-run receipt、完成/失败/blocked/unknown、lease 过期重派 |
| G-06 | `development-environments-actions.test.ts`, `mao-action-runtime.test.ts` | output schema、artifact digest、unknown reconcile、rollback、tag order、cancel/drain |
| G-07 | `operator-skills.test.ts`, `operator-promotion-integration.test.ts` | 独立重算 proof、篡改 output/author/trial/structure 拒绝、publication 原子性 |
| G-08 | `operator-perception-registry.test.ts`, `operator-promotion-integration.test.ts` | structure capture、binding digest、结构漂移、HTTP receipt 查询 |
| G-09 | `professor-development-store.test.ts`, `professor-archive-rebind.test.ts` | 新表归档、secret redaction、ID remap、restore order、rebind task 状态机 |
| G-10 | `project-repositories.test.ts`, `git-provider-integration.test.ts` | callback 重放、重启、verify、private create、provider reconcile、Vault revoke |
| G-11 | `development-page.test.tsx`, `development-page-browser.test.tsx` | 完整聚合投影、生产只读、offline/empty/blocked/unknown/pending、served dist |
| G-12 | `operator-promotion-proof.test.ts`, `formalization-fixtures.test.ts` | 异常全集穷举、未知落点、责任归属、output contract、generation fencing、proof digest |

每个测试族都应同时覆盖正常路径和至少一个中断点。涉及外部系统的场景使用可重放 fake provider 或记录型 fixture，并明确标注未执行的真实 provider 验收。

### 7.3 完成定义

只有同时满足以下条件才算闭环完成。

- 每个实现引用指向真实声明，测试映射指向真实可执行用例。
- sync 和 async 入口提供等价权限、状态机、错误码、审计和 receipt。
- 重启、取消、并发修改、provider 失联、unknown effect、resource required、schema drift 和凭据撤销演练通过。
- `OperatorSkills.publish()` 是唯一 production promotion 入口，promotion proof 可独立重算。
- Professor 默认高权限可用，但 production write、未授权外部 Git 和越权项目写入均拒绝。
- 重复任务保持 script-primary，Agent 只在后台维护或处理异常。
- pstack 导入有 provenance 和 review，个人 skill 可隐藏、回收和恢复，共享 skill 不可被个人删除。
- 看板、仓库、环境、Action、会议和审计可从项目页面互相导航，并显示稳定 ID、revision、digest 和 receipt。
- 归档不含 secret，恢复要求重新绑定外部凭据，旧 run 不会重复执行。
- 定向测试、`bun run docs:check`、`bun run verify:bun`、served dist 验收和所需外部验收均有可保存结果。

未满足任一项时，系统状态必须标记为 `partial` 或 `blocked`，不能用领域单元测试通过替代生产闭环证明。

## 8. 错误示范与正确示范

错误做法是把领域模块存在、路由返回 202、skill 已保存或单次 trial 通过当成生产闭环。正确做法是从输入、权限、状态转换、持久化、worker、receipt、审计、前端投影到恢复流程逐边验证。

错误做法是让 Professor 直接写 production、让 Operator 在重复任务中每次调用 LLM、让调用方提交 author context 或 current perception structure、让 unknown effect 自动重试、让资源不足在 Machine 内部吞掉。正确做法是保留责任路径，失败时停在 blocked 或 needs_reconcile，并由 Foreman 和用户完成有 receipt 的人工动作。

## 9. 风险与注意事项

新表必须使用 additive migration，保留旧字段兼容读取。同步和异步数据库都要执行同一 schema 版本和索引升级。备份不得包含 Git secret、OAuth cookie、token、密码或私钥，只保留 Vault reference、binding、metadata、proof、receipt 和 rebind 清单。

实现按阶段提交，提交标题使用 Conventional Commits。每个阶段先运行定向测试和 `bun run docs:check`，完成所有阶段后运行 `bun run verify:bun`。构建若修改 `frontend/dist`，必须检查并恢复不属于交付范围的生成文件。真实 Git provider、浏览器、CrossDesk、Lean、容器和在线模型属于独立外部验收，未运行时不能宣称对应环境已闭环。

Professor 的高权限是产品决策，生产只读是安全不变量，Operator script-primary 是运行时不变量，唯一晋升门和异常覆盖证明是生产准入不变量。任何实现冲突都必须回到这些不变量修正，而不是通过放宽测试或增加旁路解决。




