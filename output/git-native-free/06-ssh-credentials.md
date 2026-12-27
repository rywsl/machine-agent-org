# SSH、Deploy Key 与凭据管理器的无原生 Git 替代方案

## 1. 审计结论

本项目当前的 Git 连接模型把三类本机凭据交给原生 Git 进程处理。

- `manager` 在 `backend/src/git-connections.ts` 的 `hostGitEnv` 中配置 `credential.helper=manager`，实际凭据查找发生在 Git Credential Manager 外部进程中。
- `ssh-agent` 在 `hostGitEnv` 中设置 `GIT_SSH_COMMAND=ssh ...`，实际 SSH 握手、主机密钥校验、agent 签名和 Git 协议通道都由外部 `ssh` 进程完成。
- `deploy-key` 在 `backend/src/host-git-deploy.ts` 中只验证本地私钥路径和 PEM 外观，然后通过 `GIT_SSH_COMMAND=ssh ... -i "$MAO_GIT_DEPLOY_PATH"` 让外部 `ssh` 读取私钥。
- `backend/src/host-git-transfer.ts`、`backend/src/host-git-pack.ts` 将这些环境变量传给 `GitProjection`。当前 `GitProjection` 又在 `backend/src/git-projection.ts` 中启动原生 Git，因此凭据路径和 Git 实现路径是耦合的。
- `manager`、`ssh-agent`、`deploy-key` 仍然出现在 `Connection.login`、绑定校验、主机授权和测试中。移除 Git 二进制时不能只删除 `resolveGitExecutable`，必须先替换凭据接口，再替换 Git transport。

## 2. 目标边界

核心发行包必须满足以下条件。

1. 服务端不启动 `git`、`git.exe`、`ssh`、`ssh.exe`、Git Credential Manager 或任何 shell 包装器。
2. `PATH` 中没有 Git 和 SSH 时，HTTPS Git、SSH Git、内部 Git 网关、Registry、备份和发布流程仍能运行。
3. 远端执行的 `git-upload-pack` 和 `git-receive-pack` 仍然允许存在。它们运行在远端仓库主机上，不是本项目的本机分发依赖。
4. 凭据只进入 TypeScript transport 和 signer，不再通过 `GIT_CONFIG_*`、`GIT_SSH_COMMAND`、临时命令参数或工作目录暴露。
5. 不能对旧的 `manager` 连接静默回退到匿名或另一种身份。未迁移的连接必须返回可诊断的 `GIT_CREDENTIAL_PROVIDER_UNSUPPORTED`。

## 3. 统一凭据接口

新增独立的凭据层，Git core 和业务代码只依赖此接口。

```ts
type GitRemote = {
  protocol: "https" | "ssh";
  host: string;
  port: number;
  user?: string;
  repositoryPath: string;
  canonical: string;
};

type GitHttpCredential = {
  kind: "basic" | "bearer";
  username?: string;
  secret: string;
};

type GitSshSigner = {
  keyId: string;
  publicKeyBlob: Uint8Array;
  algorithmNames: readonly string[];
  sign(data: Uint8Array, algorithm: string): Promise<Uint8Array>;
  close(): Promise<void>;
};

type GitCredential =
  | { kind: "http"; value: GitHttpCredential }
  | { kind: "ssh"; signer: GitSshSigner; hostKeyPolicy: SshHostKeyPolicy };

interface GitCredentialProvider {
  resolve(remote: GitRemote, preferredId?: string): Promise<GitCredential[]>;
}
```

`GitIdentities` 已经可以提供 GitHub、GitLab 和自托管 GitLab 的 PAT。它应改为直接返回 `GitHttpCredential`，不再生成 `GIT_CONFIG_COUNT` 和 `GIT_CONFIG_VALUE_0`。

## 4. Deploy Key 的 TypeScript 实现

### 4.1 读取和解析

替换 `deployIdentity()` 的路径返回值，新增 `loadDeployKey()`。

- 继续检查 `git-keys/<repoId>.key` 是普通文件、无链接、所有者和权限符合要求、大小有上限。
- 读取后立即计算版本指纹，数据库和授权绑定只保存指纹，不保存路径或私钥内容。
- 使用 `node:crypto.createPrivateKey()` 解析 PEM、PKCS#8、RSA、EC 和 Ed25519 私钥。
- 对加密私钥要求显式的 Vault passphrase。没有 passphrase 时返回 `GIT_DEPLOY_KEY_LOCKED`。
- 通过 `createPublicKey()` 得到公钥，再编码为 SSH public-key blob，供 SSH userauth 使用。
- 私钥只保留在请求作用域。请求结束调用 `close()`，清理可清理的 Buffer。日志、错误、审计事件中只能出现 key fingerprint。

