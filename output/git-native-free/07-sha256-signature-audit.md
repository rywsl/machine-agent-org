# SHA-256 Git 与提交签名审计

## 结论

当前生产代码对 Git object format 的处理是混合状态。

- `backend/src/backup.ts` 已把 `sha1` 和 `sha256` 写入备份 manifest，并接受 40 或 64 位 OID。
- `backend/src/legacy/registry-epochs.ts` 和 `backend/src/legacy/changesets.ts` 也用 40/64 位正则接受两种 OID。
- 真正的对象、tree、pack、bundle 和 delta 解析仍然是 SHA-1 专用，硬编码 20 字节 OID 和 20 字节 pack trailer。
- `backend/src/legacy/registry-epochs.ts` 的 `adopt()` 仍然调用外部 `git verify-commit`，没有 TypeScript 签名验证。
- `backend/src/legacy/changesets.ts` 明确通过 `commit.gpgsign=false` 创建候选提交，因此 changeset 生成不产生提交签名。它只需要保持 commit object 的 header/message 语义。
- 当前宪法账本 `backend/src/constitution-authority.ts` 使用 Ed25519 JSON 记录签名，不能替代 Git commit signature。两种签名必须保持独立。

在迁移 backup、Registry、release 之前，必须先完成 Git object format 抽象。单纯把正则从 40 位改为 64 位会造成错误解析和错误 hash 验证。

## 证据

### SHA-1 硬编码

`backend/src/machine-git-pack.ts`

- `sha1()` 固定使用 SHA-1。
- `loose()` 生成 Git object header，但没有 object-format 参数。
- `gitBundle()` 固定写 `# v2 git bundle`，pack trailer 使用 20 字节 SHA-1。
- `unpackGit()` 固定要求 `pack.length - 20`，pack checksum 使用 SHA-1。
- REF_DELTA 固定读取 20 字节 base OID。
- `readGitBundle()` 只接受 40 位 ref OID，即使它识别 `# v3 git bundle` 也只跳过 `@object-format=sha1`。

`backend/src/machine-git-local.ts`

- `oid` 固定为 40 位。
- tree 解析固定把 `end + 21` 作为 entry 末尾，表示 1 个 NUL 加 20 字节 OID。
- commit/tree/blob lookup 都按 40 位 SHA-1 处理。

`backend/src/machine-git-store.ts`

- `validOid` 固定 40 位。
- `key()` 只允许 40 位 Git OID。
- `treeDigest()` 是 MAO CAS 的 `sha256:`，不是 Git object format，不能混用。

`backend/src/git-projection.ts`

- `gitOid` 固定 40 位。
- `diff-tree`、`cat-file`、`commit-tree` 输出校验全部只接受 40 位。

### 伪支持 SHA-256

`backend/src/backup.ts`

- `ObjectFormat = "sha1" | "sha256"`。
- `createRegistryBundle()` 读取 `rev-parse --show-object-format` 并将结果写进 manifest。
- `referenceMap()` 接受 40 或 64 位 OID。
- `validRegistryBundle()` 接受 40 或 64 位 OID。
- `verifyRegistryBundle()` 和 `restoreRegistryBundle()` 仍把 bundle 交给外部 Git，因此 TypeScript fallback 并不支持这些 manifest。

`backend/src/legacy/registry-epochs.ts`

- `gitObjectId` 接受 40 或 64 位。
- `verify()`、`syncRefs()`、`adopt()` 都依赖外部 Git 的解释结果。
- `adopt()` 通过 `verify-commit` 判断签名，生产代码无法在无 Git 环境下复现该语义。

结论是当前代码可以登记 SHA-256 字符串，但不能独立读取或验证 SHA-256 Git 仓库。迁移时必须在 manifest 读取阶段检查 `object_format`，不能让 SHA-256 进入 SHA-1 parser。

## 目标 ObjectFormat API

建议新增 `backend/src/git-core/object-format.ts`，所有 Git 对象层都依赖它。

```ts
type GitHashAlgorithm = "sha1" | "sha256";

type GitObjectFormat = {
  name: GitHashAlgorithm;
  oidBytes: 20 | 32;
  oidHexLength: 40 | 64;
  digest(bytes: Uint8Array): Uint8Array;
  hex(bytes: Uint8Array): string;
  parseOid(value: unknown): string | undefined;
  verifyOid(value: string): boolean;
  packTrailerBytes: 20 | 32;
  bundleObjectFormatLine: string;
};
```

