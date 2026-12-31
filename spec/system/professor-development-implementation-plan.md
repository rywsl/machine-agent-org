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

| 领域 | 当前状态 | 必须补齐 |
|---|---|---|
| Principal 和 grant | 有领域校验，HTTP 仍有宽泛写入分支 | 所有同步、异步、worker 和 action 都使用 host 注入的 principal，调用方不能提交自由 capabilities |
| Store | additive 表和 sync/async provider 已存在，关键字段多数在 JSON payload | audit、receipt、幂等键、generation fencing、promotion proof 和结构化索引 |
| Runtime | run、snapshot、pause、resume、cancel 基础存在 | durable worker、lease、重启恢复、消息投递、订阅触发、取消和 executor 接线 |
| Skills | 版本 digest、hide、restore、trash 和 pstack importer 存在 | provenance 审批、版本表、回收站、依赖扫描、引用检查和运行时绑定 |
| 看板 | 图校验、suspend/todo 规则和 matcher 存在 | HTTP 状态机接线、事件游标、claim lease、过期回收和重启恢复 |
| Git | 多仓库、OAuth PKCE、token 和 grant 领域合同存在 | callback、Vault 绑定、provider API、private 创建、旧设置迁移和 receipt |
| Environment/Action | typed argv、tag 和权限合同存在，runtime 仍需接线 | worker、receipt、reconcile、promotion order、rollback 和 production approval |
| Meeting | fork、消息和 decision 领域函数存在 | 冻结真实状态、消息 fork 归属、批准 receipt 和 work item 授权 |
| Operator 晋升 | gate 独立存在，`OperatorSkills.publish()` 仍是旧检查 | `publish()` 强制调用 gate、持久 promotion proof、MCU 结构来源和输出证据 |
| 人工阻塞 | 既有 Operator/Foreman 信号 | 统一 `resource_required`、human action receipt 和 reconcile |
| UI | API 和部分路由存在 | 前端编排下的完整开发页面、只读生产视图、离线和空状态 |
| Archive | Professor/development 归档已接入 sync/async 业务系统和平台备份，固定 schema、canonical digest、secret 脱敏、project ID 重写与 rebind 清单已实现 | 将 promotion proof、perception structure、blocker、receipt 纳入后续 schema 版本，并补齐跨版本迁移、恢复后的 rebind task UI 与全量端到端验收 |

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
4. 从独立 trial 读取 output evidence、postcondition contract 和 trial receipt。
5. 重算 bundle、structure、binding、coverage、output 和 receipt digest。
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

### Phase 0  基线和迁移

盘点所有 sync、async、HTTP、worker、前端和备份入口。新增 proof、structure、blocker、receipt 表和索引，建立 revision CAS、foreign-key 检查和 outbox。退出条件是旧数据可读、迁移可回滚、`bun run docs:check` 通过。

### Phase 1  Principal 和双入口

移除宽泛 `canWrite`，所有 command 使用 host 注入 principal、scope 和 grant。production 写在领域层和 HTTP 层都拒绝。同步和异步错误码、审计和 receipt 一致。

### Phase 2  Professor runtime

接入 durable worker、run claim、lease、generation、取消、重启恢复、mailbox 和 message receipt。executor 由 host 注入，控制面不调用 LLM。退出条件是重启不重复领取，所有 run 有 terminal receipt 或明确 blocked 状态。

### Phase 3  Skills 和 pstack

导入固定目录，持久化 provenance、digest、manifest、依赖和排除项。实现个人、组、项目、平台 scope，immutable version，hide、restore、trash、usage 和依赖检查。导入内容必须经过 trial 或 review。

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

## 7. 验收测试

### 7.1 定向验收

- 验收：`backend/tests/professor-development-http.test.ts#todo work-item writes dispatch one durable Professor subscription claim`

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
- 后续新增 Operator promotion integration、Professor development end-to-end 和前端开发页验收。
新增集成测试必须证明直接调用 `OperatorSkills.publish()` 缺 proof 会拒绝，完整 proof 可以发布，结构 revision 改变、author context 改变、output postcondition 失败、unknown/resource 动作错误和 legacy inline source 都会拒绝。同步与异步入口必须得到同一 gate 结果。

### 7.2 完成定义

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




