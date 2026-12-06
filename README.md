# DSH Shared Memory — 摘要共享

在 **DeepSeek Harness 0.2.2-rc.5** 上，按显式指定的 ID，把人工审阅过的简短摘要推送到一个或多个显式配置的对端，或从这些对端拉回。它不共享会话历史、凭证、OpenViking 数据库、完整文档或目录；没有 discovery、定时器、监听、自动同步或目录导入。安装后默认禁用，不注册工具、不写文件、不连接网络。

这个版本的部署模型是 **A = DSH Host（发起 push/pull），B1…Bn = 专用 SSH 摘要端点**（单 peer 时 n = 1）。每个 B 都不需要运行 DSH，也不应使用存放 DSH/OpenViking 私密数据的用户账号；每个 B 使用自己的摘要根目录、专用账号与 host key pin。当前仅验证合成数据与本机 DSH 契约；生产或真实双机 SSH 验收不在此版本证据内。

## 评审包与安装方式

- 开发和 CLI：Linux/POSIX 本地文件系统（UID、`O_NOFOLLOW` 和原子目录重命名），Node **20.19.0+**，客户端 `/usr/bin/ssh`。DSH rc.5 自身须按其要求使用 Node **24.9.0+**；覆盖率门槛使用 Node 24。
- 当前 `dsh-summary-relay` 只是本地审阅包名；**不要从 npm 按此名字安装，也不要用它发布**。包为 `private: true`，插件市场不列出该包；须先获得唯一、获授权的包名，才能另行考虑市场发布。本包不运行发布脚本。
- 在项目目录使用锁文件安装依赖，并指定本机官方 `@deepseek-ai/dsh` 的安装目录：

  ```sh
  npm ci --ignore-scripts
  DSH_CONTRACT_ROOT=/absolute/path/to/node_modules/@deepseek-ai/dsh npm run pack:artifact
  ```

  门槛通过后才在 `dist/` 产出本地 tarball。装入**独立测试 profile**时，按 DSH 官方本地 bundle 流程引用 tarball 的绝对路径（不要用裸包名，不要装进正在使用的 profile）：

  ```sh
  dsh plugin --profile summary-demo add /absolute/path/to/dist/dsh-summary-relay-0.2.0.tgz
  ```

  `engines.dsh` 对 rc.5 精确锁定。bundle 由 `dsh.bundle.patch` 和命名的 `apply`/`inject`/`Config` 构成；使用 Host 注入的 `tools` 服务，不额外安装 Host SDK peer。`@deepseek-ai/schemastery` 是随包解析的普通运行依赖。页名称、描述和图标与 bundle 一起打包。

## 先配对，再启用

1. **在 B 上**用非 root 专用账号 `dshsum`，只为摘要服务配置一个专用公钥（A 保管对应独立私钥）。管理员安装已审阅的 peer 代码，固定绝对 Node、代码和存储路径；代码与 SSH 授权配置必须不可由远端会话改写。该账号不用作其他 SSH 登录，不持有任何 DSH、OpenViking 或其他凭证。**sshd 侧应对该专用账号禁用 `AcceptEnv` 和 `PermitUserEnvironment`**。A 与每个 B 各自使用独立的摘要根目录（示例 B 为 `/var/lib/dshsum/.dsh-shared-memory`，所有者 `dshsum`、权限 `0700`）；设置文件系统配额或等效隔离以限制已配对客户端的写入量。
2. 在 B 的 `authorized_keys` 中对该公钥使用 **`restrict` 和固定命令**；对该专用账号关闭口令/交互登录和转发，并核对实际的 `sshd` 策略。以下是占位示例，不使用来自调用者的任何参数或环境变量来构造命令：

   ```text
   restrict,command="/usr/bin/node /opt/shared-summary/bin/peer.mjs /var/lib/dshsum/.dsh-shared-memory" ssh-ed25519 <A 的专用客户端公钥>
   ```

   peer 拒绝 root，且只接受原请求 `dsh-shared-memory-v1`。不接受 shell、SFTP、rsync、文件路径、查询所有 ID 或转发。不要让 B 的 `sshd` 接收可控制 Node 启动或命令环境的客户端变量（例如 `NODE_OPTIONS`）。