### 4.2 签名

`GitSshSigner.sign()` 必须根据服务端声明的算法生成 SSH 格式签名：

- `ssh-ed25519` 使用 Ed25519 签名。
- `rsa-sha2-256` 和 `rsa-sha2-512` 使用 RSA PKCS#1 v1.5。
- `ecdsa-sha2-nistp256` 使用 ECDSA，并将 DER 签名转换为 SSH 的 `(r,s)` 两个 mpint。

禁止接受服务端要求的 `ssh-rsa` SHA-1 签名。允许算法必须由静态白名单控制。

### 4.3 认证流程

纯 TypeScript SSH transport 需要执行：

1. 版本交换。
2. KEXINIT 协商。
3. 主机密钥校验。
4. NEWKEYS。
5. `service-request ssh-userauth`。
6. `publickey` 方法的无签名探测和带签名认证。
7. `session` channel 打开。
8. `exec` 请求 `git-upload-pack '<安全仓库路径>'` 或 `git-receive-pack '<安全仓库路径>'`。

仓库路径必须作为 SSH exec command 的单个安全参数编码。禁止拼接未经验证的 shell 片段。远端命令只允许两个固定命令名，路径只允许 Git remote URL 解析后的 repository path。

## 5. SSH Agent 的 TypeScript 实现

### 5.1 Agent 协议

新增 `SshAgentClient`，实现 OpenSSH agent binary protocol：

- 请求 identities
- 解析 key blob、comment 和 key fingerprint
- 对选定 key 发送 sign request
- 解析签名结果

Unix 上使用 `SSH_AUTH_SOCK` 连接 Unix domain socket。Windows 上支持 `\\.\\pipe\\...` named pipe。当前代码在 Windows 上不要求 `SSH_AUTH_SOCK`，这是因为外部 `ssh` 自己发现 agent。移除 `ssh` 后，Windows agent 发现必须显式配置为 named pipe，不能继续依赖隐式发现。

### 5.2 Key 选择和授权

- `host-git` binding 中保存允许的 key fingerprint 或 key id。
- 第一次执行只能选择与已批准 fingerprint 匹配的 agent key。
- 不允许把 agent 中的所有 key 逐一签名尝试。
- agent 返回 `SSH_AGENT_FAILURE` 时返回 `GIT_SSH_AGENT_FAILURE`。
- agent socket 不可用时返回 `GIT_SSH_AGENT_UNAVAILABLE`。
- 签名请求包含远端 host、port、repoId、action 和当前 effect 的审计上下文，但 SSH 签名原文严格遵循协议格式。

### 5.3 Agent 转发边界

当前 `GIT_SSH_COMMAND` 已设置 `ForwardAgent=no`。TypeScript transport 不实现 agent forwarding，也不把本地 socket 暴露给远端 channel。

## 6. SSH 握手和主机密钥策略

新增 `SshTransport` 和 `SshHostKeyPolicy`。

```ts
interface SshHostKeyPolicy {
  allowed(host: string, port: number, algorithm: string, keyBlob: Uint8Array): Promise<boolean>;
}
```

默认策略必须是严格校验：

- 读取 MAO 管理的 known-hosts 数据或绑定中的 pinned host key。
- 第一次连接没有 pin 时暂停并要求登记，不能 TOFU 自动接受。
- GitHub、GitLab 和自托管 GitLab 的官方主机密钥可以作为受版本控制的静态 pin，但更新必须经过版本化配置。
- 主机密钥变化返回 `GIT_SSH_HOST_KEY_CHANGED`，不能回退到匿名或 HTTPS。
- 只允许 `curve25519-sha256`、`diffie-hellman-group14-sha256` 等明确支持的 KEX，以及 `ssh-ed25519`、`rsa-sha2-256/512`、`ecdsa-sha2-nistp256` 主机密钥算法。
- 初始版本只允许 `aes128-ctr`、`aes256-ctr`、`aes128-gcm@openssh.com`、`hmac-sha2-256` 等经过测试的组合。禁用压缩，避免额外状态和侧信道复杂度。

实现应使用 Node/Bun `node:crypto` 的 KEX、AES、HMAC、RSA、ECDSA、Ed25519 原语。禁止自行实现大整数、椭圆曲线和密码算法。

## 7. Credential Manager 的迁移策略

不能在无依赖目标下继续调用 Git Credential Manager。它是外部 helper，不是 TypeScript 库。

### 7.1 新连接模型

