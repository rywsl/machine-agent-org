# Native Git Free 设计包

主方案位于 [00-master-plan.md](00-master-plan.md)。

审计报告

- [01-native-git-audit.md](01-native-git-audit.md)
- [02-git-core-design.md](02-git-core-design.md)
- [03-transport-design.md](03-transport-design.md)
- [04-business-migration.md](04-business-migration.md)
- [05-validation-packaging.md](05-validation-packaging.md)
- [06-ssh-credentials.md](06-ssh-credentials.md)

主方案覆盖当前依赖清单、TypeScript Git 核心、Smart HTTP、PAT、SSH、业务迁移、事务安全、SHA-256、签名验证、测试、容器清理、阶段提交和回滚策略。当前静态 native-free 门禁已经闭环，外部 HTTPS push、完整 SSH 会话和 SHA-256 pack/bundle 仍按主方案第 16 节跟踪。
