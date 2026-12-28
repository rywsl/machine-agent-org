# 工厂状态、指标与事件流

## 1. 目的与范围

区分 Registry 的历史状态、业务当前待办与服务就绪。前两类服务运营排查，接流量前应读取[就绪探针](daemon.md)。

## 2. 依赖

- 实现：`backend/src/legacy/status.ts#factoryStatus`
- 实现：`backend/src/legacy/status.ts#remoteFactoryStatus`
- 实现：`backend/src/legacy/status.ts#renderMetrics`
- 实现：`backend/src/legacy/station-metrics.ts#stationMetrics`
- 实现：`backend/src/event-stream.ts#eventStreamResponse`
- 实现：`backend/src/sqlite-event-log.ts#sqliteEventIndexes`
- 实现：`backend/src/sqlite-event-log.ts#sqliteLogQuery`
- 实现：`backend/src/log-owners.ts#LogOwners`
- 实现：`backend/src/server.ts#webLogVisibility`
- 实现：`backend/src/server.ts#scopedEventVisible`
- 实现：`backend/src/interaction-log-query.ts#readInteractionLogPage`
- 实现：`backend/src/interaction-log.ts#interactionLogSchema`
- 实现：`backend/src/interaction-log.ts#createInteractionLogSync`
- 实现：`backend/src/interaction-log.ts#appendInteractionFragmentSync`
- 实现：`backend/src/interaction-log.ts#upsertInteractionOperationSync`

## 3. 接口

`bun run factory status` 输出 JSON，`bun run factory metrics` 输出 Prometheus 文本。`factory metrics station STATION METRIC` 支持 `--since` 和 `--until` 时间边界。`GET /api/v1/events` 提供 SSE，异步模式也提供 `/api/async/events`。

## 4. 数据格式

- `pendingActions` 为当前人工待办，`foremanInbox` 汇总排队与已认领消息。`wakes.done`、`wakes.failed` 反映历史。`alerts` 给出当前告警。
- `mao_up` 反映租约，`mao_jobs`、`mao_runs`、`mao_changesets`、`mao_wakes`、`mao_safe_mode` 和 `mao_alerts` 为状态指标。`mao_spend_usd_total` 与 `mao_foreman_sessions_total` 为累计量。
- 工位指标可取 `success_rate`、`gate_reject_rate`、`cost_per_run_usd`。SSE 用序号作 `id`，统一事件名 `mao.event`，JSON 数据的 `type` 表示具体事件。

## 5. 行为

本地状态查询只读配置的工厂与业务库，未初始化时不创建备用文件。远程聚合通过共享查询读取状态。指标标签排序并转义，工位统计依据有效版本、独立运行样本和已保留的 Gate 历史。

事件流先发送连接注释，按 `Last-Event-ID` 或 `cursor` 后的序号分页回放，每页最多 128 条。默认日志 API 返回交互主记录，一次请求和完整回复只占一行，主记录直接带请求消息、回复消息、状态和子项计数。原始业务事件仍保留在审计流中，使用 `include_raw=1` 显式读取。逐条按权限判断可见性，对输出做投影。空闲连接通过本地通知和周期查询接续跨进程写入，并发送心跳。取消后解除订阅。

同步和异步 SQLite 的工区首页、日志和分类分页先按序号读取一个有界窗口，批量解析当前会话、项目、运行和故障复查的实际归属。可见项不足时，用归属索引从已检查的序号接续查找。多种来源命中同一事件时按序号去重。分类与权限检查在输出前仍须执行，双端连接、全局计划模式、历史字段别名和复查工位保留各自的可见规则。不能因无关历史太长而漏掉可见事件。归属缓存只用于单次分页请求，长连接不复用。

同步模式下，普通事件依次按实际业务系统 ID、项目 ID、运行所属的业务系统校验权限，兼容驼峰和下划线字段。带有明确系统归属的普通事件要求该系统授权，项目授权不扩大到整个系统。分页、增量和 SSE 回放遵守相同的可见性规则。

SQLite 首次升级根据已有记录建立表达式和部分索引，重复启动复用索引。日志按序号向前翻页或按 `since` 增量读取，返回项保持时间正序。分页首次读取的窗口至少容纳一页加一条记录，用额外一条可见记录判定能否继续翻页。Web 端初始化时以首页的全局事件游标为下界，避免在可见事件稀疏时重复读取已经检查过的区间。

### 5.1 交互主记录和碎片覆盖矩阵

人类可读日志以 `interaction_logs` 的一行作为一次请求或一次完整操作的主记录。主记录保存完整请求、完整回复、状态、开始和结束时间，以及可直接跳转的 `interactionId`、`turnId`、`requestMessageId`、`replyMessageId`、`runId`、`unitRunId`、`attempt` 和 `sessionId`。流式文本写入 `interaction_log_fragments`，工具或外部操作写入 `interaction_log_operations`。详情页可以展开子项，日志列表不会把每个 stream chunk 显示成独立对话。