要求：

1. `loose(kind, body, format)` 使用指定 digest 计算 OID。
2. tree entry 读取 `format.oidBytes`，不能写死 20。
3. commit 的 tree、parent、tag object 都使用同一个 format。
4. PACK trailer 使用 `format.packTrailerBytes`。
5. REF_DELTA 读取 `format.oidBytes`。
6. bundle v3 写入 `@object-format=sha1` 或 `@object-format=sha256`。
7. bundle import 先读 header，再选择 parser。header 与实际 pack checksum 不匹配时拒绝。
8. SHA-1 bundle 不能导入 SHA-256 repository，反之亦然。
9. `sha256:` CAS digest 继续使用 MAO CAS 语义，不得作为 Git OID 直接复用。

## SHA-256 实现顺序

### 1. 基础对象

- 抽取 `GitObjectFormat`。
- 将 `machine-git-pack.ts` 的 `sha1`, `loose`, `readGitBundle`, `gitBundle`, `unpackGit` 参数化。
- 对 pack object header 使用对象 kind 和 body size，不改变 Git object canonical bytes。
- 增加 32 字节 REF_DELTA、pack checksum 和 bundle object-format fixtures。

### 2. Tree、commit 和 refs

- 将 `machine-git-local.ts` 的 OID 校验和 tree entry 长度参数化。
- 增加多 parent commit、tag object 和 symbolic HEAD 的 format 检查。
- 通用 refs 校验不能限制 OID 长度为 40。
- Machine 专用 refs 可以在当前版本继续只允许 SHA-1，但必须明确 `Machine Git format: sha1`，不能静默接受 64 位。

### 3. Backup

- `createRegistryBundle()` 使用 `GitRepository.format()`，不再调用 `rev-parse --show-object-format`。
- manifest 的 `object_format` 必须与 repository format 和 bundle header 一致。
- verify 先解析 bundle header、pack checksum、对象闭包和 refs，再写入临时 repository。
- restore 先 quarantine 导入，再原子发布 refs 和 HEAD。
- SHA-256 失败必须返回 `GIT_OBJECT_FORMAT_UNSUPPORTED` 或 `BACKUP_UNSUPPORTED`，不能落入通用 `GIT_FAILED`。

### 4. Git protocol

- Smart HTTP advertisement 中的 OID 解析使用 repository format。
- upload-pack/receive-pack pack writer 和 reader 使用双方协商的 OID 长度。
- `ls-remote`、report-status、ref update 和 lease 校验都必须支持 64 位。
- 客户端收到不同 object format 的远端必须停止，不得尝试转换。

## 提交对象解析

建议新增独立 `GitCommitParser`，业务代码只接收结构化 commit，不自行正则解析。

```ts
type GitCommit = {
  tree: string;
  parents: string[];
  headers: readonly { key: string; value: Uint8Array; continued: boolean }[];
  author: GitIdentity;
  committer: GitIdentity;
  encoding?: string;
  message: Uint8Array;
  signatures: GitCommitSignature[];
};
```

解析规则：

- commit body 以第一个空行分为 header 和 message。
- header 行可以用空格开头的 continuation 行延续。
- `tree` 必须出现一次，`parent` 可以出现多次并保留顺序。
- `author` 和 `committer` 必须在需要发布或治理的 commit 中出现。
- header 和 message 以原始 bytes 保存，不能先强制 UTF-8 再重建 commit。
- 每个 header 和整个 commit body 使用独立大小上限。
- `gpgsig` continuation 内容归入 PGP signature。
- `sshsig` 或 SSH signature header 归入 SSH signature，不把 header 存在视为已验证。
- 解析后的 `tree` 和 `parent` OID 必须由当前 ObjectFormat 校验。

## Git commit signature 验证

### 当前行为

`EpochStore.adopt()` 现在调用 `git verify-commit <commit>`，只要外部 Git 返回成功就视为签名通过。生产代码没有声明签名 keyring、allowed signer、算法白名单或错误分类。

### 目标接口

