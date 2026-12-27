# 在 Git 和 MAO 之间传递版本历史

如果只想让 Agent 拉取 GitHub 或 GitLab 项目，请在[运行环境](runtime.md)登记 Git 身份，不用先创建内部仓库。需要交付、导入或导出版本时，管理员再通过 `POST /api/v1/git/repositories` 提交 `repoId` 和 `requestId` 创建内部仓库，按读取权限分仓。外部客户端访问 `/git/<repoId>.git` 时使用 `POST /api/v1/git/tokens` 签发的仓库令牌。本文的管理请求使用受信任的管理员入口和 JSON 请求体。

创建仓库时可指定 `objectFormat` 为 `sha1` 或 `sha256`。如果外部客户端将首次推送 SHA-256 历史，请在创建时指定 `"objectFormat": "sha256"`。省略格式时本地默认使用 SHA-1，尚无历史的空仓首次从远端拉取时可自动匹配远端格式。通过 `GET /api/v1/git/repositories` 的 `repositories[].objectFormat` 查看已确定的格式。SHA-1 提交号为 40 位十六进制，SHA-256 为 64 位。一个仓库只使用一种格式，冲突时请另建对应格式的仓库，切勿截短提交号。

升级旧工厂时，网关会自动补齐格式字段，并按需加宽 PostgreSQL 或 MySQL 的对象编号列。请确认升级账号可修改相应表结构。已有提交号保持不变。备份和恢复也会保留 Machine 仓库原有的对象格式。

## 导入已有分支

先用 Git 推送到 MAO，或拉取已授权的外部仓库。核对提交号后，向 `POST /api/v1/git/import` 提交请求。以下字段中的提交号请替换为真实值。

```json
{
  "repoId": "orders",
  "requestId": "import-orders-001",
  "resourceId": "project:orders",
  "branch": "main",
  "expectedOid": "0123456789abcdef0123456789abcdef01234567"
}
```

读取外部仓库追踪分支时增加 `tracking: true`。返回的 `revisionId` 指向导入的顶端修订，`workspaceId` 用于后续编辑。合并提交保留原有父提交顺序。没有文件变化的提交仍有单独的修订号。只在工作区生成草稿，版本目录和生产环境保持原样。

回执丢失时原样重发请求。不同请求导入同一资源的同一 Git 对象时复用已有工作区，避免覆盖其中的后续编辑。若使用新的请求号且分支已变，先核对新提交再决定是否导入。导入历史中含有符号链接或受限文件时转换会停止，请先检查仓库范围。

Git LFS 指针按原始文件保存。子模块在修订索引中显示为 `gitlink` 和固定的提交号。普通文件读取不会展开子模块。稀疏修改其他文件并重新导出时，Git 仍会看到原始指针和 `160000` 子模块引用。分享包只携带这些引用，接收方须独立绑定并核验。含未展开子模块的修订不能直接送审为 Machine 源码。

将代码交给 Machine 时，按 `machine:<ID>` 选择资源，使用 `/api/v1/git/promote` 送审。代码审批、入口授权和发布仍分别执行。

## 单独授权读取子模块或 LFS 内容

管理员可为导入或导出过的修订授予持续只读权限。先将子仓库独立登记到 MAO 并同步所需分支，或为存放 LFS 对象的目标仓库配置 HTTPS 连接。解析不会访问 `.gitmodules` 或 `.lfsconfig` 指定的地址，也不会自动复用父仓登录。

以下操作均使用 `POST /api/v1/git/<操作名>`，每次新操作更换 `requestId`。先向 `reference` 提交父仓库和业务范围。

```json
{
  "repoId": "orders",
  "requestId": "inspect-lib-001",
  "resourceId": "project:orders",
  "revisionId": "replace-with-imported-revision",
  "path": "vendor/lib",
  "scope": "business-1"
}
```

返回值中的 `result` 提供只读动作 `action`、目标提交号或对象摘要 `oid` 和当前授权版本 `version`。登记时将下列字段并入上例，发给 `reference-grant`。用真实值替换示例中的编号，首次登记时 `expectedVersion` 为 0。默认有效期 24 小时。

