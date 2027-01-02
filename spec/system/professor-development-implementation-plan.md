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

### 2.2 历史缺口基线

本计划以仓库提交 `3751825c` 为历史基线。该提交已经接入 Professor runtime worker 的同步和异步生命周期、订阅 todo 分发的幂等 claim 与 lease fencing、typed MAO Action 的 receipt 和 revision fencing、Git OAuth/token 路由、归档脱敏与项目 ID 重写，以及 Operator managed script 的唯一 promotion gate。下表记录当时的未闭环状态，仅用于解释缺口登记册的来源，不能作为当前实现状态。阶段实现见第 2.4 节，验收证据见第 2.5 节，当前实现入口和复验映射见第 2.6 节及第 7 节。

| 领域 | 当前状态 | 必须补齐 |
|---|---|---|
| Principal 和 grant | 有领域校验，HTTP 仍有宽泛写入分支 | 所有同步、异步、worker 和 action 都使用 host 注入的 principal，调用方不能提交自由 capabilities |
| Store | additive 表和 sync/async provider 已存在，关键字段多数在 JSON payload | audit、receipt、幂等键、generation fencing、promotion proof 和结构化索引 |
| Runtime | run、snapshot、pause、resume、cancel 基础存在 | durable worker、lease、重启恢复、消息投递、订阅触发、取消和 executor 接线 |
| Skills | 版本 digest、hide、restore、trash、版本表、回收站记录、依赖记录和 pstack draft 导入已接入领域与 HTTP | 仍需补 review receipt 的强制审批、运行时 snapshot 的 skill binding、异步/重启导入 worker 和跨项目引用的统一 reference index |
| 看板 | 图校验、suspend/todo 规则和 matcher 存在 | HTTP 状态机接线、事件游标、claim lease、过期回收和重启恢复 |
| Git | 多仓库、OAuth PKCE、token、grant、provider API、private 创建和 receipt 已接入 | 真实第三方 OAuth、create-remote 和在线 reconcile 仍需外部凭据验收 |
| Environment/Action | typed argv、tag 和权限合同存在，runtime 仍需接线 | worker、receipt、reconcile、promotion order、rollback 和 production approval |
| Meeting | fork、消息和 decision 领域函数存在 | 冻结真实状态、消息 fork 归属、批准 receipt 和 work item 授权 |
| Operator 晋升 | gate 独立存在，`OperatorSkills.publish()` 仍是旧检查 | `publish()` 强制调用 gate、持久 promotion proof、MCU 结构来源和输出证据 |
| 人工阻塞 | 既有 Operator/Foreman 信号 | 统一 `resource_required`、human action receipt 和 reconcile |
| UI | API 和部分路由存在 | 前端编排下的完整开发页面、只读生产视图、离线和空状态 |
| Archive | Professor/development 归档使用 `mao.professor-development/2`，覆盖 promotion proof、perception structure、script binding、human blocker、audit、run claim、subscription delivery、Git provider session、MAO Action receipt、meeting message 和 rebind task。捕获使用 canonical digest 和递归 secret 脱敏，恢复重写 project ID、拒绝重放 run，并为每个外部凭据生成 durable pending rebind task | 前端 rebind task 操作、真实跨服务端到端恢复和后续 schema 版本迁移仍需在集成验收阶段完成。schema `/1` 已可验证 digest 后导入并按当前恢复规则升级 |

### 2.3 缺口登记册

缺口使用稳定编号，实施、测试、审计和发布记录都必须引用编号。每个缺口关闭时要保存代码提交、迁移版本、定向测试输出和仍未执行的外部验收。

| 编号 | 原始旁路或缺失证据 | 实现边界 | 关闭证据 |
|---|---|---|---|
| G-01 | `professor-development-http.ts` 的 legacy `/projects/:id/work-items` 写入仍可直接保存 payload，`status: todo` 可绕过 `transitionDevelopmentWorkItem` | legacy 与 canonical 路由统一调用一个 `DevelopmentWorkItemService`。服务先读取当前 revision，再执行图校验、状态机、actor scope、meeting/manual receipt 校验、审计和 outbox。请求体中的 `status` 只能作为期望值，不能强制状态 | sync/async 对同一 item 得到相同 revision、receipt 和错误码。直接提交 todo、旧 revision、越权 project 和缺少批准 receipt 的请求均拒绝 |
| G-02 | Expert meeting HTTP 接受调用方给出的 `professorId`、`forkDigest`，approve 只检查存在 fork | host 根据 principal 解析真实 Professor，冻结 prompt、skills、grant、effort、subagent、代码 revision 和 artifact digest。消息写入 `expert_meeting_messages`，带单调 sequence 和 fork 绑定。approve 必须校验 decision sequence、消息 receipt、批准 receipt、绑定 work item 和 expected revision | 伪造 professor、fork、消息顺序、批准对象和重复 approve 均拒绝。批准只把指定 work item 从 suspend 转为 todo |
| G-03 | `canWrite` 是宽泛角色判断，缺少统一 host principal、scope、grant、revision CAS 和审计事件 | 新增 `resolveProfessorHostPrincipal` 与 `assertDevelopmentCommand`，所有写命令由同一 command service 调用。production 只读在领域层、HTTP 层和 action runner 三层拒绝 | Professor 不能扩大 project、group 或 production scope。Foreman/Admin 的治理写入有 grant 和 audit receipt。同步、异步、内部 worker 共用同一授权结果 |
| G-04 | Professor worker 只有注入 `executor` 或 `resolveExecutor` 才运行，默认 HTTP 创建的 run 会停在 queued | 增加 host-owned Harness/ACP adapter。adapter 只接收 immutable run snapshot，使用独立 Professor owner/session namespace，返回结构化 output、artifact、blocker 或 unknown effect。控制面不得直接调用模型 API。应用始终装配 worker，未配置 Harness 时使用显式 fail-closed executor，写入 `PROFESSOR_EXECUTOR_UNAVAILABLE` terminal failure，不伪造成功或永久悬挂 | 默认应用创建的 run 能被 worker 领取并产生 terminal receipt。进程重启、取消、过期 lease、重复 terminal 回执不重复执行 |
| G-05 | subscription claim 创建后没有统一 worker 绑定 Professor runtime，也没有完成、失败和唤醒回执 | 增加 `ProfessorClaimWorker`。它按 claim lease 读取 run snapshot，创建或复用 Professor run，保存 claim-to-run receipt，消费 terminal receipt，再原子更新 claim、work item、outbox 和 audit。内部领域状态变更必须写入同一 outbox，不依赖 HTTP 触发 | todo 事件、meeting approve 和人工 override 都能触发一次 claim。成功、失败、blocked、unknown 和过期重派都有可追溯链路，重启不重复领取 |
| G-06 | MAO Action output schema 尚未真正验证，artifact digest、rollback、promotion order 和 HTTP background execution 证据不足 | `ActionRunner` 在每个 step 校验 typed output schema，持久化 stdout/stderr artifact digest，不把原文 secret 写入 event。实现 queued/running/terminal/unknown 的 durable worker、cancel/drain、reconcile、rollback 和 environment tag order | output schema 错误进入 failed 或 schema_drift。unknown 必须有 reconcile receipt。development/test/production 的 tag 顺序和 Foreman approval 在 sync/async、重启和取消演练中保持一致 |
| G-07 | `OperatorSkills.publish()` 仍信任调用方提交的 outputContract、output.value 以及部分 proof 字段 | promotion service 从 durable trial 的 `accepted_output_contract`、`outputs`、真实 artifact、author run snapshot、MCU structure registry 和 script binding 重新构建 proof。调用方只能提交引用和 expected revision | 修改任何 proof 字段、结构 revision、author generation、output postcondition、trial receipt 或 head 后均拒绝。proof 可由独立 checker 重算，publication 只在 gate 通过后产生 |
| G-08 | `operator_perception_structures`、`operator_script_bindings`、blocker、receipt 相关 registry 和 HTTP 读取不完整。现有 `savePerceptionStructure` 与 `saveScriptBinding` 只提供存储函数，路由仍会删除 caller 的 structure/proof 字段而没有权威替代入口，项目聚合也没有返回结构、绑定和 capture/promotion receipt | 建立由 Machine/MCU host 驱动的 canonical registry。结构只能由 host capture 或从 durable MCU record 重建，调用方不能指定 digest、generation、revision 或 project scope。binding 只能引用已存在结构并由服务重算 compatibility digest。每次 capture、binding、trial、promotion、resource blocker 和 reconcile 都写 receipt、audit 和可导航 link。结构漂移、source-generation 回退、旧 revision CAS、跨项目引用和伪造 digest 必须拒绝，promotion 只能读取 registry 的当前结构 | `structure revision → capture receipt → machine/source generation`、`script binding → structure revision → binding receipt`、`trial → promotion proof → publication receipt` 和 `blocker → Foreman/user receipt → reconcile` 均可按 ID 逐边导航。sync/async 结果一致，旧 revision 不能更新新代次，项目聚合返回有界的 structures、bindings、proofs、receipts 和 next cursor。新增 registry 集成测试、HTTP receipt 测试和 MCU 漂移回放证据 |
| G-09 | archive 缺少 audit、blocker、meeting message、MAO receipt、provider session、perception/binding 和 rebind task 的完整 schema | 扩展 archive schema version，定义每张表的 redaction、foreign-key 重写、canonical digest、restore order 和 rebind task 状态机。恢复只写元数据，不自动执行 run 或 provider callback | 归档不含 secret。恢复后旧 run 不重放，外部 Git、付款、登录和设备凭据生成明确的 pending rebind task，并可在 UI 完成、失败、撤销和重试 |
| G-10 | 历史缺口是 Git OAuth callback、provider API 和 private create 缺少 durable 闭环。当前代码已接入 host-owned session、adapter、receipt 和 reconcile。provider 隐私状态验证已补齐，不能用请求参数伪造 private 结果 | `git_provider_sessions` 持久化 state hash、PKCE verifier reference、expiry、callback receipt 和 provider identity。GitHub/GitLab adapter 验证命名空间、provider 返回的隐私状态、默认 private create、旧 token identity 迁移和 Foreman grant | callback 重放返回原 receipt。重启后仍可完成或过期。provider 未返回隐私状态、返回 public 或与请求不一致时创建/reconcile 失败关闭。本轮协议测试采用本机 HTTP 对端。若另做线上回放，需要厂商凭据 |
| G-11 | DevelopmentPage 只展示部分 Professor、skills、subscriptions，缺 groups、prompt revisions、meetings、Action receipt/reconcile、promotion proof、audit、blocker 和 rebind task | 前端编排页按 project 聚合后端投影，所有卡片显示稳定 ID、revision、digest、receipt 和状态。生产配置与数据为只读，offline、empty、blocked、unknown、pending 和 stale 明确区分 | `frontend/dist` 由 served build 验证。sync/async 数据一致，桌面和普通浏览器布局均可导航到看板、仓库、环境、Professor、会议、证明、回执和审计 |
| G-12 | 全链路缺少形式化的异常覆盖证明与可保存 proof artifact | 定义异常全集、动作集合、责任人、重试条件、终态和 receipt 要求。proof checker 检查穷举、互斥、未知落点、output contract、结构绑定、责任归属和 generation fencing。Lean 或等价 checker 作为可选加强层，基础 checker 必须在生产 gate 中运行 | 缺一类异常、错误动作、无责任人、无验证用例或 proof digest 漂移均进入 blocked，不能发布。proof artifact 与 scriptVersion、boundaryRevision、author run 和 trial receipt 绑定 |
| G-13 | 各类对象分别保存 QA question、meeting message、work-item event 或 chat，缺少统一评论、评审、返工和人工接管合同 | 新增 append-only comments、comment revisions、review cycles、review records、rework tasks、human review blockers 和 review receipts。所有对象通过 subjectType/subjectId/projectId/subjectRevision 绑定，Principal、fork、criteria、expected revision、lease 和 requestId 由同步/异步共享 command service 校验。changes_requested/rejected 必须引用 recommendation comment，第三次有效失败后停止自动重试并交给 Foreman。专家组修改必须产生新 revision 和 decision-bound patch/artifact | 任意 subject 可评论、回复、编辑和分页。重复 review 返回原 record/receipt，旧 revision 无法覆盖新 revision。非业务故障不增加 attempt，三次有效失败持久化 human blocker，人工或专家组修改产生新 revision 并自动进入新 review cycle。评论、评审、返工、blocker、receipt 可归档恢复且不重放 run |
| G-14 | SSH Core、结构化 SSH CLI、SSH Machine 和 ProjectTransferService 尚未形成共享闭环，现有 Git SSH transport 与远程服务器维护边界需要分离 | 复用 native-free TypeScript SSH session，增加 host-key pin、Vault credential reference、typed operation、lease/generation fencing、unknown effect reconcile、SSH server/Machine/skill/transfer 持久化、sync/async HTTP、CLI contract、归档脱敏和 credential rebind。CLI 与 Operator script 必须调用同一 ProjectTransferService，禁止任意 shell、路径、端口转发和 Agent forwarding | `ssh-core.test.ts`、`ssh-machine.test.ts` 和后续 HTTP/归档验收覆盖 session、skill、transfer、fencing、unknown/reconcile、scope、receipt、archive 和真实 SSH 外部验收边界 |
| G-15 | Professor prompt 已有基础存储和配置入口，但默认内容、host-owned digest、继承解析和运行 lineage 仍缺少完整证据 | 为每个默认 Professor 从 `prompts/professor/*.yaml` 加载正文，经过 `prompt:index`、`prompt:audit` 和现有 prompt catalog 测试后，seed 稳定 `prompt:<professorId>:1`、`version: 1.0.0`、正文 digest 和 `prompt-audit:<professorId>:1`。所有更新由 host 根据正文重算 digest，按 revision CAS 追加保存并写审计。解析顺序固定为 `global → group → professor → project → repository → work-item`，禁用层不进入结果，同一 scope 只保留最新 enabled revision。run snapshot 保存实际 prompt IDs、revisions、versions 及最终 digest。总 skills 目录只注入 metadata，详细 prompt/skill 按任务懒加载，且默认 identity prompt 必须存在并可审计。Professor Harness 另加载共享运行策略 prompt，host 根据复杂工作或普通委派选择 effort 和 subagents，调用方不能覆盖 | 静态 YAML 的九语、ID、代码依赖和身份约束测试，默认实例的 prompt version/digest/audit 测试、伪造 digest 拒绝、继承优先级与禁用层测试、snapshot lineage/drift 测试、复杂 work-item 与普通 delegation 的 effort/subagent policy 测试、ACP subagents capability gating、sync/async parity、archive/restore 保留历史且不重放 run、lazy catalog 不泄漏 skill 正文 |
| G-16 | 单独的身份提示词无法建立可信性能基线，也不能授权切换具体实现 | 将性能优化教授、共享测量、预算评审、候选发布、确定性选择、受控降级、SSH 和归档接入同一项目边界 | Phase 11G 至 11I 与第 7.2 节九组场景，分开记录实际测量、协议夹具和未运行的平台 |
| G-18 | 缺少完整 Creative Vision Professor、Idea 一等对象、Idea-bound creative advisory 和按 domainType 的确定性路由。现有 Research、设计文档或普通评论不能替代创意领域的 epistemic 边界 | 新增 `professor.creative_vision`、`creative_vision` kind、Idea 与 `creative_advisory` 持久化对象、domainType 路由、advisory-only 权限、source/assumption/unknown 标记、同步/异步 HTTP、评论/评审/归档恢复和前端投影。Creative advisory 不得成为事实、QA 通过、Human Lock 解锁、Foreman 批准或 production publication。未知或冲突 domainType 必须进入 `needs_clarification` | 当前为 `partial-code`：seed、prompt、work-item/subscription routing、Idea schema/store/HTTP、domainType host classification、human-gated materialization、Idea-bound advisory subject、`idea` unified review、sync/async projection、revision/receipt 和 archive remap 已接入。仍需更严格的 source/assumption/uncertainty validation、QA/Human Lock 专项回放和真实模型/provider 验收 |