3. **在 A 上**通过独立可信渠道核验 B 的 SSH host key 指纹后，将**一个**原始 host key 写入专用 `known_hosts`：默认端口用 `peer.example`，非 22 端口用 `[peer.example]:2222`。不接受通配别名、证书 CA、多条信任规则或首次连接自动授信。客户端采用 `BatchMode=yes`、`StrictHostKeyChecking=yes`，拒绝 `ssh-agent`、外部 SSH 配置、跳板、转发和主机密钥自动更新；私钥必须可在无交互时使用，且只能对应 B 上这条受限授权。
4. 用 **DSH 插件配置编辑器**为 `dsh-summary-relay` 配置以下字段，最后设置 `enabled: true`。A 的私钥、host pin 文件须在 A 所有的 `0700` 专用目录 `.dsh-shared-memory-ssh` 下，不放进摘要存储；私钥 `0600`，建议 host pin 也 `0600`。路径用绝对值，不使用 `~`、变量或 `%` 展开。

| 字段 | 默认值 | 要求 |
| --- | --- | --- |
| `enabled` | `false` | 配对后手动启用 |
| `storeRoot` | 空 | 本机私有目录，绝对规范路径以 `/.dsh-shared-memory` 结尾；父目录已存在。不得在 DSH、Session、OpenViking、凭证或 SSH 目录下 |
| `sshTarget` | 空 | 单一、明确的非 root `user@host`；主机名/IPv4，无内嵌端口 |
| `peer` | 空 | 仅在 `sshTarget` 为空时作为同格式的手工目标；不代表 discovery |
| `peers` | 未设置 | 1–32 个显式 peer：目标字符串或 `{ target, retries, timeoutMs, sshPort, sshIdentityFile, sshKnownHostsFile }`；与 `sshTarget` / `peer` **互斥**（同时给出即 `ERR_CONFIG`），空数组即 `ERR_CONFIG`，目标不得重复；`retries` 为 `0–3`（默认 `1`），其余字段缺省时沿用顶层值；各 peer 独立失败隔离 |
| `sshPort` | `22` | `1–65535` |
| `sshIdentityFile` | 空 | 单独私钥，绝对 ASCII 路径，不含空格/令牌 |
| `sshKnownHostsFile` | 空 | 单独 pin 文件，同上 |
| `timeoutMs` | `12000` | 单次 SSH 请求超时，`250–60000` 毫秒 |

不从环境变量补全启用、目标或存储配置；已设置的 `DSH_HOME`、`OPENVIKING_HOME`、`OPENVIKING_DATA_DIR` 只可额外拒绝重叠路径。存储、私钥和 pin 的父路径拒绝符号链接和不安全的共享写权限。

## 整理及同步

先人工从**获准公开的内容**整理摘要。CLI 只收标准输入里的 `{id, summary, source}`；它不接受输入文件路径或自动读取任何 Session。`source` 是简短公开标签，不是源路径、URL、会话标识或凭证。示例全部是合成数据：

```sh
printf '%s\n' '{"id":"Release notes example","summary":"A synthetic reviewed summary.","source":"Public fixture"}' |
  dsh-summary-relay-stage /absolute/sandbox/.dsh-shared-memory
```

- `dsh_shared_memory_sync`：`{"ids":["Release notes example"],"direction":"push","dryRun":true}`。每次 `1–20` 个互异的逻辑 ID，可含空格，但不是路径，不支持通配符。`direction` 为 `push`、`pull` 或 `both`（默认）。核对预览后，经用户授权才用相同 ID 和方向显式调用 `dryRun: false`；评估目标、授权与 ID 的职责在操作者/Host 调用方。
- `dsh_shared_memory_status`：`{}`，只返回进程内 `running`，不读取存储或发起网络。
- 预览只交换选定 ID 的哈希清单，不创建目录，不写账本、不落地摘要、不更新 SSH pin；可能产生常规 SSH 端认证日志或文件系统 atime。实际记录仅包含 `id`、`summary`、`source`、`sha256`（对 `[id, source, summary]` 的 UTF-8 JSON 求 SHA-256）。每份摘要最多 8192 UTF-8 字节；返回给 Host 的报告只有动作与计数，不含正文。
- 相同 ID/哈希去重；同 ID 不同哈希返回 `ERR_CONFLICT`。计划阶段一旦发现冲突，在任何传输前停止；并发冲突也不替换任何记录。不覆盖、不删除、不隐式合并；人工评审后要保留不同内容，请使用**新 ID**。批量不是事务：后续项失败或连接中断时，较早已落盘的独立摘要仍保留；可重新预览后重试。每个 peer 使用增量水位去重；读取失败时回退到原有全量哈希比较，不改变旧 wire protocol v1。三节点独立进程测试用真实降权子进程（uid/gid 65534）验证故障隔离与重复摘要幂等。进程内重复调用直接拒绝且不排队，跨进程写入用独占原子发布。远端已收到的写入不会因取消而回滚。
- Store 只按选定 ID 的哈希定位私有常规文件，不扫描目录；拒绝 symlink、外部硬链接、FIFO、无效 JSON 或不匹配的哈希/ID。信任本机管理员与同 UID 的代码；摘要内容由人工审阅，不声称自动辨识秘密、替代 OS 权限或阻止已破坏的主机。使用专用本地文件系统和 B 端账号，不与其他应用共享目录或 UID。