| 用途 | 需要追加的字段 |
| --- | --- |
| 子模块 | `"action":"git.submodule.read"`、`"oid":"<40 或 64 位提交号>"`、`"targetRepoId":"library"`、`"targetBranch":"main"`、`"expectedVersion":0` |
| Git LFS | `"action":"git.lfs.read"`、`"oid":"<64 位 SHA-256，不带前缀>"`、`"targetRepoId":"assets"`、`"targetConnectionId":"<连接编号>"`、`"expectedVersion":0` |

子模块读取目标分支可达的指定提交。目标是远端追踪分支时追加 `"targetTracking":true`。子仓内的嵌套引用也需要单独登记。

LFS 目标连接编号取自 `GET /api/v1/git/repositories` 中对应仓库的 `remote.id`。支持公开 HTTPS、Personal Access Token、GitHub App 和 GitLab OAuth。仅处理规范的三行 v1 指针。默认只允许仓库同源下载。若 LFS 服务使用对象存储，可在登记时添加 `"downloadOrigins":["https://objects.example.org"]`，逐项列出完整 HTTPS 来源，最多 32 个，不带路径或通配符。跨源下载需使用服务返回的预签名地址，不转发认证头。同源下载仅接受下载动作单独给出的 Authorization。仓库凭据只用于 Batch 请求，下载拒绝重定向。

1. 取登记返回的新 `version`，更新 `expectedVersion`。保留其余目标与范围字段，移除仅在登记时使用的 `ttlSeconds` 和 `downloadOrigins`，发送给 `reference-resolve`。成功后返回对象摘要，子模块还返回文件索引 `files`。
2. 将相同参数发送给 `reference-read` 读取二进制内容。读取子仓文件时追加 `"file":"src/index.ts"`。分支头变化后先重新解析。命中缓存仍会检查授权、管理代次和目标连接。
3. 撤销时向 `reference-revoke` 发送最初的查询字段及当前 `expectedVersion`。换绑连接、权限失效或灾备恢复后，重新查询版本并登记。接收分享包的工厂须自行登记目标仓库和授权。

## 导出修订和合并历史

向 `POST /api/v1/git/export` 提交所选修订和目标分支。新分支的 `expectedOid` 填 null，已有分支填当前提交号。默认只发布所选修订。同仓已有完整映射时复用原提交和签名，否则在父链不完整时生成单独的内容快照。回执中 `history` 为 `complete` 表示保留了完整父链，`snapshot` 表示只导出了文件快照。

准备向另一个仓库共享完整历史时，请先核对目标仓库的读者范围、所有父提交以及曾经删除的文件。下例授权发布一条修订链，其中两项旧草稿已获单独批准。请替换示例编号。

```json
{
  "repoId": "orders-review",
  "requestId": "export-orders-001",
  "resourceId": "project:orders",
  "revisionId": "selected-revision",
  "branch": "review",
  "expectedOid": null,
  "includeHistory": true,
  "approvedAncestors": ["approved-draft-a", "approved-draft-b"]
}
```

遇到 `GIT_ANCESTOR_APPROVAL_REQUIRED` 时，先检查父修订中的私有草稿及竞争候选。只把批准共享的编号列入 `approvedAncestors`。若不共享这些历史，可以向新分支导出文件快照。原始签名随原 Git 对象保存，签名人的身份信任仍由接收方校验。历史导出只更新指定分支，源仓库的其他分支和标签不会自动复制。

旧版只保存文件快照的映射无法证明父链。需要完整历史时，请从仍保有原始对象的分支重新导入。请求响应丢失时使用原请求号和相同参数，避免创建第二次操作。

## 在其他管理主机上修改 Machine

使用 `machine.dev.checkout` 时通过 `paths` 选择文件或目录。提交时用 `deletedPaths` 明确列出删除的文件。未检出的内容会继续沿用基线。首次接手的管理主机可以直接使用 SQL 与 CAS 检出、提交和比较差异。若本机裸仓库缺少父提交，MAO 会暂缓同步该引用。需要直接使用该镜像时，可在维护窗口通过 `MachineDevelopment.migrateVersions` 重建。