### 2.4 当前集成状态

本表沿用提交 `d015ed62` 之后的阶段记录。`closed-code` 仅表示相应实现及本地用例已有证据。第 2.3 节的缺口描述保留原始问题，第 2.5 节按批次区分历史与当前证据，第 2.6 节和第 7 节给出新增实现和复验入口。任一历史数字都不能替代当前工作树的全量运行。

| 缺口 | 状态 | 已落地实现 | 仍需的发布证据 |
|---|---|---|---|
| G-01 | closed-code | legacy/canonical work-item command、状态机、项目范围和 revision CAS 共用收口 | sync/async 跨进程回放记录 |
| G-02 | closed-code | host Professor fork、消息 sequence、decision receipt、绑定 work item 批准和重复批准幂等 | 多表事务故障注入记录 |
| G-03 | closed-code | host body sanitizer、Professor scope、production 三层只读和 worker principal | 真实多 principal 部署验收 |
| G-04 | closed-code | Host Harness/ACP adapter、同步/异步 worker、无配置时 fail-closed terminal receipt、恢复和 terminal receipt | 真实 Harness/ACP 进程重启演练 |
| G-05 | closed-code | `ProfessorClaimWorker` 将 claim 绑定 runtime run，保存 claim-to-run delivery，处理 completed/failed/blocked/unknown 并接入 sync/async recovery | 真实跨进程 lease 过期演练 |
| G-06 | closed-code | typed Action、unknown reconcile、revision fencing、环境顺序、HTTP cancel/rollback/reconcile、production permission、每 step output schema、stdout/stderr/artifact digest receipt、secret-safe event、cancel/abort/drain、rollback child run、queued/running recovery 和 sync/async startup recovery 已接入 | 跨进程 lease worker、真实 production approval、sync/async/restart/取消演练 |
| G-07 | closed-code | promotion 从 durable trial 重建 output contract、output 和 receipt，拒绝 forged proof。`operator-promotion-integration.test.ts#production trial replay survives a control-plane restart and publication is idempotent` 已构造 durable trial、重启控制面、重建 proof 并验证 publication/replay 幂等 | 真实生产基础设施中的 trial 数据和 publication endpoint 回放 |
| G-08 | closed-code | `OperatorPerceptionRegistry`、host-owned capture、machine revision/generation fencing、operation 幂等、redacted structure/binding/receipt projection、sync/async canonical routes、项目聚合和 promotion 从 durable registry 重建已接入 | 固定 XCalc 录制上的真实 MCU host capture 已通过。授权窗口采集、跨进程漂移和生产回放分别取证 |
| G-09 | closed-code | archive v2、secret redaction、旧 schema restore 和 durable rebind task | 备份介质恢复演练 |
| G-10 | closed-code | GitHub、GitLab 的 OAuth2 PKCE 交换、Vault 令牌、命名空间、授权及默认 private 创建已接入。GitLab 使用 Bearer 传 OAuth 令牌，PAT 使用 `PRIVATE-TOKEN`。同步和异步服务均以 `requestId` 预占回执，失联后保留 `unknown`，只允许 GET 对账 | 本轮采用本机协议验收。真实厂商账户、第三方限流及托管仓库副作用不在本轮结论内 |
| G-11 | closed-code | 开发看板覆盖 groups、prompts、skills、meetings、proofs、blockers、rebind、audit、Human Lock、稳定 ID/revision/digest/receipt、pending/resource_required/needs_reconcile/stale/offline 和移动详情返回。DevelopmentPage 显示锁来源、Principal、advisory 边界，并只向 host 投影为 human 的 Principal 显示最终批准、拒绝和解除按钮。served dist 已构建并返回 HTTP 200 | 真实浏览器 bootstrap API、真实设备移动端交互和在线/离线切换演练 |
| G-12 | closed-code | `operator-promotion-proof.ts` 生成并独立重算 `mao.operator-promotion-proof/1` artifact，穷举异常全集、动作互斥、责任归属、unknown sink、output contract、MCU binding 和 generation fence。artifact digest 与 scriptVersion、boundaryRevision、author context、trial receipt、bundle、structure 和 output evidence 绑定，并由 promotion gate 运行。production trial restart/replay fixture 与真实 Lean 4.19.0 checker 均已通过 | 真实生产基础设施 publication replay 仍属于发布证据阶段 |
| G-13 | closed-code | `backend/src/unified-review.ts`、`unified-review-http.ts` 和 Professor development projection 已接入跨对象 subject、append-only comment revisions、reply/edit/status、review cycle/record、recommendation scope、publisher-bound rework、三次有效失败 blocker、Human Lock snapshot、专家组新 revision、sync/async parity、archive/restore 和 DevelopmentPage timeline。项目开发投影现在返回 comments、cycles、reviews、rework、human blockers、receipts 和 `human_lock_action_requests`。Human Lock 的返工、QA、专家评审和专家组修改请求均形成唯一 durable command，重复请求返回原 action request 并推进对应 review cycle 状态。评论列表支持稳定 cursor | 多进程事务故障注入、真实用户/专家组跨对象在线回放和生产接管演练 |
| G-14 | closed-code | SSH Core、结构化 SSH CLI、SSH Machine、共享 ProjectTransferService、typed skill schema、host-key pin、Vault reference、lease/generation fencing、unknown/reconcile、sync/async HTTP、receipt 脱敏和归档恢复已接入。SSH archive restore 对 required credential/lease 列保留 redacted placeholder，并等待 rebind。真实 WSL OpenSSH/SSHD 与 Windows named-pipe agent 已通过独立验收 | 第 2.5 节记录本机 WSL 的真实传输和公钥撤销。跨物理主机网络仅作部署扩展验证 |
| G-15 | closed-code | 十个默认 Professor 的静态 YAML catalog、host-owned digest/revision/audit、提示词继承、snapshot lineage、lazy catalog、共享 execution policy、Harness effort/subagents gating、按 Harness/模型解析的 `noSubagentOptions` capability metadata、profile effort 不能降低复杂或普通委派策略、直接 runtime caller 的 executionIntent 不能覆盖可信任务分类、中文复杂任务和显式简单任务分类、以及禁用 binding escalation 校验已接入 | 真实 Harness/模型会话中的策略回放和跨进程 prompt revision 恢复演练 |
| G-16 | 分项验收 | 性能教授、测量、评审、实现选择和发布分开核验。用例与运行条件见第 7.2 节 | 硬件兼容性夹具与真实平台数据分列，确认收益须有同工作负载的端到端对照 |
| G-17 | partial-code | 已接入受治理的 learning records、Reflect/Ruminate/Meditate deterministic engine、项目隔离与归档、blind no-skill/old/new Skill Evaluation、统一 Review/Human Lock 激活门禁、Skill scheduling metadata 与 Foreman snapshot、adversarial review、typed diagnostic envelope、Professor mailbox/Harness 工具和 DevelopmentPage 自我进化视图。外部 Noodle/pstack 能力已审计，未经审核的外部 Skill 仍不能 active | 真实模型/provider 的效果评测、跨项目知识提炼、完整 proposal 到 Operator promotion 的长期闭环、生产调度回放和大规模历史性能仍需外部环境验证 | 当前有 152 项定向测试、实际 Harness subprocess mailbox fixture 和归档/HTTP 证据。它们证明 MAO 受控子集，不能宣称外部模型或生产 Noodle 闭环已完成 |
| G-18 | partial-code | Creative Vision 默认 seed、静态 prompt、work-item/subscription domain routing、Idea schema/store/HTTP、domainType host classification、human-gated materialization、Idea-bound advisory HTTP、`idea` unified review subject、sync/async projection、revision/receipt、strict epistemic item validation 和 archive project remap 已接入。Advisory 固定为 advisory-only，保存 idea revision/digest、原始正文、consultation delegation/reply 和 receipt | 仍需 QA/Human Lock 专项回放、真实模型 provider replay、事实性/多语言/重复性质量验收和在线前端交互验收 |