主记录必须通过已有业务标识建立父子关系。`hash` 只用于幂等、去重或安全校验，事件 `seq` 只用于排序和游标，时间只用于展示和范围查询。它们都不能作为请求、回复或操作之间的关系键，也不能用相邻事件猜测父记录。

| 事件链 | 当前覆盖 | 直接父标识 | 记录方式 |
| --- | --- | --- | --- |
| Foreman 请求、回复、`foreman.reply.delta`、`foreman.session.text.delta`、暂停、取消、失败 | 已实现 | `foreman_outbox.id`、请求消息 ID、回复消息 ID、`turnId` | 主记录加 fragments，状态更新写回主记录 |
| Operator 文本流、工具和终端调用 | 已实现 | `unitRunId`、`attempt`、`sessionId`、`callId` 或已有操作 ID | 主记录加 fragments 和 operations |
| `service.submit.started`、`service.submit`、`service.fetch` | 待接入 | `job_id`、operation key | 主记录加状态历史和 operations，不能按事件相邻关系合并 |
| `sink.claimed`、`sink.published`、`sink.verified`、`sink.unverified` | 待接入 | `job`、`receipt` | 主记录加投递状态和回执 fragments |
| `ingress.authenticated`、`ingress.validated`、`ingress.material.created`、`ingress.queued` | 待接入 | `request_id`、`run_id` | 主记录保存入站请求和排队结果，敏感字段继续脱敏 |
| `human-action.created`、`human-action.updated` | 待接入 | 人工事项 `id` | 主记录保存事项生命周期，更新事件作为状态历史 |
| `harness.profile.verification.requested`、`harness.profile.verification.completed` | 待接入 | profile `id` | 主记录保存验证请求、结果和错误 |
| `delivery.completed`、`delivery.failed` | 待接入 | delivery ID、尝试 ID | 主记录保存投递请求、尝试和最终回执 |
| `machine.run.claimed`、`machine.run.completed`、`machine.run.failed` | 待接入 | `runId`、`unitRunId`、`attempt` | 主记录保存运行输入、输出、错误和状态历史 |
| `operator.script.*`、`operator.machine.*`、`operator.browser.*`、`operator.mcu.*` 的 started/progress/finished | 待接入 | `unitRunId`、`attempt`、`callId` 或 `effectId` | 主记录下的 operations，progress 作为 fragments |

“已实现”只表示代码路径已经写入 canonical 表并有查询投影。其他链目前仍可通过原始 `business_events` 审计，但不能把已有原始事件描述成已完成的 canonical 聚合。新增链应先登记稳定父标识，再接入同一 writer 和验收测试。

历史迁移只使用表中已经存在的稳定 ID。Foreman 旧记录通过 `foreman_outbox.id`、请求消息 ID、回复消息 ID 和 `inboxId` 回填，并以 `legacy_inferred` 区分迁移结果。无法唯一关联的历史事件不得用 hash、seq、时间窗口或相邻事件强行归并，应保留为原始事件并标记 `legacy_unresolved`，等待后续人工或专门迁移处理。实时新写入不得使用 `legacy_inferred`。

## 6. 错误

当前错误级告警使状态命令返回 1。未知工位指标或倒置的时间窗口报 `QUERY_DENIED`。受限身份只能看授权范围的事件。

## 7. 验收测试

- 验收：`backend/tests/sqlite-event-log.test.ts#SQLite indexes legacy events and resolves sparse log pages without scanning unrelated history`
- 验收：`backend/tests/sqlite-event-log.test.ts#SQLite category candidates preserve review exclusions, error fields and sequence order`
- 验收：`backend/tests/sqlite-event-log.test.ts#SQLite keeps conflicting legacy hints for the original authorization checks`
- 验收：`backend/tests/sqlite-event-log.test.ts#synchronous logs and SSE authorize system, project and run ID values across page boundaries`
- 验收：`backend/tests/sqlite-event-log.test.ts#synchronous SQLite log pages resolve current ownership before projecting scoped events`
- 验收：`backend/tests/sqlite-event-log.test.ts#asynchronous SQLite log pages resolve current ownership before projecting scoped events`

- 验收：`backend/tests/status.test.ts#terminal Foreman history and active work are independent of human actions and health`
- 验收：`backend/tests/status.test.ts#emits the documented Prometheus families with sorted and escaped sample labels`
- 验收：`backend/tests/status.test.ts#station metrics use distinct scoped Run samples and persisted Gate history`
- 验收：`backend/tests/api.test.ts#replays multiple event pages and streams writes from a separate SQLite connection`
- 验收：`backend/tests/security-boundary.test.ts#scoped SSE filters foreign events and redacts event payloads`
- 验收：`backend/tests/interaction-log-query.test.ts#canonical interaction projection keeps request and reply in one readable record`
- 验收：`backend/tests/interaction-log-query.test.ts#web logs expose canonical interaction rows and keep raw events opt-in`

## 8. 错误示范与正确示范

错误示范是看到历史失败次数非零就重启服务。正确做法是检查当前告警、就绪、相关运行与仍在等待的人工动作。

## 9. 风险与注意事项

事件流经过范围过滤，客户端看到的序号可以不连续。重连使用最后处理的序号，按事件标识去重。