工作区包含大文件时，可在 `machine.dev.commit` 中填写 `"changedPaths": ["src/parser.ts", "test/parser.ts"]`，只提交这两个文件。请提供相对工作区目录的完整文件名。仅删除文件时填写 `"changedPaths": []` 和 `"deletedPaths": ["src/old.ts"]`。省略 `changedPaths` 会比较整个已检出目录。审批将检查完整草稿，包括之前提交但尚未获批的改动。

对于超过 8 MiB 的 Machine 工作区文件，内置本地存储和 S3 存储按文件传输并核对摘要。提交时请为最大修改文件预留临时磁盘空间。文件内部改动仍会产生完整的新文件对象。正式发布和分享归档有各自的大小限制。

## 跨工厂分享 Machine

若源码来自外部 Git 仓库，请先导入到对应的 `machine:<machineId>`，再通过 `POST /api/v1/git/promote` 送审。送审会比较完整的文件清单，包括删除和执行权限变化。尚未批准的候选不会改变共享主线或生产版本。批准后仍需显式发布。

同一 Machine 的获授权开发者可以互相查看草稿。跨工厂分享业务时，MAO 只打包 `main`、已发布提交和它们的可达历史。曾经发布后又回滚的版本仍可通过原提交号查阅。未合入这些历史的分支、草稿和竞争候选留在原工厂。接收方需要重新授权才能发布。

分享前请核对完整历史。已经合入主线或发布版本的旧内容可能仍在祖先提交中，即使最新修订已经删除对应文件。需要保留所有开发分支时，使用工厂灾备。

## 核对备份中的 Git 历史

工厂离线时运行 `bun run tools/management-retention.ts <工厂目录>`。Git 网关的历史检查直接读取本地 SQL 快照和 CAS，无需连接远端或启动 Git。单个包的展开内容与增量合计上限为 512 MiB。子模块仓库和 Git LFS 的外部内容需要另外备份。

出现 `invalid_git_history` 时，先保留原数据库和 CAS。检查是否使用了同一恢复点、分支和标签是否齐全、映射的提交是否仍从当前引用可达，再重试校验。恢复后重新绑定外部账号并签发仓库令牌。

## 一次推送多个分支或标签

需要一起发布多个引用时，使用 `git push --atomic origin main feature refs/tags/v1.0`。任一引用未通过检查，整批都不会写入。普通推送可以只接受其中一部分，请按 Git 输出逐项核对。全部被拒绝或没有变化时，仓库版本保持不变。经过已有反向代理时，注意给 Git 操作预留足够的响应时间。MAO 的 Git 请求空闲超时为 255 秒。

## 连接外部仓库

如果只需要 Agent 获取项目源码，在「设置 → 运行环境 → Git 身份」登记 GitHub 或 GitLab 账号和 PAT 即可，登记时无需选择仓库。GitLab 可留空账号，自托管服务请填准确的主机名和端口。提供项目来源 URL 后，系统会优先尝试该仓库上次成功的身份，再尝试同一 HTTPS 主机和端口上次成功的身份、其余已登记身份和匿名读取。手动指定身份后只使用该身份。

只有认证或访问被拒绝时才会更换身份。网络或文件校验失败时停止获取，避免把其他账号的令牌交给同一个异常请求。成功匹配可用于下次获取，撤销身份会清除对应匹配。

每个内部仓库同时使用一个出站连接。由持有凭据的主机连接远端。控制面和执行节点都使用内置 TypeScript Git，无需在这些主机上安装 Git、Git LFS、SSH 客户端或 Git Credential Manager。外部客户端仍可用自己的 Git 访问网关。