## 单 peer 与多 peer 的差异

线上协议不变：`SSH_ORIGINAL_COMMAND` 仍是 `dsh-shared-memory-v1`，wire version 仍为 1，摘要信封与校验和定义不变。变化的是配置、JS API 与工具结果形状，因此不要仅凭「协议版本仍为 1」推断所有接口兼容。

| 方面 | 旧单 peer（`sshTarget` / `peer`） | 新多 peer（`peers`） |
| --- | --- | --- |
| 输入 | `enabled` + `storeRoot` + `sshTarget`（或 `peer`）+ 顶层 `sshPort` / `timeoutMs` / 凭据 | `enabled` + `storeRoot` + `peers`（1–32 个目标字符串或对象）；每 peer 可覆盖 `retries` / `timeoutMs` / `sshPort` / `sshIdentityFile` / `sshKnownHostsFile`；与 `sshTarget` / `peer` 互斥 |
| 目标缺失 | `enabled: true` 且没有目标 → `ERR_CONFIG` | 同样拒绝；`peers: []` 也是 `ERR_CONFIG`，不会退化成空跑 |
| 返回形状 | `{ direction, dryRun, actions: [{ id, action }], stored }` | `{ direction, dryRun, peers: [{ target, status, attempts, actions, stored, conflicts, error? }] }` |
| 超时与重试 | 单次请求超时 `timeoutMs`；不重试 | 每 peer 独立 `timeoutMs`；失败按 `retries`（0–3，默认 1）重试，`attempts` 为实际尝试次数；`ERR_CONFLICT` 与取消不重试 |
| 部分成功 | 无隔离：任一失败即整个调用抛出；已落盘的写入保留 | 每 peer 独立结果：一个 peer 失败不影响其他 peer，失败项为 `status: "error"` 并带 `error.code` / `error.message` |
| 冲突 | 抛 `ConflictError`（`ERR_CONFLICT`，`conflict` 列出 ID），计划阶段冲突不传输 | 不抛：该 peer 为 `status: "conflict"` 且 `conflicts` 列出 ID，其余 peer 继续 |
| 取消 | `sync()` reject | 整体 resolve；取消后不再重试，受影响 peer 为 `status: "error"`（`error.message` 为 `This operation was aborted`），未完成的写入无副作用 |
| 去重 | 每次全量哈希比较 | 每 peer 增量水位；水位读取失败时回退到全量哈希比较 |

## 本地验证与发布门槛

```sh
npm test
npm run check
npm run lint
npm run test:coverage
DSH_CONTRACT_ROOT=/absolute/path/to/node_modules/@deepseek-ai/dsh npm run test:host
npm run build
```

未设置 `DSH_CONTRACT_ROOT` 时，`npm run test:host` 依次尝试包解析与基于 `process.execPath` 的全局安装路径；都找不到时显式跳过并写明原因。覆盖率门槛为发布包生产代码的**行、分支、函数均至少 81%**，用 Node 24 原生执行器生成 `coverage/lcov.info`。`npm run build` 检查 bundle、锁文件与 tarball 白名单，并生成 `dist/bundle-manifest.json`。单元/集成测试使用合成目录、子进程和信道；OpenSSH 测试用 `ssh -G` 检查实际解析选项而**不建立连接**。CI 保留 Node 20.19.0/22/24 矩阵；手动候选流程只上传验证产物，不创建 release/tag，也不使用发布凭证。老的 discovery/client 草稿不进入 bundle。

许可证：[MIT](<LICENSE>)。