### 2.5 外部验收记录

以下历史批次包含代码提交 `eca59f1d` 和文档提交 `93362b11` 上的外部验收及后续重试。失败记录保持原样。新一轮的验收范围和结果见本节末尾。

| 验收面 | 命令 | 结果 | 边界 |
|---|---|---|---|
| 标记外部套件、真实 Chrome、CrossDesk/浏览器/原生 Git | `$env:MAO_BUDGET_USD=''; $env:MAO_TEST_GIT_HOSTED='1'; bun --env-file=.env.m17.local run acceptance:external` | 347 pass、2 skip、0 fail，349 tests、33 files | 清空全局预算覆盖以保留 M17 fixture 自身预算。OpenSSH 用例因未设置 `MAO_TEST_SSHD` 跳过，Windows named-pipe agent 因未设置 `MAO_TEST_SSH_PIPE_AGENT` 跳过 |
| Web served build 浏览器验收 | `bun test --preload ./tools/test-windows.ts --timeout=15000 ./backend/tests/web-runtime-settings.test.ts` | 31 pass、0 fail，真实 Chrome | 覆盖九语切换、bootstrap 失败恢复、移动视口、浏览器授权、Machine 浏览、Git 表单和 Foreman 页面 |
| 公共 Git hosted fetch | `MAO_TEST_GIT_HOSTED=1` 下由 `acceptance:external` 执行 | GitHub 和 GitLab 公共 v2 fetch 通过 | 这不是 GitHub/GitLab OAuth、create-remote 或在线 provider reconcile 验收 |
| CrossDesk/MCU fixture 和 perception | `acceptance:external` 中的 CrossDesk、desktop、perception 文件 | 相关标记用例通过 | 这是仓库夹具证据，不替代下面的真实 host capture |
| 真实 MCU host capture | `bun --no-env-file tools/validate-dsh-mcu-perception.ts output/external-mcu-20261231-c`，加载 `.env.m17.local` 中的 6 个路径变量 | `report.json` passed=true，continuous/on-demand/wake 全部通过。连续采样 30 个 distinct frames 且 idleRequests=0，按需纠正并 fresh 复读，wake 同会话 VERIFIED 且单次 ack。报告 SHA-256 `fd92ab174cb96cf43b4c99f419252163eee455ba97c366c26d5e46b0517cd53f` | 录制是固定 XCalc host capture。该次未运行 HWND/PID 绑定测试 |
| 历史 MCU host capture replay | `bun --no-env-file tools/validate-dsh-mcu-perception.ts output/external-mcu-20270102-live`，复用当前 `.env.m17.local` host/model 配置 | `passed=false`。continuous 返回 `model requested a replacement frame`，on-demand 返回 `incomplete official turn`，wake 通过 | 该次回放不能作为成功证据。历史固定 XCalc 录制仍保留为 passed=true，真实模型/host 稳定性和用户桌面窗口采集继续 external-pending |
| MCU host capture retry | `bun --env-file=.env.m17.local tools/validate-dsh-mcu-perception.ts output/external-mcu-20270102-retry` | `passed=false`。continuous 通过（30 distinct frames、0 idle requests），wake 通过（VERIFIED、单次 ack、同会话），on-demand 拒绝了一个非空 hallucination correction，随后成功 correction 之后的 fresh observe 也存在，但一次失败 correction 使“最多一次有效 correction 且立即验证”的验收失败 | 失败是模型行为证据，host 正确拒绝了第一个非空目标，不能把它改成通过。真实模型稳定性和用户桌面窗口采集继续 external-pending |
| MCU host capture on-demand retry 2 | `bun --env-file=.env.m17.local tools/validate-dsh-mcu-perception.ts output/external-mcu-20270102-retry2 on-demand` | `passed=false`。模型仍未满足“一次 correction 后紧接 fresh observe”的验收约束，validator 返回 `expected one edit followed immediately by fresh verification` | 该次真实模型回放继续作为失败证据，不修改 validator 放宽语义；真实模型稳定性和用户桌面窗口采集继续 external-pending |
| MCU host capture retry 3 | `bun --env-file=.env.m17.local tools/validate-dsh-mcu-perception.ts output/external-mcu-20270103-retry3` | `passed=false`。on-demand correction 和 wake 均通过，continuous 仍返回 `model requested a replacement frame`。on-demand 使用一次 correction 后立即 fresh observe，wake 通过同会话 VERIFIED 和单次 ack | 本次失败仍来自真实模型的 continuous 行为，不能修改 validator 伪装成功；固定 XCalc capture 仍是通过证据，真实模型稳定性和用户桌面窗口采集继续 external-pending |
| CrossDesk distribution host preflight | `$env:MAO_CROSSDESK_PREFLIGHT_HOST='D:/Desktop/crossdesk-mao/build/mao/acceptance2/0.1.0-rc.5/host/win32-x64/mao-crossdesk-host.exe'; bun test --no-env-file backend/tests/crossdesk-local.test.ts` | 31 pass、0 fail | 只验证发行 host preflight，不打开真实用户桌面 |
| proof/recovery 领域验收 | `bun run verify:bun` | 历史运行 2928 pass、0 fail、62029 assertions，343 files，376 test files discovered by the harness. Professor effort/subagent policy、Human Lock action requests、统一评审、SSH、Research 浏览器和前端相关闭环均在全量运行中通过 | 这是本地全量验收证据。真实 GitHub/GitLab OAuth、在线 provider reconcile、生产 publication endpoint、真实用户桌面窗口 capture、该批次 MCU 模型稳定性和跨主机 SSH transfer 仍按外部边界单独记录，不能由本地全量测试替代 |
| 外部 Lean checker | `LEAN_EXE=D:/Desktop/machine_agent_org/.factory/lean/elan-home/toolchains/leanprover--lean4---v4.19.0/bin/lean.exe bun test --no-env-file --preload ./tools/test-windows.ts ./backend/tests/machine-proof.test.ts` | 9 pass、0 fail，真实 Lean 4.19.0 证明和反例通过 | 只验证已提交 proof artifact 与 Lean checker 的一致性，不等于生产 publication endpoint replay |
| durable production trial replay | `bun test --no-env-file --preload ./tools/test-windows.ts ./backend/tests/operator-promotion-integration.test.ts` | 4 pass、0 fail | 构造本地 durable trial，关闭并重新打开控制面，验证 proof 保持、publication 只写一次、重复 replay 返回 duplicate |
| 历史外部软件验收 | `$env:MAO_BUDGET_USD=''; $env:MAO_TEST_GIT_HOSTED='1'; bun --env-file=.env.m17.local run acceptance:external` | 347 pass、2 skip、0 fail，349 tests、33 files | 真实 Chrome、CrossDesk/MCU 相关夹具、GitHub/GitLab hosted fetch、Git HTTP/SHA-256、浏览器和外部边界通过。该历史汇总仍保留 2 个 skip，OpenSSH/SSHD 与 named-pipe 后续已分别单独通过 |
| Windows named-pipe SSH agent | `$env:MAO_TEST_SSH_PIPE_AGENT='1'; bun --no-env-file test --preload ./tools/test-windows.ts --timeout=15000 ./backend/tests/git-ssh-pipe-external.test.ts` | 1 pass、0 fail | 真实 Windows named pipe、WSL `Ubuntu-22.04` 和 disposable OpenSSH agent 通过。该证据独立于上面的历史外部套件汇总 |
| OpenSSH/SSHD Git transport | wsl.exe -d Ubuntu-22.04 -- bash -lc 'cd /mnt/d/Desktop/machine_agent_org && MAO_TEST_SSHD=/usr/sbin/sshd /usr/local/bin/bun --no-env-file test --preload ./tools/test-windows.ts --timeout=15000 ./backend/tests/git-openssh-external.test.ts' | 1 pass、0 fail、12 expects | 真实 WSL Ubuntu 22.04、OpenSSH server、deploy-key 和 agent-key 传输，SHA-1 和 SHA-256 均通过。SSHD 安装在现有 WSL 环境中 |

仓库当前没有 `playwright.config.*`、Playwright spec 文件或 `@playwright/test` 依赖。`.playwright-cli` 和 `.playwright-mcp` 仅包含录制产物。因此本次没有可执行的 Playwright 测试可运行，浏览器外部证据来自 `rebrowser-puppeteer-core` 标记测试，不能将其表述为 Playwright 通过。

| Python/Bun/Rust 实测 | \`bun --no-env-file examples/performance/run.ts\`；\`$env:MAO_PERF_NATIVE_ACCEPTANCE='1'; bun test --no-env-file --preload ./tools/test-windows.ts ./backend/tests/performance-native-external.test.ts\` | \`examples/performance/motion-evidence.md\` 保存了 2027-01-02 Windows x64 的真实记录。Rust 常驻库与 Python/Bun 通过等价性检查，Python 常驻端到端 P50 由 18.0730 ms 降至 0.7628 ms，Bun 由 1.1049 ms 降至 0.4171 ms。MAO 保守比较器对常驻方案给出估计改善 46.48%，区间下界 4.32% 未达到 15% 门槛，因此保留原实现。逐帧启动的 Rust 方案 P50 101.6829 ms，判定持续退化并拒绝切换。该证据是受管 Windows 开发宿主实测，不是生产发布。 |
| Windows→WSL 性能 SSH Machine | \`$env:MAO_TEST_WSL='Ubuntu-22.04'; bun --no-env-file test --preload ./tools/test-windows.ts --timeout=90000 ./backend/tests/ssh-performance-external.test.ts\` | WSL Ubuntu 22.04、OpenSSH 和 Python 真实回放通过，31 个断言。Windows 经 SSH Machine 上传定长两帧项目，在远端执行固定 Python 帧差程序并回收七个样本，结果摘要与本地参考一致。远端单次端到端调用约 259.6478 ms，远端计算样本约 17.686721 ms，本机参考中位数约 0.3232 ms。该结果说明当前输入和主机对下不适合自动切换为远程实现。 |

#### 新增验收范围与证据

| 范围 | 复验入口 | 结果与限制 |
|---|---|---|
| GitHub/GitLab 协议 | `bun test --no-env-file --preload ./tools/test-windows.ts ./backend/tests/git-provider-inventory.test.ts` | 两个 provider 分别在 `/api/v1`、`/api/async` 通过。应用使用磁盘 SQLite、真实本地 Vault 和本机 HTTP 协议服务。覆盖重启取回 PKCE、回调重放、令牌校验、私有仓库创建、并发去重和 201 响应丢失后的只读对账。没有向第三方创建仓库。 |
| 自动发布注入 | `bun test --no-env-file --preload ./tools/test-windows.ts ./backend/tests/factory-release-injection.test.ts` | 同步和异步各一例通过。使用内存 SQLite、加密的临时 VaultStore、注入的 QA/测试证据与 lease 校验，以及本机 HTTP 发布端点。重建 pipeline 后查询已落地和未落地的 503 请求，验证撤销凭据、停机、暂停和回滚。未连接真实生产或托管 Vault，重建 pipeline 也不能证明完整进程重启。 |
| WSL 发布端点与 Vault 回放 | `wsl.exe -d Ubuntu-22.04 -- bash -lc 'python3 -m http.server 18191'` 加 Windows Bun `createHttpReleaseAdapter` 回放（使用 `vault://wsl/release`） | 真实 WSL Ubuntu-22.04 回环发布端点完成 publish、reconcile、emergency stop 和 rollback。Vault 只提供 reference，临时 Vault 文件未出现明文 secret。该回放证明跨 WSL/Windows 的 adapter、Vault reference 和 durable action contract 可运行，仍不是托管 Vault 或生产 publication endpoint 验收。 |
| CrossDesk 授权窗口 | `bun --env-file=.env.m17.local test --preload ./tools/test-windows.ts --timeout=50000 ./backend/tests/crossdesk-local.test.ts ./backend/tests/crossdesk-library.test.ts` | Windows 上显式启用窗口支持的 release EXE 和 DLL，按 HWND、PID 和进程创建时间绑定同一个 STATIC 测试程序，均得到相同的 404 × 172 像素画面。仅验证所授权窗口的只读采集，不能推导为任意发行版本默认开放输入或窗口访问。 |
| CrossDesk HWND/PID 外部 Host 探针 | 临时 Win32 窗口 fixture 加本机 `mao-crossdesk-host` artifacts 的 window-target probe | 已创建真实可见窗口并取得 HWND、PID 和进程创建时间。现有三个本地 Host artifact 分别返回 `CROSSDESK_DISPLAY_SELECTION_UNSUPPORTED` 或 `CROSSDESK_LOCAL_SELECTION_REQUIRED`，未找到匹配的签名 window-target Host/Library release。该结果保留为 external-pending，不归因于 TypeScript capture 实现缺陷，也不代表真实用户窗口 capture 已验收。 |
| SSH Machine 真实服务 | `wsl.exe -d Ubuntu-22.04 -- bash -lc 'cd /mnt/d/Desktop/machine_agent_org && MAO_TEST_SSHD=/usr/sbin/sshd /usr/local/bin/bun --no-env-file test --preload ./tools/test-windows.ts --timeout=60000 ./backend/tests/ssh-machine-openssh-external.test.ts'` | 本机 WSL 非 root 账号连接临时 OpenSSH 服务，1 项通过、80 个断言。CLI 与脚本上传 131075 字节项目，双入口重复只读检查、禁止覆盖、撤销并恢复 authorized_keys、变更 host key pin 和撤销服务器均验证。注入确认丢失后按远端大小及独立摘要对账，无重复上传。来源、授权和 Vault 为 host 注入。 |
| MCU 修复后回放 | `bun --env-file=.env.m17.local tools/validate-dsh-mcu-perception.ts output/external-mcu-parent-fix-01`，复跑改用新目录 | 真实 DLL 和 DSH Harness 读取固定 XCalc RGB 录屏。continuous 取得 30 个不同帧，空闲请求数为 0，纠正后 fresh observe、独立 on-demand 与 wake 通过。报告 `report.json` 的 SHA-256 为 `12c636e0dc0ab8606b92eefed986922e7f5847ce894ebcc98e130cadf9c18480`。本轮只证明该次模型回放，实时窗口需另外运行授权采集用例。 |