- `manager` 登录类型不再创建新连接。
- HTTPS Git 统一使用已登记 PAT/OAuth access token 的 Vault credential。
- GitHub App、GitLab OAuth 保留现有 `GitAuthorization`，但返回 `GitHttpCredential`。
- UI 和 API 对旧 `manager` 连接显示 `migrationRequired: true`，提供“迁移为 PAT/OAuth”操作。

### 7.2 兼容策略

- 旧数据库中的 `manager` 连接在启动时保留记录，防止数据丢失。
- 执行时返回 `GIT_CREDENTIAL_PROVIDER_UNSUPPORTED`，并记录一次可审计的迁移提示。
- 禁止隐式读取 `.gitconfig`、Windows Credential Manager 或调用 helper 进程，因为这会重新引入不可分发依赖和不可审计的凭据来源。
- 如果未来需要桌面系统凭据，可增加独立的可选 provider 插件。核心包不能导入或启动该插件。

## 8. 代码迁移顺序

### 阶段 A：抽象和数据迁移

- 新增 `git-credentials.ts`、`ssh-agent.ts`、`ssh-transport.ts`、`ssh-host-keys.ts`。
- 把 `GitIdentities.credentials()` 改为返回结构化 credential。
- 把 `hostGitEnv()` 的调用者改成 credential provider。
- 加入 manager 迁移状态和错误码。

### 阶段 B：Deploy Key

- 实现 deploy key parser、public-key blob 和签名器。
- 实现 pinned host key 校验。
- 在测试中使用本地 SSH fixture server，验证 clone/fetch/push。
- 替换 `deployGitEnv()`，删除 `GIT_SSH_COMMAND`。

### 阶段 C：SSH Agent

- 实现 Unix socket 和 Windows named pipe client。
- 绑定 fingerprint，禁止未授权 key 尝试。
- 用 fixture agent 测试 sign request、agent failure、socket 消失和 key rotation。
- 替换 `ssh-agent` 路径，删除 `SSH_AUTH_SOCK` 到外部命令的传递。

### 阶段 D：HTTPS transport

- 实现直接 HTTP Smart Git transport。
- PAT、GitHub App、GitLab OAuth 使用 `Authorization` header。
- `SourceFetcher`、`GitConnections`、`GitProjection` 统一使用 transport，不再接受 argv/env。

### 阶段 E：清理和兼容检查

- 删除 `backend/runtime/git.ts`。
- 删除 `resolveGitExecutable`、`GIT_CONFIG_*`、`GIT_SSH_COMMAND`、`hostGitEnv`、`deployGitEnv`。
- `Connection.login` 中移除 `manager`，保留旧值读取和迁移错误。
- 生产代码 guard 禁止 `Bun.which("git")`、`Bun.spawn(["git"...])`、`Bun.spawn(["ssh"...])`。

## 9. 测试矩阵

### Deploy key

- RSA、ECDSA P-256、Ed25519 私钥。
- 加密私钥、错误 passphrase、损坏 PEM、路径替换和符号链接。
- host key pin 匹配、变化、未知 host。
- clone、fetch、fast-forward push、lease 冲突、拒绝删除和非快进。

### SSH agent

- Unix socket identity listing 和 signing。
- Windows named pipe identity listing 和 signing。
- 指定 fingerprint 匹配、未匹配、多个 key、agent failure、超时。
- agent socket 断开时不泄露私钥，也不切换到另一个 credential。

### 远端协议

- SSH channel exec 的 upload-pack/receive-pack。
- pkt-line 分片、side-band、flush/delim/end-of-section。
- pack v2/v3、ofs-delta、ref-delta、shallow history。
- GitHub/GitLab HTTPS PAT 和 GitLab 自托管域名。

### 分发

- 清空 `PATH` 中的 git、ssh、git-credential-manager。
- Windows、Linux、macOS 三平台启动和 Git 操作。
- 发布目录中不存在 `git.exe`、`ssh.exe`、`git-credential-*`。
- `rg` guard 检查生产源码没有原生二进制探测和启动。

## 10. 风险和明确决策

1. SSH 协议实现是最高风险，必须先建立独立 fixture server 和录制协议样本，再接入业务。
2. Git Credential Manager 不能透明兼容。无外部 helper 的目标要求把它改为显式 PAT/OAuth 或可选插件。
3. Windows SSH agent 的 named pipe 支持必须作为正式能力开发，不能依赖 `ssh.exe` 的隐式发现。
4. 远程 SSH 服务仍可能运行 Git 二进制，这是 Git 服务器的正常职责，不属于本项目本机分发依赖。
5. 在 SSH transport 完成前，不能声称“完全无 Git 依赖”。HTTPS transport 和内部 Git 网关也必须先从 `GitProjection` 的子进程模型迁移出去。