| 凭据所在位置 | 配置入口 | 适用方式 |
| --- | --- | --- |
| 控制面 | 管理 API 的 `connect` | 公开 HTTPS、PAT、GitHub App、GitLab OAuth |
| 控制面 | `connect` 后登记 [SSH 策略](#控制面直连-ssh) | Deploy Key 或已运行的 SSH Agent |
| 配对执行节点 | [节点策略和管理授权](#在登录主机上授权) | 节点本地 PAT、Deploy Key 或 SSH Agent |

### 迁移旧的 Git Credential Manager 连接

旧 `manager` 登录无法继续访问远端，也不会自动读取系统凭据。打开「设置 → 运行环境 → Git 身份」，找到「需要更换 Git 身份」的仓库。在「可用账号」中选择已登记身份或已授权的配对主机资源，点击「更换身份」。不再使用或已过期的连接可以直接点「断开连接」。如有未确认的推送，请先保留原 `effectId`，后续仍需使用原账号和远端核对。

通过 API 操作时，用 `GET /api/v1/git/repositories` 查找 `remote.migrationRequired` 为真的记录。向 `POST /api/v1/git/migrate` 提交 `repoId`、新的 `requestId`、原 `connectionId`（取自 `remote.id`）和下列对应字段。

| 已有连接 | 迁移步骤 |
| --- | --- |
| 控制面直连 | 在「Git 身份」登记原 HTTPS 主机和端口对应的 PAT，传入该身份的 `identityId`。迁移后每次访问都使用这个身份，撤销身份后访问停止。 |
| 配对执行节点 | 按[节点授权步骤](#在登录主机上授权)配置 `token` 和本地保险箱，重新授权同一主机、业务范围、分支和动作。传入新授权的 `hostBinding`，字段与下方连接示例相同。 |

迁移请求不携带 PAT。成功后回执中的 `result.connectionId` 为新编号，保留原远端、写权限、到期时间和自动拉取设置。连接已过期时须重新授权并创建连接。要直接停用旧连接，向 `POST /api/v1/git/disconnect` 提交 `repoId`、新的 `requestId` 和原 `connectionId`，防止误断开已替换的连接。

### 准备 SSH 身份

1. 向远端管理员核实服务器公钥算法和指纹，填写在 `pin`。主机名用小写，端口须匹配连接，默认 22。算法可填 `ssh-ed25519` 或 `ssh-rsa`，RSA 签名使用 SHA-2。系统不会自动信任首次连接，也不会从系统 `known_hosts` 导入信任。
2. 在远端登记登录公钥并按需授予写权限。把这把公钥的指纹填入身份条目。两类指纹均使用 `SHA256:` 加 43 个不带填充的标准 Base64 字符。下面的占位符必须替换为实测值。身份编号长 1 至 64 个字符，以英文字母或数字开头，可含点、下划线和连字符。
3. 使用 Deploy Key 时，将专用的 PEM 私钥放在持有凭据主机的 `git-keys/<repoId>.key`。控制面以工厂存储根目录为基准，配对节点以 `MAO_NODE_ROOT` 为基准。建议使用加密的 PKCS#8，文件上限 64 KiB，禁止符号链接和硬链接。Unix 下由服务账号持有目录和文件，权限分别设为 `0700` 和 `0600`。Windows 下只向服务账号开放访问权限。
4. 使用 SSH Agent 时，先由主机所有者启动 Agent 并加载指定的身份。MAO 只连接本机 Unix 套接字或 Windows 命名管道，不启动或转发 Agent。控制面和节点均可设置 `MAO_GIT_SSH_AGENT_PATH`，节点还可用 `git.json` 中的 `agentPath` 覆盖此设置。Unix 上省略对应设置时使用 `SSH_AUTH_SOCK`，Windows 上须显式填写本机管道路径，例如 `\\.\pipe\openssh-ssh-agent`。

### 控制面直连 SSH

用管理员身份向 `POST /api/v1/git/connect` 提交下例。改用 SSH Agent 时，把 `login` 换成 `ssh-agent`。SSH 地址的用户名须与 `account` 相同。默认只读，连接有效期默认一天。

```json
{
  "repoId": "orders",
  "requestId": "connect-orders-ssh-001",
  "login": "deploy-key",
  "account": "git",
  "url": "ssh://git@example.org/team/orders.git"
}
```

将回执的 `result.connectionId` 填入下例，向同一控制主机的 `POST /api/v1/git/ssh-policy` 提交。首次登记用 `expectedPolicyId: null`。加密 Deploy Key 还须通过受保护的请求体提供 `passphrase`，口令保存在控制面保险箱中。请勿提交私钥、文件路径或 Agent 地址。

```json
{
  "repoId": "orders",
  "requestId": "policy-orders-001",
  "connectionId": "<连接编号>",
  "expectedPolicyId": null,
  "pin": {
    "host": "example.org",
    "port": 22,
    "algorithm": "ssh-ed25519",
    "fingerprint": "SHA256:<服务器公钥指纹>"
  },
  "identities": [
    { "identityId": "orders-reader", "fingerprint": "SHA256:<登录公钥指纹>" }
  ]
}
```

Deploy Key 只登记一个身份。SSH Agent 可登记 1 至 16 个不同的身份，按列表顺序自动尝试。只想使用一个身份时，在 `connect` 的 `identityId` 中填写列表里的身份编号或登录公钥指纹。策略的 `ttlSeconds` 可设为 1 至 31536000，省略时取上限，实际有效期始终受连接到期时间限制。

**验证访问。** 保存策略后，向 `POST /api/v1/git/fetch` 提交 `{"repoId":"orders","requestId":"fetch-orders-001"}`，检查 `result.refs` 中的 `refs/remotes/origin/main`。只有实际拉取并发布成功或推送结果已确认，才会为这条连接、策略和远端记录匹配身份。下次自动选择时优先使用该身份。

**轮换或撤销。** 通过 `GET /api/v1/git/repositories` 查看 `remote.id` 和 `remote.sshPolicy.policyId`。轮换时用新的 `requestId` 和当前 `expectedPolicyId` 再次提交完整策略，包括新指纹和所需口令。撤销时向 `POST /api/v1/git/ssh-revoke` 只提交 `repoId`、`requestId`、`connectionId` 和当前 `expectedPolicyId`。撤销后 `remote.sshRevoked` 为真，访问停止。轮换、撤销或替换连接都会清除旧匹配。删除远端登录权限仍需在代码托管服务执行。

| 错误码 | 处理方法 |
| --- | --- |
| `GIT_TRANSPORT_UNSUPPORTED` | 检查直连 SSH 是否已登记策略。只创建连接不能自动使用本机身份。 |
| `GIT_SSH_HOST_KEY_UNKNOWN`、`GIT_SSH_HOST_KEY_CHANGED` | 停止访问，独立核实主机、端口、算法和指纹。确认合法轮换后再更新策略。 |
| `GIT_SSH_AGENT_UNAVAILABLE`、`GIT_SSH_AGENT_FAILURE` | 核对运行账号能否访问 Agent 端点，以及获准的公钥是否已加载。 |
| `GIT_DEPLOY_KEY_LOCKED`、`GIT_DEPLOY_KEY_INVALID`、`GIT_IDENTITY_INVALID` | 核对密钥格式、权限、口令和登录公钥指纹。 |
| `GIT_REF_MOVED`、`GIT_LOGIN_REQUIRED` | 更新策略时重新读取当前连接和策略编号，核对控制主机、到期时间和撤销状态。连接过期后重新连接。 |

## 在登录主机上授权

先[配对执行节点](management-plane.md)，取得主机和业务编号。节点身份目录由 `MAO_NODE_ROOT` 指定，默认是节点工作目录下的 `.factory/execution-node`。主机所有者在该目录的 `git.json` 中填写以下规则，示例使用只读 HTTPS。每条规则只授权一个分支和一种动作。需要推送时另建资源，使用独立资源编号和 `"action": "git.push"`。省略 `action` 仅允许 `git.read` 引用检查。可用 `expiresAt` 设置绝对到期时间，单位为 Unix 毫秒。

```json
{
  "orders-reader": {
    "enabled": true,
    "hostId": "host-1",
    "scope": "business-1",
    "repoId": "orders",
    "account": "oauth2",
    "login": "token",
    "identityId": "orders",
    "url": "https://example.org/team/orders.git",
    "branch": "main",
    "action": "git.fetch"
  }
}
```

**节点本地 PAT。** GitHub 使用实际账号，GitLab 未指定账号时在节点规则中填写 `oauth2`。在节点上以运行账号执行 `bun --no-env-file tools/execution-node.ts git-secret orders-reader`，将受信任的密码管理器输出通过管道送到命令的标准输入。只接受单行凭据，禁止把凭据放在命令参数或 `git.json` 中。命令拒绝直接从交互终端读取。确认命令使用的 `MAO_NODE_ROOT` 与节点一致。

节点在自己的 `git-vault.json` 中加密保存凭据。保护同目录的 `git-vault.key` 和保险箱文件，只有节点运行账号可以访问。请备份与保险箱匹配的密钥。密钥丢失时须恢复原密钥，命令不会自动生成替代密钥覆盖已有保险箱。规范化 URL、账号和本地 `identityId` 相同的读写规则可复用同一 PAT。轮换 PAT 时重新通过标准输入登记。

**节点本地 SSH。** 按[准备 SSH 身份](#准备-ssh-身份)配置主机。保留示例中的主机、范围、仓库、分支和动作，移除顶层 `identityId`，将登录字段替换为下例。加密 Deploy Key 还要设置本地 `passphraseId`，通过上述 `git-secret` 命令为该资源登记口令。使用 SSH Agent 时把 `login` 改为 `ssh-agent`，按需设置 `agentPath`，不填 `passphraseId`。节点 SSH 规则每条只选一个身份。

```json
{
  "login": "deploy-key",
  "account": "git",
  "url": "ssh://git@example.org/team/orders.git",
  "pin": {
    "host": "example.org",
    "port": 22,
    "algorithm": "ssh-ed25519",
    "fingerprint": "SHA256:<服务器公钥指纹>"
  },
  "identity": { "identityId": "orders-reader", "fingerprint": "SHA256:<登录公钥指纹>" }
}
```

**管理端授权。** 初次登记后重启节点，在「运行环境 → 绑定资源」按实际业务和动作授权。更换本地策略、凭据或密钥后，等待节点上报新版本，再重新授权和连接。若要禁用，在节点规则中设置 `enabled: false` 并撤销管理端绑定。

从 `GET /api/v1/git/repositories` 的目标仓库 `hostBindings` 选择有效资源。把返回的 `version` 作为 `expectedVersion`，向 `POST /api/v1/git/connect` 提交下例。配对节点的 PAT 和 SSH Agent 登录须填写与节点一致的 `account` 和 `url`，管理员能看到这两项。配对 Deploy Key 登录须改用 `login: "deploy-key"` 并删掉 `account` 和 `url`。任何配对连接都不向管理端提交节点凭据。

```json
{
  "repoId": "orders",
  "requestId": "connect-orders-001",
  "login": "token",
  "account": "oauth2",
  "url": "https://example.org/team/orders.git",
  "write": false,
  "hostBinding": {
    "resourceId": "orders-reader",
    "scope": "business-1",
    "expectedVersion": 1,
    "branch": "main"
  }
}
```

拉取只更新 `refs/remotes/origin/main`。导入时带上 `tracking: true`。需要推送时改用对应的写授权，设置 `write: true` 并关闭自动拉取。每个仓库同一时间使用一个连接。推送须显式指定目标分支、已批准的提交号 `oid` 和远端当前提交号 `expectedRemoteOid`，新分支的预期提交号填 null。主机传输所选分支可达的对象包，单包上限为 128 MiB。节点在后续传输准备时清理超过一小时的暂存文件。

若推送返回 `uncertain`，保留 `effectId`。等待主机恢复，先核对仍被占用的资源和旧进程已停止的证据，再向 `POST /api/v1/git/reconcile` 提交仓库编号、新请求编号和该 `effectId`。不能确认时保留待核对状态，勿重新推送。更换账号或修改本机策略后，重新登记并选择授权。主机离线或授权失效时，MAO 不会改用管理机上的个人登录。