本轮按协议基准验收 Git，按注入端点验收发布。实际生产配置、真实外部账户和跨物理主机部署属于另外的环境演练，不要求为上述协议测试提供生产凭据。模型文件仍须与 `MCU_HOST_MODEL_SHA256` 和 DLL pin 匹配。

### 2.6 本轮实现入口和验收边界

- 实现：`backend/src/delegation-service.ts#createDelegation`
- 实现：`backend/src/delegation-service.ts#finishDelegation`
- 实现：`backend/src/delegation-service.ts#assertFreshDelegation`
- 实现：`backend/src/delegation-service.ts#dispatchDelegation`
- 实现：`backend/src/delegation-query.ts#readDelegation`
- 实现：`backend/src/delegation-http.ts#handleDelegationHttp`
- 实现：`backend/src/foreman-delegations.ts#foremanDelegationTurn`
- 实现：`backend/src/professor-delegation-mailbox.ts#openProfessorDelegationMailbox`
- 实现：`backend/src/professor-execution-policy.ts#resolveProfessorExecutionPolicy`
- 实现：`backend/src/professor-harness.ts#professorHarnessExecutor`
- 实现：`backend/src/professor-defaults.ts#seedDefaultProfessorsSync`
- 实现：`backend/src/professor-defaults.ts#seedDefaultProfessorsAsync`
- 实现：`backend/src/professor-catalog.ts#defaultProfessorToolBindings`
- 实现：`backend/src/professor-capability-pack.ts#loadProfessorSkillDetails`
- 实现：`backend/src/human-lock-context.ts#resolveStoredHumanLock`
- 实现：`backend/src/human-lock-actions.ts#assertClaimedHumanAction`
- 实现：`backend/src/qa-professor-review.ts#recordQaReview`
- 实现：`backend/src/expert-meeting-advisory.ts#saveMeetingAdvisory`
- 实现：`backend/src/factory-release-pipeline.ts#FactoryReleasePipeline`
- 实现：`backend/src/factory-release-pipeline-store.ts#commitRelease`
- 实现：`backend/src/factory-release-pipeline-adapter.ts#createHttpReleaseAdapter`
- 实现：`backend/src/git-provider-adapter.ts#createGitProviderAdapter`
- 实现：`backend/src/professor-development-http.ts#handleProfessorDevelopmentHttp`
- 实现：`frontend/src/components/DelegationMailbox.tsx#DelegationMailbox`
- 实现：`frontend/src/delegation-mailbox.ts#readMailbox`

委派证据分别由 `backend/tests/delegation-http.test.ts`、`backend/tests/delegation-query.test.ts` 和 `backend/tests/delegation-archive.test.ts` 验证写入、查询与恢复。运行时和授权边界见 `backend/tests/professor-harness.test.ts`、`backend/tests/professor-delegation-mailbox.test.ts`、`backend/tests/human-lock-actions.test.ts` 和 `backend/tests/qa-professor-http.test.ts`。协议注入见 `backend/tests/factory-release-injection.test.ts` 和 `backend/tests/git-provider-inventory.test.ts`。第 7 节列出可执行用例和每组证据的适用范围。

### 2.7 G-16 性能工程实施入口

- 实现：`backend/src/professor-defaults.ts#provisionPerfProfessor`
- 实现：`backend/src/performance-contract.ts#perfOperations`
- 实现：`backend/src/performance-http.ts#handlePerformanceHttp`
- 实现：`backend/src/performance-benchmark.ts#measureBenchmark`
- 实现：`backend/src/performance-benchmark.ts#verifyImplementations`
- 实现：`backend/src/performance-benchmark.ts#compareBenchmarks`
- 实现：`backend/src/performance-review.ts#reviewPerformance`
- 实现：`backend/src/performance-selection.ts#selectImplementation`
- 实现：`backend/src/performance-selection.ts#executeImplementation`
- 实现：`backend/src/performance-release.ts#assertPerformanceRelease`
- 实现：`backend/src/performance-store.ts#savePerformanceRecord`

[性能工程与多实现选择](performance.md) 规定证据格式、命令、执行安全和 native-free 边界。实现和授权审计覆盖 `tools/native-git-policy.ts`、`tools/verify-native-git-free.ts`、`backend/src/release-runtime.ts` 及实际发行测试。继续禁止基础发行依赖系统 Git、SSH 或业务扩展。受管项目可在指定平台上独立构建及验证原生实现，卸载后基础 MAO 仍可启动与恢复。外部工具链仅作为相应实验的依赖。

## 3. 接口

### 3.1 角色约束

系统中的人类参与者以 `Principal`（主事人）作为一等责任主体出现。Principal 与 Agent、Machine、service、device 等执行主体分离。`role` 只描述权限，`principal_kind` 描述主体类型，所有人工批准、资源阻塞答复、生产治理和脚本晋升都必须保留 `principal_id` 与不可伪造的审计归属。没有显式 Principal 的兼容请求只能使用受控的本机 human Principal，不能把 Agent 或脚本冒充为人。

| 角色 | 可做 | 不可做 |
|---|---|---|
| Foreman | 单次 CrossDesk MCP、生产治理、外部 Git、人工资源和用户沟通 | 把重复任务留在每次重新推理的 LLM 路径 |
| Operator | 执行已晋升、已绑定、未漂移的 managed script | 绕过 gate、伪造 author context 或临时调用 LLM 完成重复任务 |
| Professor | 读取大部分 MAO/项目/生产状态，写代码、文档、skills、development/test，调整 effort 和 subagent，联系其他 Professor | 写 production 配置或数据，访问未授权外部 Git，伪造 Foreman grant |
| Agent author | 在后台维护 Operator script，生成异常覆盖和修复候选 | 直接作为 production actor |
| User | 付款、登录、扫码、验证码、授权和确认人工阻塞 | 绕过 MAO receipt 直接改变生产状态 |

Professor 的默认高权限由 host 根据 Professor ID、scope、project 和 group 计算。请求体中的 capabilities、productionWrite、author 或 grant 字段一律忽略或拒绝。Professor 对 production 只有结构化只读投影。

同步和异步 HTTP 入口将认证得到的 `principalId`、`principalKind`、`principalName` 一并注入 Professor command boundary。技能版本、技能回收、work-item transition、Action rollback、人工事项和外部资源回执优先保存该 `principalId`，只有旧 mailbox 或未配置主体的兼容请求才回退到 Professor ID、角色或受凭据摘要保护的兼容标识。

### 3.2 状态机

- Professor 由 `provisioned → active → paused → active → disabled → retired` 组成，终态不可重启。
- Skill 在 `draft → trial` 后需取得独立评审记录才可进入 `active`。支持隐藏、回收和恢复。内容变更必须生成新版本。
- Work item 由 `suspend → todo → claimed → in_progress → review → done` 组成。`suspend → todo` 只接受 approved meeting receipt 或有原因的人工 override。
- Action run 由 `queued → running → succeeded/failed/unknown/cancelled` 组成。`unknown` 必须 reconcile，不可直接改成 succeeded。
- Expert meeting 由 `draft → active → deliberating → decision_pending → approved/rejected → archived` 组成。批准只授权绑定的 work item。
- Script candidate 由 `draft → trial → gate_pending → promoted` 或 `rejected/blocked/schema_drift` 组成。只有 promoted 才能产生 production publication。

所有转换都要求 expected revision 或 generation。旧代次回执不能更新新代次。

### 3.3 Research、Factory 和自动发布入口

Research Professor 使用 `handleResearchProfessorHttp` 接收研究问题、保存来源和证据、生成报告及 research receipt。外部搜索必须通过 host-owned `ForemanResearchGateway`，缺少 gateway 返回 `RESEARCH_GATEWAY_UNAVAILABLE`，不会伪造来源。同步 `/api/v1` 和异步 `/api/async` 使用同一 repository contract，并忽略调用方提交的 Professor、Foreman 和 run snapshot 身份字段。

Research Professor 的完整外部读取能力包括 `/research/tasks/:taskId/search`、`/research/tasks/:taskId/fetch` 和浏览器操作 `/research/tasks/:taskId/browser/open|observe|step|close`。fetch 结果先保存为 `unverified` source，直到报告证据校验完成。fetch receipts 可通过 `/research/tasks/:taskId/fetch-receipts` 查询，浏览器 receipts 可通过 `/research/tasks/:taskId/browser` 查询。浏览器 session 只能使用同一 task 已由 host gateway 打开的 session，observe/step/close 会拒绝其他 task 的 session。每次搜索、抓取和浏览器操作保存 operation、session、request digest、result digest、source 或 gateway result，所有操作都经过 `ForemanResearchGateway`，Research Professor 不直接持有浏览器进程。

Factory Systems Professor 只能创建 development sandbox、Production Unit、Production Line、experiment/replay/stress 和 development candidate。其 candidate 是内部实验产物，不是第二条生产发布链路。生产发布必须进入 `FactoryReleasePipeline`，验证 QA receipt、acceptance criteria、source environment revision、repository/configuration/permission digest 后才允许 Foreman 或 admin 审批。审批命令默认调用 `approveAndPublish`，在同一 sync/async provider transaction 中原子持久化 approved candidate、approval receipt 和 running publication intent，随后才调用外部 publication adapter。控制面在 adapter 调用前崩溃时保留 running intent，恢复 worker 必须依据 requestId、candidate digest 和 generation 继续核验，不能重新审批或盲目重放。发布 adapter 返回未知效果时持久化 `unknown`，只能通过 reconcile receipt 恢复，不能盲目重放。
Release HTTP routes re-read the candidate or publication project before every action. Scoped principals cannot operate a foreign project, Professor principals cannot approve, publish, or reconcile production candidates, and direct publication requires a non-empty lease token. Missing or stale candidate, QA evidence, project scope, or lease data fails closed before the adapter is called.