```ts
interface GitSignatureVerifier {
  verify(commit: GitCommit, policy: GitSignaturePolicy): Promise<GitSignatureResult>;
}

type GitSignaturePolicy = {
  required: boolean;
  allowedAlgorithms: readonly ("openpgp" | "ssh-ed25519" | "ssh-rsa-sha2")[];
  trustedKeys: readonly GitTrustedKey[];
};

type GitSignatureResult =
  | { status: "valid"; algorithm: string; keyId: string }
  | { status: "unsigned" }
  | { status: "invalid"; reason: string }
  | { status: "unsupported"; algorithm?: string };
```

### 处理边界

1. **OpenPGP/GPG**
   - 不能调用 `gpg` 或 `git verify-commit`。
   - 如果核心包没有 OpenPGP parser，必须返回 `GIT_SIGNATURE_UNSUPPORTED`，而不是把签名当作有效。
   - 要保持 Registry 当前要求签名的行为，生产部署需要登记可被 TypeScript verifier 读取的 trusted key 和算法。

2. **SSH commit signature**
   - 使用与 SSH transport 相同的公钥和签名格式 parser。
   - 不能把 `sshsig` header 当成普通文本签名。
   - 校验 namespace、hash algorithm、public key、signature 和 trusted key。

3. **X.509 或其他格式**
   - 首版拒绝并返回 `GIT_SIGNATURE_UNSUPPORTED`。
   - 不得调用外部 helper。

4. **无签名**
   - `required=true` 返回 `unsigned`，映射为现有 `EPOCH_ADOPT_INVALID` 的 `detail.reason = "unsigned"`。
   - `required=false` 可继续，但 receipt 必须记录 `signature.status = "unsigned"`。

5. **签名失败**
   - 返回 `invalid`，不允许 fallback 到未签名路径。
   - 错误详情只包含算法和受控 key id，不包含原始签名或 commit body。

### 与宪法账本的关系

`backend/src/constitution-authority.ts` 的 Ed25519 签名覆盖的是 MAO 宪法账本 JSON 记录。它不验证 Git commit，也不能替代 `GitSignatureVerifier`。两者必须分别配置和审计。

## Changeset 语义

`backend/src/legacy/changesets.ts`：

- 当前通过 `commit.gpgsign=false` 创建候选 commit。
- 纯 TypeScript 迁移应使用 `Repository.commit()`，显式传入 author/committer/date。
- 不应自动给 changeset commit 添加签名，除非产品另行要求。
- 生成的 commit OID 由当前 repository object format 决定。
- 如果 changeset repository 是 SHA-1，输出仍为 40 位；如果支持 SHA-256，输出为 64 位。
- `gitObjectId` 应改为 repository format 的 `parseOid()`，不再接受任意 40/64 位混合值。
- parent、tree、ref CAS 和 rollback receipt 必须使用同一 format。

## Registry 迁移验收

新增或扩展以下测试：

- `backend/tests/git-object-format.test.ts`
  - SHA-1 和 SHA-256 loose object round-trip
  - OID 长度和 hash mismatch
  - tree 20/32 字节 entry
  - commit 多 parent 和非 UTF-8 message
- `backend/tests/git-pack-format.test.ts`
  - SHA-1/256 pack checksum
  - REF_DELTA 20/32 字节 base
  - OFS_DELTA
  - truncated pack、wrong format、cross-format import
- `backend/tests/git-bundle-format.test.ts`
  - v2 SHA-1
  - v3 `@object-format=sha256`
  - prerequisite 行和 ref validation
- `backend/tests/git-signature.test.ts`
  - unsigned required/optional
  - invalid signature
  - trusted SSH signature
  - unsupported OpenPGP result
- `backend/tests/registry-native-free.test.ts`
  - EpochStore.open/build/adopt/syncRefs with empty PATH
  - unsigned adoption keeps `reason: unsigned`
  - unsupported signature keeps stable error
- `backend/tests/backup-native-free.test.ts`
  - SHA-1 backup/restore
  - SHA-256 backup/restore
  - bundle/object format mismatch
  - corrupted pack/trailer and missing object

## Implementation exit criteria

- No production parser assumes 20-byte OID after object-format migration.
- No production code accepts 40 or 64 OID solely because regex permits both.
- Backup manifest, repository, bundle and pack agree on the same object format.
- Registry signed adoption has a TypeScript verifier or a stable unsupported error; no external `verify-commit` remains.
- Changeset commits use repository format and do not call Git environment variables.
- SHA-256 and signature tests run in native-free mode with empty PATH.
