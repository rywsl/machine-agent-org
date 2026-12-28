# 厂长对话、计划与轨迹

## 1. 目的与范围

对话记录保留轮次起点、触发来源、计划评审和执行关联。用户可以在原会话继续工作，重启后仍能区分草案与已授权执行。

## 2. 依赖

- 实现：`backend/src/web-run-recovery.ts#recoveryState`
- 实现：`backend/src/web-run-recovery.ts#runRecoveryWindow`
- 实现：`backend/src/web-run-recovery.ts#operatorAttention`

- 实现：`backend/src/foreman-plans.ts#nextForemanPlan`
- 实现：`backend/src/foreman-plan-turn.ts#ForemanPlanTurn`
- 实现：`backend/src/foreman-timeline.ts#projectForemanTimeline`
- 实现：`backend/src/foreman-timeline.ts#readForemanTimeline`
- 实现：`backend/src/foreman-talk-source.ts#projectForemanTalkSources`
- 实现：`backend/src/interaction-log.ts#createInteractionLogSync`
- 实现：`backend/src/interaction-log.ts#createInteractionLogAsync`
- 实现：`backend/src/interaction-log-query.ts#readInteractionLogPage`

## 3. 接口

按轮次读取历史与时间线。日志主记录是一次完整交互，使用 `interactionId` 作为稳定标识，并直接提供 `turnId`、`requestMessageId` 和 `replyMessageId`。原始流片段属于交互的诊断子记录，不作为默认日志行。Foreman timeline 仍可按 `inboxId` 查询，去重后接受 1 至 80 个非空标识，每个最长 192 字符。`after` 默认 0，只接受十进制非负安全整数。`limit` 接受 1 至 1000 的整数，默认 200。

## 4. 数据格式

计划含 `inboxId`、`version`、`body`、`entries`、`status`、`nativeReview`，执行时关联 `executionInboxId`。决策以 `scopeKey` 和 `decisionKey` 定位。交互日志含 `interactionId`、`kind`、`turnId`、`requestMessageId`、`replyMessageId`、`requestText`、`replyText`、`status`、`startedAt`、`completedAt`、`failureReason`、`fragmentCount` 和 `operationCount`。时间线返回 `items`、`cursor`、`hasMore`。

## 5. 行为

同一故障的跟进、关联重试和重建在对话中保留一条「正在自动恢复」消息。进展随修复、重跑、等待和验收更新。展开处理记录可查看每轮回复和操作，需用户处理的内容自动展开。历史对话按同一故障归并。不同项目和独立任务保持分开。任务列表根据正在处理的收件箱、有效复查、关联验证运行和验收证明显示业务进展。原运行的失败或取消状态保留在详情里，单独的会话完成回执不表示业务成功。

1. 按轮次开始时间显示对话。保留暂停轮次及轨迹，普通窗口排除已取消的来源与回复。
2. 方案可以是 `draft`、`ready` 或 `withdrawn`。评审撤回后清理原评审凭据，只有新提案才能再次就绪。已确认的候选方案进入 `executing`，恢复时检查执行归属。
3. 时间线批量核对轮次的原始消息及可见范围，默认按交互主记录返回完整请求、完整回复和状态。工具、邮箱和流片段挂在主记录下，展开诊断时才读取子项。兼容历史 `inbox_id`。Web 每页最多读取 1000 条，轮次集合或范围改变时重新加载。需要原始事件时使用日志 API 的 `include_raw=1`。

当父运行仍在进行且工位等待资源时，列表与详情也展示未解决故障的当前进展。只有与当前故障收件箱匹配且没有唤醒的复查可标记等待。取消这次复查后返回 `unresolved` 和 `recheckCancelled=true`，后续处理、验证和验收进展优先。取消复查不会取消业务运行。

## 6. 错误

仪表盘将当前失败及其阻塞信号按运行去重。自动恢复期间与已关闭的阻塞信号留在日志，产线调整区不重复告警。若同一运行还有未解决的其他阻塞，仍计为异常。

过期评审不能覆盖已批准的方案，也不能执行已转交给其他轮次的批准。无效时间线参数无法形成查询。

## 7. 验收测试

- 验收：`backend/tests/foreman-talk-source.test.ts#sync projects only safe fault codes belonging to the originating Operator attempt`
- 验收：`backend/tests/foreman-talk-source.test.ts#async projects only safe fault codes belonging to the originating Operator attempt`

- 验收：`backend/tests/foreman-plan-turn.test.ts#orders Foreman turns by when they began while their replies and status change`
- 验收：`backend/tests/foreman-plan-turn.test.ts#recovering the original planning turn cannot execute a transferred approval`
- 验收：`backend/tests/foreman-plans-api.test.ts#async recovery dispatches no paused approval and resumes only its original inbox`
- 验收：`backend/tests/foreman.test.ts#Foreman timeline limits authorized turns and advances only through the captured event range`
- 验收：`backend/tests/async-security.test.ts#async Foreman timeline pages visible turns and preserves reply scope`
- 验收：`backend/tests/interaction-log-query.test.ts#canonical interaction projection keeps request and reply in one readable record`
- 验收：`backend/tests/interaction-log-query.test.ts#web logs expose canonical interaction rows and keep raw events opt-in`

更新回复不改变开始顺序。重启时暂停中的审批不能自动派发，恢复和转交均须维持唯一执行归属。

## 8. 错误示范与正确示范

错误做法是按最后一次回复时间不断重排轮次。正确做法是按开始时间稳定排序，在原位置更新状态和回复。

## 9. 风险与注意事项

查询开始时固定事件序号上限。授权轮次还有下一页时，游标只到本页末行。读完后即使返回空页也可以推进到本次上限。没有授权轮次时保留传入游标。后续请求使用返回的 `cursor` 作为 `after`，并发追加的事件留到下一次读取。