`factory-systems-professor-http.ts` 的 emergency stop/rollback 只接受预定义动作，并要求 generation 与 lease token。Factory Systems Professor 可以在安全故障时执行停止和回滚，但不能通过这些动作修改任意 production 配置或数据。Factory release pipeline 的 publication adapter 必须由 host 注入，未提供真实 adapter 时保持 fail-closed 并记录明确的未完成外部验证边界。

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
- `delegations`、`delegation_relations`、`delegation_replies`、`delegation_bodies`，保存项目内委派、显式父子与依赖关系、不可变答复及正文
- `delegation_context_snapshots`、`delegation_evidence_refs`、`delegation_receipts`，保存上下文、证据引用和回执

- `research_tasks`、`research_sources`、`research_evidence`、`research_reports`、`research_receipts`、`research_delegations`，保存外部研究问题、原始来源、证据、报告、source digest 和委派回执
- `factory_sandboxes`、`factory_production_units`、`factory_production_lines`、`factory_experiments`、`factory_production_candidates`、`factory_receipts`、`factory_emergency_states`，保存 development 工厂实验及 generation/lease 回执
- `production_candidates`、`candidate_approvals`、`production_publications_pipeline`、`production_emergency_actions`，保存 QA 绑定的不可变发布候选、Foreman 审批、自动发布和 reconcile/emergency 状态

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

统一评论与评审 API 还必须提供 `POST /comments`、`GET /comments`、`POST /comments/:id/replies`、`POST /comments/:id/edit`、`POST /review-cycles`、`POST /review-cycles/:id/submit`、`GET /review-cycles/:id/history`、`POST /review-records`、`GET /rework-tasks`、`POST /rework-tasks/:id/resubmit`、`GET /human-review-blockers`、`POST /human-review-blockers/:id/takeover`、`POST /review-cycles/:id/expert-revision` 和 `GET /review-receipts/:id`。同步与异步入口共享同一 command service，最终返回相同的 stable IDs、revision、attempt、status、receipt 和 error code。评论和评审的列表接口必须支持 subject、review cycle、author/reviewer、status、时间范围和 cursor 分页，并返回可导航的 audit、work-item event、receipt 和 rework links。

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

### 4.4 G-08 canonical perception registry 与 receipt 链路

G-08 的存储表不是公开的写入口。所有结构和绑定写入必须通过一个共享的 `OperatorPerceptionRegistry` service，由同步 HTTP、异步 HTTP、MCU host、trial worker 和 promotion service 共用。路由不得自行拼接 `PersistedEntity` 或把 caller 提交的 structure、binding、digest、generation、revision、projectId、author 或 receipt 当成事实。

#### 4.4.1 权威数据来源

1. `captureMachineStructure(machineId, captureContext)` 先从 host 的 Machine registry 解析 machine 所属项目、当前 application epoch、source-generation fence 和 MCU schema。host 返回的 labels/fields 只作为未信任采样，service 通过 `perceptionStructureRevision` 规范化并重新计算 `structureDigest`。请求体中的 `structureDigest`、`structureRevisionId`、`sourceGeneration`、`projectId` 和 `captureReceiptId` 一律忽略或返回 `PERCEPTION_CALLER_FACT_FORBIDDEN`。
2. 同一 machine 的 source generation 必须由 host 的 generation comparator 判断顺序。回退 generation 返回 `PERCEPTION_SOURCE_GENERATION_CONFLICT`。同 generation 的相同 canonical digest 是幂等重放并返回原 revision/receipt。同 generation 的不同 digest 返回 `PERCEPTION_SOURCE_GENERATION_DRIFT`，不得覆盖原记录。
3. 结构 revision 是不可变事实。已写入的 `structure_revision_id`、`structure_digest`、`schema_version`、labels 和 source generation 不能更新。新的 MCU 代次必须新增 revision。任何更新请求都只能通过新的 capture 命令建立下一 revision，并带 `expectedMachineRevision` CAS。
4. `bindScriptVersion(scriptVersionId, entry, structureRevisionId, requiredLabels, verifier)` 只读取 durable structure 和 script head。服务重新执行 `bindScriptPerception`，计算 `requiredLabels` 与 `compatibilityDigest`，并验证 script version、entry、target system、project scope 和 structure machine 相容。caller 提交的 structure object、digest、verifiedBy、verifiedAt 或 compatibility digest 不作为权威输入。
5. promotion service 必须按 `structureRevisionId` 从 registry 读取当前结构和 binding，再执行 `assertPerceptionCompatible`。promotion envelope 只能包含引用和 expected revision。没有 registry row、binding 已禁用、source generation 已漂移或 structure CAS 失败时，直接返回阻断错误，不写 publication。

#### 4.4.2 canonical HTTP/async 端点

同步 `/api/v1` 与异步 `/api/async` 必须暴露同一组语义。异步响应可以增加 `operationId`，但实体、revision、receiptId、错误码和最终状态必须一致。

| 方法 | 路径 | 用途 | 权威输入 | 禁止输入 |
|---|---|---|---|---|
| `POST` | `/development/machines/:machineId/perception-structures/capture` | 从 host/MCU capture 新结构 | machineId、expectedMachineRevision、capture intent | projectId、sourceGeneration、structureRevisionId、structureDigest、labels 的可信声明、receiptId |
| `GET` | `/development/machines/:machineId/perception-structures` | 按 machine 分页列出结构 revision | machineId、cursor、limit | 跨 project machine、任意 SQL filter |
| `GET` | `/development/perception-structures/:revisionId` | 读取不可变结构及 capture receipt link | revisionId | 以 payload 覆盖结构字段 |
| `POST` | `/development/script-versions/:scriptVersionId/perception-bindings` | 将 script entry 绑定到结构 revision | structureRevisionId、entry、requiredLabels、expectedScriptRevision | structure object/digest、compatibilityDigest、verifiedBy、verifiedAt |
| `GET` | `/development/script-versions/:scriptVersionId/perception-bindings` | 列出 script 的结构绑定 | scriptVersionId、cursor、limit | 跨 project script |
| `GET` | `/development/perception-bindings/:bindingId` | 读取 binding、结构 link 和 binding receipt | bindingId | 修改 binding |
| `GET` | `/development/receipts/:receiptId` | 读取单一 redacted receipt | receiptId | 读取 secret、改写 receipt |
| `GET` | `/development/perception-structures/:revisionId/receipts` | 读取 capture/binding/trial/promotion 关联 receipt | revisionId、cursor、limit | 通过时间窗口推断关联 |
| `GET` | `/development/projects/:projectId` | 项目聚合增加 structures、bindings、promotionProofs、receipts 和 blockers | projectId、cursor、limit | 无界全表扫描 |

所有写端点必须执行 project scope、host principal、machine-to-project 归属和 expected revision 校验。Professor 只能在其 project scope 内写 development/test registry，production 仍只读。Foreman/Admin 可以执行治理动作，但不能伪造 host capture。读取端点返回 `id`、`revision`、`canonicalDigest`、`links` 和 `nextCursor`，不返回凭据、原始截图、token 或未经批准的 machine secret。

#### 4.4.3 事务和 receipt 合同

每个 registry command 在一个数据库事务中完成以下顺序。

1. 解析 host principal 与 machine/project scope，读取当前 machine generation 和 expected revision。
2. 读取或 capture canonical structure，计算 canonical digest，执行 generation/CAS/compatibility 校验。
3. 写入结构或 binding row，写入 `mao_action_receipts`，写入 `professor_audit_events`，并写入 outbox event。receipt 的 `run_id` 使用稳定前缀 `operator-perception:<machineId>:<operationId>`，`step` 使用 `capture`、`bind`、`trial`、`promote`、`block` 或 `reconcile`。
4. receipt payload 至少包含 `projectId`、`machineId`、`sourceGeneration`、`structureRevisionId`、`structureDigest`、`bindingId`、`compatibilityDigest`、`operationId`、`actorId`、`expectedRevision`、`afterRevision` 和 `canonicalDigest`。原始结构只保存在受 digest 保护的 payload，投影使用 labels/摘要。
5. 返回实体和 receipt link。重复 operationId 或相同 idempotency key 返回既有 receipt，不重复写入或触发外部 effect。

推荐补齐的可查询字段是 `revision`、`status`、`required_labels`、`binding_receipt_id`、`canonical_digest`、`operation_id` 和 `updated_at`。`operator_perception_structures` 应增加 machine/source-generation 最新索引，`operator_script_bindings` 应增加 script/entry/current 索引。迁移必须 additive，保留旧 payload 兼容读取，禁止把旧 inline structure 自动当成已捕获的 host structure。

#### 4.4.4 错误码和恢复边界

| 错误码 | 条件 | 终态和恢复 |
|---|---|---|
| `PERCEPTION_MACHINE_NOT_FOUND` | host 没有 machine | `blocked`，由 Foreman/用户补齐 machine 绑定 |
| `PERCEPTION_MACHINE_PROJECT_MISMATCH` | machine 不属于请求 project | 拒绝，不产生 structure 或 publication |
| `PERCEPTION_SOURCE_GENERATION_CONFLICT` | source generation 回退或 expected revision 过期 | `409`，重新 capture 当前 host generation |
| `PERCEPTION_SOURCE_GENERATION_DRIFT` | 同代次 canonical digest 不同 | `blocked`，要求 MCU reconcile，禁止覆盖 |
| `PERCEPTION_STRUCTURE_DIGEST_MISMATCH` | caller 或持久行 digest 与重算值不同 | `schema_drift`，写拒绝 receipt |
| `PERCEPTION_STRUCTURE_NOT_FOUND` | binding/promotion 引用不存在 revision | `blocked`，不能自动创建结构 |
| `PERCEPTION_STRUCTURE_DRIFT` | binding 结构与当前 machine generation 不一致 | promotion 拒绝，保留旧 binding 供审计 |
| `PERCEPTION_BINDING_DIGEST_MISMATCH` | compatibility digest 重算失败 | `schema_drift`，需要重新绑定 |
| `PERCEPTION_REQUIRED_LABEL_UNAVAILABLE` | script 依赖的 label 不在结构中 | `blocked`，不能降级为视觉或 LLM 临时执行 |
| `PERCEPTION_REVISION_CONFLICT` | 旧 revision 试图更新新代次 | `409`，读取最新 row 后重新发起 command |

`unknown_effect`、`resource_required` 和 MCU 设备失联不自动重试。它们分别创建 reconcile 或 human blocker receipt，只有完成外部证据校验后才能恢复同一 generation。任何 drift、伪造 digest 或跨项目引用都不得通过 Foreman 手动强制 publication，必须建立新的 canonical structure/binding。

#### 4.4.5 实现顺序

