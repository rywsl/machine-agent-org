# Registry 版本与变更发布

## 1. 目的与范围

本篇约束 Git Registry 的版本快照、ChangeSet 审核、灰度和回滚。Web 业务图使用独立的发布记录，不能通过改变 Registry 指针替代业务图发布。

## 2. 依赖

- 实现：`backend/src/legacy/registry-epochs.ts#EpochStore`
- 实现：`backend/src/legacy/registry-config.ts#readRegistrySignaturePolicy`
- 实现：`backend/src/git-core/signature.ts#createGitSignatureVerifier`
- 实现：`backend/src/git-core/repository.ts#GitRefStore`
- 实现：`backend/src/legacy/changesets.ts#ChangeSetStore`
- 实现：`backend/src/legacy/change-stages.ts#ChangeSetStages`
- 实现：`backend/src/legacy/change-rollout.ts#GovernanceSafeMode`

## 3. 接口

`factory epoch init COMMIT` 初始化版本，`factory epoch rollback COMMIT` 回退至已构建提交。`factory changeset propose FILE --commit COMMIT --by ACTOR` 提案，`review` 记录运行时复核，`signoff` 记录人工决定。`factory governance tick` 按阶段推进。

`factory epoch adopt COMMIT --by ACTOR` 用于未配置宿主宪法账本的 Registry。管理员在仓库外部的宿主 `factory.json` 中登记 `governance.registry` 和 `governance.git_signature_public_keys` 公钥数组，可用 `governance.git_signature_algorithms` 收窄算法范围。见[配置指南](../../docs/zh-CN/concepts.md)。

## 4. 数据格式

Epoch 保存 `commit`、`tree` 和 `built_at`，指针由 `epoch_pointers` 和 `refs/factory` 反映。ChangeSet 记录 `base_epoch`、`source_commit`、候选 `commit`、`state`、`risk_tier`、`reviews_required`、提案人、文档与报告。

仓库格式决定对象编号长度，SHA-1 为 40 位，SHA-256 为 64 位。`base_epoch` 可用至少 7 位的唯一缩写，保留 40 位表示完整 SHA-1。候选提交使用来源树，以当前 active 为唯一父提交，显式写入作者、提交者及时间，独立保存到 `refs/changesets/<id>`。

## 5. 行为

1. 从已提交的 Registry 构建冻结快照和解析结果。保留激活指针及未结束 Run、Job 和 ChangeSet 依赖的版本。
2. 提案校验基线、变更内容与治理限制。通过阶段租约推进 `draft`、`verifying`、`verified`，按风险与策略等待独立复核或人工签批。
3. 通过[影子验证](corrections.md)后按策略进入 `canary` 或激活，依据成功率、拒绝率和单次成本等配置指标决定后续动作。`governance continue` 只推进已接受阶段并恢复引用，不主动发起审批或影子任务。
4. 灰度或观察失败时回退相关指针，保留无关版本。连续回滚可能触发安全模式和冷却期。
5. 数据库指针为准。通过 TypeScript 引用事务一次比较并更新有漂移的 active、candidate 和 previous。按原始值替换或删除符号引用，保留目标分支。发布后复核数据库和引用，发生竞争时有限次重读，下一次治理推进可继续修复。
6. 采纳要求唯一父提交为当前 active，差异非空且全部位于 `constitution/`。进程内校验 Git 提交原始字节和受信公钥。成功后复核基线、宿主账本和信任配置，将 `epoch.signature` 事件与指针变更写入同一数据库事务。验签失败只记录验签结果。事件含提交号、操作者和签名状态，验签成功时包含格式、算法及 SPKI DER 公钥的 SHA-256 指纹，禁止记录签名原文及密钥。

## 6. 错误

基线过期、普通提案修改宪法或未经声明的变更不能发布。人工拒绝记为 `SIGNOFF_DENIED`。阶段冲突报 `CHANGESET_STATE_INVALID`。已撤回变更停止推进并保留审计引用。

未签名、无效签名、不支持的签名或缺少信任策略均报 `EPOCH_ADOPT_INVALID`，原因分别为 `unsigned`、`invalid` 或 `unsupported`。验签后策略变化报 `policy_changed`。已启用宿主宪法账本时返回 `CONSTITUTION_HOST_SIGNATURE_REQUIRED`，Git 签名无权替代宿主签批。

## 7. 验收测试

- 验收：`backend/tests/registry-epochs.test.ts#freezes a committed Registry and its nonempty resolutions once`
- 验收：`backend/tests/registry-native-free.test.ts#repairs symbolic epoch refs atomically and preserves their branch when a ref lock conflicts`
- 验收：`backend/tests/registry-native-free.test.ts#writes SHA-256 ChangeSet commits and rolls back Registry pointers without Git`
- 验收：`backend/tests/registry-native-free.test.ts#adopts only a verified Registry commit and records host trust evidence without signature material`
- 验收：`backend/tests/changesets.test.ts#governance tick requires an explicit immutable human signoff even after a runtime review`
- 验收：`backend/tests/changesets.test.ts#rolls back failed canary and observation SLOs without moving unrelated epoch pointers`
- 验收：`backend/tests/changesets.test.ts#recovers a migrated stage lock and fences an older owner on independent connections`

检查版本冻结、独立签批、定向回滚和多连接租约失效后的写入限制。

## 8. 错误示范与正确示范

错误做法是把运行时赞成票当作人工签批。正确做法是在策略要求人工决定时等待归属明确的 `human:NAME` 签批。

## 9. 风险与注意事项

回滚改变新工作的版本选择。既有执行和审计仍依赖原快照，清理版本前必须检查引用。