1. 新增 `operator-perception-registry.ts`，封装 sync/async repository 操作、host capture adapter、digest 重算、generation comparator、CAS、receipt/audit/outbox 事务和分页 projector。
2. 扩展 `ProfessorDevelopmentRepository` 的 sync/async 方法，增加 `getPerceptionStructure`、`listPerceptionStructures`、`getScriptBinding`、`listScriptBindings`、`listReceiptsByTarget` 和按 operationId 的幂等查询。
3. 在 `professor-development-http.ts` 注册上述 canonical 路由，移除 caller 直接保存 structure/binding 的旁路。所有路由调用同一 registry service。
4. 改造 `OperatorSkills.publish()`，仅接受 structureRevisionId、bindingId、trialId 等引用，内部从 registry 和 durable trial 重建 gate 输入。
5. 更新项目聚合投影，按有界 cursor 返回 structures、bindings、promotion proofs、receipt links 和 blockers，保持旧字段兼容。
6. 增加 sync/async HTTP、host capture、同代次幂等、代次回退、digest 伪造、跨项目、旧 revision、binding mismatch、promotion drift 和 receipt 导航测试，再做 MCU 实机或记录型 drift replay。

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
| `operator_perception_structures` | `id`, `project_id`, `revision`, `status`, `machine_id`, `source_generation`, `schema_version`, `structure_revision_id`, `structure_digest`, `canonical_digest`, `capture_receipt_id`, `operation_id`, `payload`, `created_at`, `updated_at` | unique `(machine_id,source_generation,structure_revision_id)`, unique `(machine_id,structure_revision_id)`, `(project_id,machine_id,updated_at,id)`, `(capture_receipt_id)`, `(operation_id)` |
| `operator_script_bindings` | `id`, `project_id`, `revision`, `status`, `script_version_id`, `entry`, `structure_revision_id`, `structure_digest`, `required_labels`, `compatibility_digest`, `binding_receipt_id`, `operation_id`, `verified_by`, `verified_at`, `payload`, `created_at`, `updated_at` | unique `(script_version_id,entry,structure_revision_id)`, `(script_version_id,structure_revision_id)`, `(project_id,script_version_id,updated_at,id)`, `(binding_receipt_id)`, `(operation_id)` |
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

先落地 `OperatorPerceptionRegistry` 及 sync/async canonical 路由，再把 perception capture、binding、trial evidence、exception coverage 和 promotion proof 接到同一 receipt/audit/outbox 事务。`OperatorSkills.publish()` 只接受 durable 引用并从 registry、作者 run snapshot 和独立 trial 重建 gate 输入，成为唯一 publication gate。补齐结构不可变、同代次幂等、generation 回退、同代次漂移、跨项目引用、伪造 digest、binding mismatch、作者不匹配、覆盖缺失、输出失败、trial 缺失、并发修改和 legacy source 拒绝测试。项目聚合必须返回有界的 structure/binding/proof/receipt links。退出条件是任一 production publication 都能从 publication receipt 反向导航到 trial、binding、structure capture 和 MCU source generation，且旧 revision 无法更新新代次。

### Phase 9  人工阻塞

将所有 Machine 的资源阻塞映射到 `human_action_blockers`。Foreman 向用户传递付款、登录、扫码、验证码和授权说明，收到 receipt 后 reconcile 并恢复 generation。

### Phase 10  前端开发页

在前端编排下新增开发页面，展示看板、仓库、多环境、Action、Professor/组、提示词、skill registry、订阅、专家会议、晋升证明和审计时间线。生产只读，离线、空、blocked、unknown 和 pending 状态明确显示。验证 served dist。

QA/Verification Professor 还必须在开发页展示当前验收状态、publisher/reviewer/QA fork、PR head、diff digest、测试/审核/验收回执、验收标准覆盖率、问题、回答、human blocker 和重新验收入口。后端使用 `qa_task_publications`、`qa_reviewer_snapshots`、`qa_questions`、`qa_acceptances` 和 `qa_verification_receipts`，同步与异步入口共用 host-owned fork resolver，禁止调用方伪造 fork 或 run snapshot。

### Phase 11  归档和全量验收

扩展 archive schema 覆盖新表和 proof，包括 QA publication、reviewer snapshot、question、acceptance 和 verification receipt。恢复只写元数据，不含 secret，不自动执行 run，生成 credential rebind task，重建索引和 generation。运行 sync、async、HTTP、worker、前端和外部 provider 验收矩阵。

### Phase 11A  统一评论、评审、返工和人工接管

先建立 `comments`、`comment_revisions`、`review_cycles`、`review_records`、`review_receipts`、`rework_tasks` 和 `human_review_blockers` 的 additive schema 与 sync/async repository contract。评论正文只能追加，编辑必须生成 revision 链，回复必须绑定 parent comment。所有 review subject 使用统一的 subject type、stable ID、project scope、subject revision、Principal、fork digest 和 criteria digest。

随后接入共享 command service 和两套 HTTP 前缀。创建评论、回复、编辑、状态变更、创建 review cycle、提交评审、追加 recommendation、查询历史、resubmit、Foreman takeover 和专家组修改都必须执行 expected revision、Principal scope、project scope、requestId 幂等、generation/lease、durable receipt 和 audit event 检查。`changes_requested` 与 `rejected` 没有 recommendation comment 时拒绝。provider unavailable、timeout、unknown effect、stale、system failure、缺失凭据和等待人工动作只产生非失败状态，不递增有效 attempt。

当同一返工链累计三次有效失败时，原 Agent 不再自动 claim 或重试，系统持久化 `human_review_required` blocker 并交给 Foreman。人工或专家组修改必须产生新 subject revision，保存修改评论、patch/artifact digest 和 decision receipt，然后从 `submitted` 开启新的 review cycle。QA、expert meeting、work-item event、research、factory、release 和 skill 通过稳定 ID 关联统一投影，保留原始数据。归档需覆盖评论历史、review cycle/record、recommendation、rework、blocker 和 receipt，恢复不重放 run。DevelopmentPage 展示时间线、状态、attempt、fork/criteria、返工责任人、人工接管和专家组修改记录。

### Phase 11B  共享委派有向无环图

1. 为 Foreman、Professor 及其 Research、Factory、QA、会议和返工请求分配稳定的 `delegationId`。根委派保存 `rootTaskId` 和 `rootDelegationId`。子委派保存 `parentDelegationId` 并继承根标识。按项目、发送主体和 `requestId` 去重，命令摘要不一致时拒绝复用。
2. 新节点只能指向项目内已经存在的上游。父子边描述调用关系，多条依赖边分别保存 `upstreamDelegationId`、`relation` 以及被引用的 `replyId` 和可选 `artifactId`。追问绑定原答复，保留旧答复可读。上游替换答复时标记依赖旧证据的下游过期，验收和发布前重查。旧消息没有明确引用时不补造边。
3. 请求与回复正文脱敏后分开保存，保留原文格式和各自摘要。结构化结果、上下文、证据和回执使用独立引用。验证恢复后稳定 ID、引用、作用域和历史不变，不触发旧任务。退出条件包括同时间戳分页无遗漏、跨项目引用拒绝、独立分支不受过期传播影响。

### Phase 11C  运行策略与默认目录

1. 十个默认实例由静态身份 YAML 初始化。共享运行策略位于 `prompts/shared/professor-runtime.yaml`。同步和异步 seed 补齐缺失项，保留个人配置、禁用项和撤销记录。默认与自定义 Professor 使用同一套委派工具合同，调用时仍校验绑定和授权。
2. 从可信看板任务和委派来源选择默认档位。复杂实现及 Epic、Feature、User Story、Task、Sub-task 转换在绑定允许时选择支持子代理的最高可用档位。普通咨询选择当前 Harness 和模型可用的最高无子代理档位。简单问题可以直接完成。禁止用请求体或保存的低档位覆盖可信策略。无兼容档位时显式失败。
3. 由当前运行提出升级，校验租约、代次和绑定后，保留冻结上下文并启动受控后续运行。验证并发度为一时仍能继续执行，重复升级不会启动第二份工作，旧代次不能取消新运行。ACP 按会话能力协商，缺少 effort 参数的 CLI 采用原生默认值。输出记录实际协商值，档位允许子代理不代表模型实际创建了子代理。

### Phase 11D  双入口与按需读取

1. `/api/v1/delegations/` 和 `/api/async/delegations/` 共用同一处理器。写操作包括 `create`、`followup`、`dispatch`、`cancel`。创建可只排队，只有显式调度才启动 worker。身份、作用域、代次和租约来自 host。
2. 列表使用 `inbox`、`outbox`、`search`，明细使用 `get`、`reply`、`lineage`、`history`、`context`、`evidence`、`receipt`、`stale`。前端按项目选取委派和答复，使用不透明游标续读。拒绝用变更后的 revision 或其他对象的游标拼接正文。
3. Foreman 和 Professor 的 CLI 只暴露紧凑目录，按需读取指定答复和证据。Professor 的运行期 CLI 随运行销毁，ACP 的单次授权只覆盖当前 helper 的受控参数。断言增添大量无关历史不会扩大启动提示词，禁用工具、过期租约和越权身份无法读取正文或提交追问。

### Phase 11E  审批与自动发布

1. 看板转换、订阅 claim、运行快照、统一评审、QA、会议和发布均重新解析持久化锁及继承关系。当前 revision 命中 Human Lock 时，QA 和专家组只能提交 advisory。人工要求的返工、QA 或专家操作必须校验受让者和有效租约，产出结构化评论、评审及回执。锁或对象 revision 改变后旧批准失效。
2. 将 PR 的发布者与审核者 fork、验收标准、QA 回执及实际引用的上游回复纳入复验。锁定对象还须取得人类 Principal 的批准回执，随后仍执行正常发布审批。存在未答阻塞问题、过期依赖、未知效果或证据不匹配时停止。
3. 审批与发布意图在同一存储事务内提交，再调用 host 配置的 HTTP adapter。每次调用按 Vault 引用取凭据并检查 lease、generation 和候选摘要。响应丢失时按原请求查询状态，禁止重发发布或回滚。回滚目标限定为已批准版本。用注入端点分别演练成功、失败、未知、错误摘要、撤销凭据、停止、暂停及回滚。

### Phase 11F  仓库协议和外部复验

1. OAuth 配置由 host 提供。固定回调通过 state hash 查持久化会话，校验 HttpOnly cookie、有效期、项目和授权，兼容既有带 flow ID 的路径。PKCE 校验材料和令牌保存在 Vault。终态清除 verifier，重复回调返回同一回执。浏览器只允许返回同站相对路径。
2. 验证绑定时拒绝伪造凭据和已验证状态，默认 private，检查唯一主仓库、提供方、host、owner、name 和 Foreman grant。GitHub 分个人及组织创建，GitLab 保留自托管端口和子组路径。预占回执后再发送创建请求，未确认结果禁止换请求 ID 重发。对账只读并复核命名空间、远端地址和隐私状态。
3. 各项验收按第 2.5 节分别记录。操作系统窗口、固定录屏、真实 SSH 服务、Git 协议服务及注入发布端点的成功各自独立。任何失败保留原报告和复跑命令。

### Phase 11G  性能优化教授与共享实验

1. 同步和异步 seed 创建平台实例、独立组和三个可选标签订阅。验证项目专属实例、提示词层级、权限、技能版本和自适应 effort。Foreman 可独立使用普通能力或委派给 Perf，Perf 可自行写代码并与其他教授直接沟通。
2. 由用户、工作项、委派、巡检或评审风险建立课题。以真实环境、仓库、制品和数据集为基线。记录工作负载、冷启动、预热、样本、吞吐、尾延迟、资源成本和分析证据。多条实验路线独立版本化，保留失败及未采用原因。
3. 先比对输出、误差、业务属性、异常和取消语义，再测热点及端到端收益。比较不同主机、编译器、提交或实现时保留各自上下文。环境不满足可比条件时不准以该对照晋升。跨语言测量包含数据传输，跨主机另列上传和远程调用成本。

### Phase 11H  预算、评审与发布

1. 巡检使用可配置预算与间隔，无显著变化时不唤醒 LLM。普通建议为 advisory，强制预算违规关联 PR、运行和结构化评论并进入返工。必需指标缺失时不能判为通过。以新 revision、重测及独立评审验证修复。
2. 将验证、测量、基线、比较、提案及不可变实现关联至同一制品。重要技术栈迁移另需架构评审、数据迁移与回滚方案及人类 Principal 审批。禁止 Perf 代签 QA、解除 Human Lock 或调用生产写入、急停与回滚。
3. 沿用发布流水线校验候选、审批、generation、lease 和最新证据。仅发布确认之后允许激活。由受控 Machine 对原生扩展执行加载与卸载，并保存对应回执。撤销或回滚必须重新确认目标已获批准，未知效果保留原始请求等待核验。

### Phase 11I  自适应执行与恢复

1. 在同一逻辑合同下独立登记普通、环境专用及业务专用实现。对目标主机和每次调用验证兼容性、资源、健康、授权、版本和制品摘要。根据输入规模、负载、实测成本和策略确定选择，记录切换理由、稳定窗口和排除项。不得逐次请求模型。
2. 执行锁定实现 revision 和代次。实际调用失败后只对可证实无效果的纯计算或同一已验证幂等协议执行降级。外部写入、超时失联及未知结果禁止自动重放。恢复时保留历史，重新核验凭据和主机能力。
3. 开发页面按项目展示课题、工作项、测量、趋势、基线、预算、回归、候选、实现、兼容性、选择及回执。对照不同实现时区分实测、预测、无收益和证据不充分。检查离线、权限不足和项目切换时的数据隔离。

### Phase 11J  Noodle 学习候选和 Skill 评测

1. 先建立 evolution study 和 proposal 的稳定 ID、目标、预算、停止条件、source revision 和 lineage。pstack 导入的 skill 仍从 provenance、digest 和依赖开始，来源不能直接授予 active 权限。
2. Skill evaluation 必须固定输入/输出合同、代表性和边界样本、差分结果、权限与 secret redaction、资源/取消/超时、回归矩阵和评测器版本。评测器异常、provider unavailable、缺凭据和 unknown effect 不计作业务失败，但必须形成诊断记录。
3. Trial 结果只能进入独立 review。版本有引用、运行 snapshot、专家 fork 或订阅时不得 trash。实现文件稳定后，将新增 learning、skill-evaluation 和 evolution 测试注册到第 7 节和 `spec/system/testing.md`。

### Phase 11K  知识图和确定性调度

1. Knowledge fact 保存原始来源、source digest、revision、freshness、scope、confidence、contradiction 和引用回执。新事实与旧事实冲突时保留两者，禁止用模型摘要覆盖原事实。查询按项目和 Principal 隔离。
2. Schedule snapshot 保存候选集、容量、WIP、预算、优先级、公平性、lease、generation、deduplication key 和 selection reason。调度使用稳定策略，不能因模型建议越过容量、租约或 Human Lock。
3. 调度恢复时从 snapshot 和 durable receipt 继续，重复 requestId 返回既有结果。资源不足、人工等待、凭据缺失和 unknown effect 保持明确状态。新增 scheduling-snapshot 和 knowledge 测试后才能关闭本阶段。

### Phase 11L  对抗评审与异常诊断

1. Adversarial reviewer 使用冻结的 reviewer fork，从被审结论之外寻找伪造证据、scope escape、旧 revision、错误输入、资源耗尽、并发、降级和恢复反例。高风险发现阻止 active、accepted 或 publication。
2. Diagnostic case 遵循 `symptom → facts → unknowns → hypotheses → replay → counterevidence → repair candidate → independent verification → close/escalate`。未知项不能被默认解释为无异常，可能副作用的修复必须先 reconcile。
3. 诊断、对抗评审和普通 review 共享 comment、review cycle、receipt、Human Lock 和 archive contract。实现 diagnostic、adversarial-review 和 restore/replay 测试后再更新状态表。

### Phase 11M  自我进化发布边界

1. Noodle 生成的重复流程必须转为受控 Script 或 Skill，并经过唯一 `OperatorSkills.publish` promotion gate。Noodle 不能直接写 production、激活未批准 skill、修改平台安全规则或绕过人工审批。
2. candidate 进入 publication 前必须绑定 source/artifact digest、compatibility、evaluation、adversarial review、QA、Human Lock 和 Foreman approval。归档恢复重新验证环境、凭据、Machine 和依赖，不重放已完成实验。
3. 本阶段的验收必须区分 fixture、真实运行、外部 provider、跨主机和 production replay。没有独立测试和 durable evidence 时保持 `partial` 或 `external-pending`。

### Phase 11N  Creative Vision、Idea 与 advisory 边界

1. 建立 `professor.creative_vision` 默认实例和 `creative_vision` kind。默认 prompt 必须说明它可以提出创意方案和建议，但不能把建议当作事实、批准、QA 结论或生产授权。Professor 的自定义 prompt、订阅和 domainType 绑定都必须通过 host-owned revision、digest、scope 和审计链。
2. 建立 Idea 与 `creative_advisory` 的同步/异步持久化和 HTTP contract。Idea 具备稳定 ID、project scope、domainType、revision、digest、source refs 和 lineage。advisory 具备独立 advisor fork、criteria digest、epistemic label、evidence/assumption/unknown 集合、recommendation、risk 和 receipt。`observed_fact` 与 `source_claim` 必须有可导航来源，其余标签不能被下游转换成事实。
3. 由 host 根据 domainType、项目订阅、标签、仓库和工作项事实确定路由。未注册、冲突或缺乏 scope 的 domainType 进入 `needs_clarification`，不得静默路由。advisory 只能影响研究、设计或返工建议，不能改变 Human Lock、QA、Foreman 或 Principal 的最终决策。
4. 将 Idea、advisory、来源、评论、评审、run snapshot、fork、receipt 和 archive/restore 接入统一归档。恢复保留稳定 ID、revision、digest、epistemic label 和历史，不重放模型调用，不自动重新路由，外部来源失效时创建 reconcile 或 rebind task。
5. 在真实模型验收前只允许 deterministic fixture 或记录型 provider。外部验收必须记录 provider、model ID/version、prompt digest、sampling 参数、seed（如可用）、输入/输出 digest、人工或 QA 复核和事实性/重复性/多语言结果。没有真实模型证据时，系统状态保持 `partial` 或 `external-pending`。

### Phase 12  交付编排和回归证据

Phase 12 是发布阶段，不增加新的产品功能。它负责在全部实现阶段完成后闭合证据链。

1. Run `bun run docs:check` after every specification or test-map change.
2. Run focused backend suites for the phase and save their output under the phase evidence directory.
3. Run `bun run check:web` and the frontend DevelopmentPage tests. Build the served frontend and verify the served `frontend/dist` against the same source revision.
4. Run `bun run verify:bun`. If a named existing flaky test fails, rerun that file in isolation, record the failure classification and do not call the full suite green unless the full command passes.
5. Run restart, cancel, provider, archive restore and unknown-effect drills. These are required evidence, not optional smoke tests.
6. Review `git status`, restore unrelated generated artifacts, commit each phase with a Conventional Commit title and push the complete series only after the final validation succeeds.

The release record must list every registered gap from G-01 through G-18 and the Phase 11B–11N integration checks as `closed`, `partial`, `blocked` or `external-pending`. A result of `external-pending` is allowed only for explicitly unavailable CrossDesk, provider, Lean, model or production infrastructure and must include the exact missing prerequisite and a replay command.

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
- 验收：`backend/tests/formalization-fixtures.test.ts#formal promotion proof enumerates every exception exactly once and binds all fences`
- 验收：`backend/tests/formalization-fixtures.test.ts#formal proof rejects missing, misclassified, or unknown exception coverage`
- 验收：`backend/tests/formalization-fixtures.test.ts#proof digest and generation fence reject post-check edits`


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
- `backend/tests/ssh-core.test.ts`
- `backend/tests/ssh-machine.test.ts`
- 验收：`backend/tests/professor-development-store.test.ts#development archive redacts credentials, validates its digest and remaps project IDs`
- 验收：`backend/tests/professor-development-store.test.ts#async archive capture and restore share the same contract`
- 验收：`backend/tests/professor-development-store.test.ts#archive v2 captures operational proof tables and creates durable rebind tasks`
- 验收：`backend/tests/professor-development-store.test.ts#archive v1 remains importable and is upgraded during restore`
- `backend/tests/operator-promotion-integration.test.ts` 和 `frontend/tests/development-page.test.tsx` 分别覆盖晋升流程和前端投影。
晋升验收必须证明直接调用 `OperatorSkills.publish()` 缺 proof 会拒绝，完整 proof 可以发布，结构 revision 改变、author context 改变、output postcondition 失败、unknown/resource 动作错误和 legacy inline source 都会拒绝。同步与异步入口必须得到同一 gate 结果。

#### 7.1.1 本轮分阶段复验

以下映射标明每阶段应运行的用例。只有实际运行记录可作为通过证据。文件中按前缀或存储类型参数化的用例须执行整个文件，保留各参数的独立结果。

**Phase 11B**

- 验收：`backend/tests/delegation-failures.test.ts#sync delegation writes roll back every child row and converge on one concurrent request`
- 验收：`backend/tests/delegation-failures.test.ts#async delegation writes roll back every child row and converge on one concurrent request`
- 验收：`backend/tests/delegation-failures.test.ts#disk restart preserves three explicit upstream replies and paginated Markdown bytes`
- 验收：`backend/tests/delegation-query.test.ts#delegation keyset pages traverse 1,005 equal timestamps exactly once and keep bodies out of indexes`
- 验收：`backend/tests/delegation-archive.test.ts#sync delegation archive preserves exact replies, lineage and scoped rebinds without replay`
- 验收：`backend/tests/delegation-archive.test.ts#async delegation archive preserves exact replies, lineage and scoped rebinds without replay`
- 验收：`backend/tests/qa-professor-http.test.ts#an explicit upstream reply supersession invalidates QA before publication without affecting an unrelated run`

**Phase 11C**

- 验收：`backend/tests/professor-defaults.test.ts#mailbox defaults are shared across present and future Professor kinds with fixed permissions`
- 验收：`backend/tests/professor-execution-policy.test.ts#ordinary delegation uses explicit Harness no-subagent metadata`
- 验收：`backend/tests/professor-execution-policy.test.ts#all board work-item transformations default to complex execution`
- 验收：`backend/tests/professor-harness.test.ts#Professor worker follows a Harness-requested escalation exactly once with frozen context at concurrency one`
- 验收：`backend/tests/professor-harness.test.ts#Professor ACP negotiates the first live model tiers and preserves exact final reply bytes`
- 验收：`backend/tests/professor-runtime.test.ts#live leases fence recovery, stale cancellation and competing escalation transitions`

**Phase 11D**

- `backend/tests/delegation-http.test.ts` 在两个前缀下验证排队、一次调度、原文、追问、身份伪造、跨项目、旧代次和绑定撤销。
- 验收：`backend/tests/foreman-delegations.test.ts#Foreman delegation discovery follows claim, plan and consultation fences and never traces a raw result`
- 验收：`backend/tests/professor-delegation-mailbox.test.ts#Professor CLI Harness reads Research lineage, unabridged reply, context and evidence, then asks a direct followup`
- 验收：`backend/tests/professor-delegation-mailbox.test.ts#A thousand unrelated DAG entries do not grow Professor CLI prompts or launch history readers`
- 验收：`backend/tests/professor-delegation-mailbox.test.ts#Live Professor mailbox rejects actor forgery, project escape, disabled tools and stale leases`
- 前端运行 `bun test ./frontend/tests/delegation-mailbox.test.tsx`，用例 `mailbox keeps original text and pins a reply across opaque cursors, rejecting revision drift` 检查锁定答复和跨游标续读。

**Phase 11E**

- `backend/tests/development-subscription-http-integration.test.ts` 覆盖两套看板入口、继承、自动 claim 及批准版本检查。`backend/tests/factory-release-injection.test.ts` 按两个前缀执行临时 Vault 和本机 HTTP 发布端点演练。
- 验收：`backend/tests/human-lock-actions.test.ts#only a current scoped QA lease can attach an advisory receipt and only the person can approve`
- 验收：`backend/tests/human-lock-actions.test.ts#human rejection returns a structured recommendation to the original publisher and advances one revision`
- 验收：`backend/tests/expert-meetings-http.test.ts#locked expert votes are advisory review records with durable comments and cannot promote a task`
- 验收：`backend/tests/qa-professor-http.test.ts#Human Lock requires real human decisions, advisory QA cannot publish and old approvals cannot survive a new revision`
- 验收：`backend/tests/factory-release-pipeline.test.ts#sync approval and publication intent commit in one repository transaction`

**Phase 11F**

- 在配置第 2.5 节所列外部环境后执行 `backend/tests/ssh-machine-openssh-external.test.ts`、`backend/tests/crossdesk-local.test.ts` 和 `backend/tests/crossdesk-library.test.ts`。必须确认实际命中了外部测试，跳过或未注册的条件用例不计为通过。
- `backend/tests/git-provider-inventory.test.ts` 运行 GitHub 和 GitLab 在两个 HTTP 前缀下的四组端到端协议用例。以同一服务收到的实际 POST 数和后续 GET 结果判断是否重放。
- 验收：`backend/tests/git-provider-adapter.test.ts#Git provider POST with a truncated response or upstream error has unknown effect`
- 验收：`backend/tests/project-repositories.test.ts#self-hosted GitLab retains its HTTPS port and subgroup scope`
- 验收：`backend/tests/professor-development-http.test.ts#repository OAuth PKCE callback stores only a vault identity`

### 7.2 缺口到验收矩阵

下表是实现阶段必须新增或扩展的测试族。测试名称可以按仓库现有命名调整，但每个缺口都必须保留对应的可执行证据，不得只写静态断言。

| 缺口 | 测试族 | 最小场景 |
|---|---|---|
| G-01 | `professor-development-http.test.ts`, `development-work-items.test.ts` | legacy/canonical 同语义、todo 绕过拒绝、manual/meeting receipt、revision CAS、sync/async parity |
| G-02 | `expert-meetings.test.ts`, `professor-development-http.test.ts` | host snapshot、伪造 fork 拒绝、消息 sequence、重复 approve、绑定 work item 原子转换 |
| G-03 | `professor-auth-routes.test.ts`, `professor-development-http.test.ts` | project/group scope、production write 三层拒绝、worker principal、audit receipt |
| G-04 | `professor-runtime.test.ts`, `professor-harness.test.ts`, `professor-development-http.test.ts` | 默认 Harness adapter、独立 session namespace、重启恢复、取消、terminal receipt 幂等 |
| G-05 | `development-subscriptions.test.ts`, `professor-claim-worker.test.ts` | outbox 触发、claim-to-run receipt、完成/失败/blocked/unknown、lease 过期重派 |
| G-06 | `development-environments-actions.test.ts`, `mao-action-runtime.test.ts` | output schema、artifact digest、unknown reconcile、rollback、tag order、cancel/drain |
| G-07 | `operator-skills.test.ts`, `operator-promotion-integration.test.ts` | 独立重算 proof、篡改 output/author/trial/structure 拒绝、publication 原子性 |
| G-08 | `operator-perception-registry.test.ts`, `operator-promotion-integration.test.ts`, `professor-development-http.test.ts` | host capture 重建 digest、同代次幂等、generation 回退/漂移、binding CAS、跨项目拒绝、sync/async parity、项目聚合 receipt links、结构→binding→trial→promotion→publication 导航 |
| G-09 | `professor-development-store.test.ts`, `professor-development-http.test.ts`, `delegation-archive.test.ts` | 新表归档、secret redaction、ID remap、restore order、rebind task 状态机 |
| G-10 | `project-repositories.test.ts`, `git-provider-inventory.test.ts`, `git-provider-adapter.test.ts`, `git-identities.test.ts` | callback 重放、重启、verify、private create、provider reconcile、Vault revoke |
| G-11 | `development-page.test.tsx`, `delegation-mailbox.test.tsx`, `web-runtime-settings.test.ts` | 完整聚合投影、生产只读、offline/empty/blocked/unknown/pending、served dist |
| G-12 | `operator-promotion-integration.test.ts`, `formalization-fixtures.test.ts` | 异常全集穷举、未知落点、责任归属、output contract、generation fencing、proof digest |
| G-13 | `unified-review.test.ts`, `unified-review-http.test.ts`, `professor-development-archive-professor.test.ts`, `professor-review-archive.test.ts`, `unified-review-rework.test.ts`, `development-page.test.tsx` | 任意 subject 的评论/回复/编辑 revision、review cycle 唯一性、recommendation comment、publisher-bound rework、有效失败计数、三次失败人工接管、非业务故障排除、Principal/revision/fork/criteria/lease/idempotency parity、专家组新 revision、归档恢复和前端状态展示 |
| G-14 | `ssh-core.test.ts`, `ssh-machine.test.ts`, `ssh-machine-http.test.ts`, `ssh-machine-archive.test.ts`, `ssh-machine-openssh-external.test.ts` | native-free SSH Core、host-key pin、Vault reference、typed operation、SSH Machine 独立 server identity、skill/script fencing、ProjectTransferService 暂存校验与原子 rename、unknown effect reconcile、CLI/HTTP parity、归档脱敏和 credential rebind |
| G-15 | `professor-domain.test.ts`, `professor-defaults.test.ts`, `professor-runtime.test.ts`, `professor-config-http.test.ts`, `professor-development-http.test.ts` | 默认 prompt `1.0.0`/stable ID/digest/audit、host digest 重算和 revision CAS、global/group/professor/project/repository/work-item precedence、disabled/latest revision、run snapshot prompt lineage、sync/async parity、archive/restore 与 lazy catalog metadata-only contract |
| G-16 | `performance-benchmark.test.ts`、`performance-review.test.ts`、`performance-release.test.ts`、`performance-store.test.ts` | 见下方九组场景及其外部运行条件 |
| G-17 | `backend/tests/learning-http.test.ts`, `skill-evaluation.test.ts`, `skill-evaluation-http.test.ts`, `skill-scheduling.test.ts`, `adversarial-review.test.ts`, `diagnostic.test.ts`, `self-evolution-acceptance.test.ts`, `performance-harness.test.ts`, `professor-delegation-mailbox.test.ts` | 受控 learning/evaluation/scheduling/adversarial/diagnostic HTTP、archive、Human Lock、sync/async parity 和实际 Harness mailbox fixture。真实模型效果、provider、生产调度和长期知识质量仍需单独验收 |
| G-18 | `backend/tests/idea-http.test.ts`, `backend/tests/development-domain-routing.test.ts`, `backend/tests/prompt-catalog.test.ts`, `backend/tests/professor-defaults.test.ts`；待实现 `creative-advisory.test.ts`, `creative-advisory-archive.test.ts`, `development-page.test.tsx` 扩展 | 当前 Idea CRUD、domainType routing、Creative Vision prompt/seed、revision、derive、archive remap 的局部证据；待补 advisory epistemic labels、source/assumption/unknown 保留、QA/Foreman/Human Lock advisory-only 边界、sync/async parity、完整 archive/restore、项目隔离和前端投影。真实模型质量、事实性、多语言和 provider 稳定性必须单独外部验收 |

每个测试族都应同时覆盖正常路径和至少一个中断点。涉及外部系统的场景使用可重放 fake provider 或记录型 fixture，并明确标注未执行的真实 provider 验收。

#### G-16 性能专项验收

| 场景 | 可复验入口 | 判断依据 |
|---|---|---|
| 1、2 Python 及 Bun 热点重写 | `backend/tests/performance-native-external.test.ts` 和 `examples/performance/run.ts` | 在有 Python、Bun、Rust 工具链的实际 x64 主机运行。校验相同帧输入、跨语言输出、库摘要和实际开销，分别报告内核与端到端结果 |
| 3、4 自适应与安全降级 | 检查策略与实际 Machine 调用的选择回执 | 改变硬件、输入规模、资源与依赖，观察稳定窗口、版本锁定、已批准候选之间的降级和未知效果对账。兼容性夹具不证明真实 GPU 加速 |
| 5 性能回归 | `backend/tests/performance-benchmark.test.ts`、`backend/tests/performance-review.test.ts` | 等价但变慢的 PR 触发强制预算，原作者返工，下一 revision 重测 |
| 6 无端到端收益 | `backend/tests/performance-benchmark.test.ts` | 局部加速被序列化成本抵消，保留原实现与不采用原因 |
| 7 MAO 自身优化 | `tools/benchmark-mao-archive.ts`、`backend/tests/performance-mao.test.ts` | 项目归档查询对比扫描与索引，验证完整归档逐字节一致。分别记录 SQL 读取、完整捕获和无收益样本 |
| 8 跨主机实验 | `backend/tests/ssh-performance-external.test.ts` | Windows 经 SSH Machine 传输帧差项目，在本机 WSL Ubuntu 运行受控 Python 任务并收回七个原始样本。比对本地结果并验证远程不可用与对账 |
| 9 权限和恢复 | `backend/tests/performance-http.test.ts`、`backend/tests/performance-store.test.ts` | 比较同步和异步权限、错误、幂等、脱敏和归档。恢复后不自动重跑或继承原主机的激活许可 |

- 验收：`backend/tests/performance-review.test.ts#local Git PR with equivalent quadratic code breaches budget, returns to its author and passes a measured replacement revision`
- 验收：`backend/tests/performance-benchmark.test.ts#case 6 retains the incumbent when a faster kernel introduces expensive end-to-end serialization`
- 验收：`backend/tests/performance-mao.test.ts#sync MAO archive limits SQL materialization without changing a byte`
- 验收：`backend/tests/performance-mao.test.ts#async MAO archive limits SQL materialization without changing a byte`

### 7.3 完成定义

只有同时满足以下条件才算闭环完成。

- 每个实现引用指向真实声明，测试映射指向真实可执行用例。
- sync 和 async 入口提供等价权限、状态机、错误码、审计和 receipt。
- 重启、取消、并发修改、provider 失联、unknown effect、resource required、schema drift 和凭据撤销演练通过。
- `OperatorSkills.publish()` 是唯一 production promotion 入口，promotion proof 可独立重算。
- Professor 默认高权限可用，但 production write、未授权外部 Git 和越权项目写入均拒绝。
- 重复任务保持 script-primary，Agent 只在后台维护或处理异常。
- pstack 导入有 provenance 和 review，个人 skill 可隐藏、回收和恢复，共享 skill 不可被个人删除。
- Noodle 自我进化只有在 evolution study、Skill evaluation、knowledge provenance、schedule snapshot、adversarial review、diagnostic replay、QA/Human Lock、archive/restore 和 publication evidence 全部通过后，才可标记为 closed。仅有 pstack 导入、skill trial、调度单测或模型总结不得宣称 Noodle 闭环。
- 看板、仓库、环境、Action、会议和审计可从项目页面互相导航，并显示稳定 ID、revision、digest 和 receipt。
- Prompt 闭环必须额外满足每个已启用默认 Professor（包括 Creative Vision Professor 接入后）的 identity prompt 均有 `1.0.0`、稳定 revision ID、host-owned digest 和 seed audit。Foreman 总 catalog 只返回 metadata，详细 prompt/skill 按任务懒加载并记录 digest。任何运行的 snapshot 都必须列出实际生效 prompt layer IDs、revisions、versions，归档恢复保留同一 lineage，旧 snapshot 不得因后续 prompt revision 改写。
- 委派读取必须从明确的项目、委派和回复 ID 取回上下文。关键上游过期、权限撤销或租约失效时禁止沿用原结论。
- 所有可评审 subject 共用评论、评审、返工和人工接管合同。评论正文 append-only，编辑保留 revision 链，评审绑定 subject revision/fork/criteria，三次有效失败后停止自动化并创建 human review blocker，人工或专家组修改必须产生新 revision 并重新开启 review cycle。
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




