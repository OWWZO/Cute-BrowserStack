# BSK TypeScript CLI 本地 IPC 传输开发计划

> 文档状态：Core implementation complete（2026-11-08；本地 IPC + CLI transport 已验证）  
> 编写日期：2026-11-07  
> 适用仓库：`Cute-BrowserStack`  
> 目标组件：`adapter-host`  
> 目标分支建议：`feature/bsk-local-ipc-transport`  
> 协议基线：BrowserSkill 0.4.2 / `bsk-protocol` 1.8

## Implementation status

已完成：

- `bsk-cli --transport local`。
- `BSK_HOME` / `daemon.json` 发现。
- Windows named pipe / Unix UDS JSON-line IPC。
- local `session.start` / `session.stop` / `session.list`。
- local `browsers`。
- local `upload` / `download`。
- local 模式下拒绝 `cookies` / `frames` / `cdp`。
- 取消、超时、断连、响应 id 校验。
- Windows 实机验证：`browsers → session start → navigate → observe → session stop`。

尚未包含：

- daemon 自动启动。
- local session alias（强制使用调用方 session id）。
- Rust daemon 源码修改。

---

## 1. 背景

当前 TypeScript 重写的 `bsk-cli` 只支持远程 WebSocket 网关：

```text
Java Agent
  -> TypeScript bsk-cli
  -> WebSocket
  -> Java BSK 网关
  -> BSK 浏览器扩展
  -> 浏览器
```

该链路适合 Java Agent 和云端 Agent，但不能直接服务本机 Agent。

本机 Agent 需要的是：

```text
本地 Agent
  -> TypeScript bsk-cli
  -> Windows named pipe / Unix UDS
  -> 本机常驻 Rust daemon
  -> BSK 浏览器扩展
  -> 浏览器
```

本计划的目标是让同一份 TypeScript `bsk-cli` 同时支持这两种传输，而不是维护两套 CLI。

---

## 2. 范围

### 2.1 本期范围

- 为 TypeScript `bsk-cli` 增加 `local` 传输。
- 本地模式直接连接本机 Rust daemon 的 named pipe / UDS。
- 复用 Rust daemon 已有的本地 IPC 协议。
- 保持现有 `remote` 模式行为不变。
- Windows first，Unix UDS 同步实现。
- 为本地模式增加发现、超时、取消和错误处理。
- 增加单元测试、模拟 IPC 测试和实机验收步骤。

### 2.2 非目标

- 不调用官方 `bsk.exe`。
- 不重写 Rust daemon。
- 不把 daemon 逻辑搬到 Java 或 TypeScript。
- 不修改 Java BSK 网关。
- 不修改 BSK 浏览器扩展协议。
- 不实现本地 daemon 自动启动。
- 不把 OpenCLI 的 `browser-extension` 混入 BSK 原生模式。
- 不恢复 `tool.cookies`、`tool.frames`、`tool.cdp` 这类 Cute 扩展专属方法。

---

## 3. 当前事实

| 组件 | 当前事实 | 来源 |
|---|---|---|
| TypeScript CLI | 只支持远程 WebSocket，且明确不启动本地 daemon | `adapter-host/src/bsk-cli.ts:7` |
| 远程 endpoint | 只接受 `ws://` / `wss://` 网关 | `adapter-host/src/bsk/endpoint.ts:5` |
| Rust CLI IPC | Windows 使用 per-user named pipe，Unix 使用 UDS | `BrowserSkill/crates/bsk-cli/src/ipc_client.rs:8` |
| daemon 发现 | `daemon.json` 包含 `pid`、`sock_path`、`ws_port`、`version` | `BrowserSkill/crates/bsk-cli/src/daemon/info.rs:22` |
| Windows 管道 | daemon 把实际 pipe 名写入 `daemon.json.sock_path` | `BrowserSkill/crates/bsk-cli/src/daemon/start.rs:551` |
| IPC 帧 | 一行一个 JSON；请求 `{id, method, params?}`；响应 `{id, result}` 或 `{id, error}` | `BrowserSkill/crates/bsk-cli/src/daemon/ipc.rs:1767` |
| 会话差异 | remote 走扩展层 `tool.session_start/stop`；local 应走 daemon 层 `session.start/stop` | `adapter-host/src/bsk/commands/session.ts:88` |
| 扩展专属方法 | `tool.cookies`、`tool.frames`、`tool.cdp` 不在 Rust `Method` 枚举中 | `adapter-host/src/bsk/methods.ts:98` |

---

## 4. 目标架构

```text
bsk-cli.ts
  └─ BskConnectionFactory
       ├─ RemoteWebSocketConnection
       │    └─ 复用现有 BskClient
       └─ LocalIpcConnection
            ├─ daemon-discovery.ts
            ├─ json-line-codec.ts
            └─ local-ipc-client.ts

commands/*
  └─ SessionStrategy
       ├─ RemoteSessionStrategy
       └─ LocalSessionStrategy
```

核心原则：

1. 命令层只依赖统一的 `BskCaller` 和 `SessionStrategy`。
2. 传输差异只存在于连接层。
3. 会话生命周期差异只存在于会话策略层。
4. 命令参数和模型可见的输出结构尽量保持一致。
5. remote 默认行为不能变化。

---

## 5. 统一连接接口

建议新增：

```ts
export interface BskConnection {
  call<T = unknown>(
    method: Method,
    params?: unknown,
    options?: BskCallOptions,
  ): Promise<T>;
  cancel(rpcId: string): Promise<unknown>;
  close(): Promise<void>;
  readonly transport: 'remote' | 'local';
}
```

现有 `BskClient` 作为 `RemoteWebSocketConnection` 的实现。

新增 `LocalIpcClient` 作为 `LocalIpcConnection` 的实现。

CLI 运行时不再直接依赖 `BskClient.connect()`，而是通过工厂选择：

```text
remote -> BskClient.connect()
local  -> LocalIpcClient.connect()
```

---

## 6. CLI 设计

### 6.1 新增参数

```text
--transport local|remote
--bsk-home <path>
--daemon-socket <path>
```

### 6.2 环境变量

```text
OPENCLI_BSK_TRANSPORT=local|remote
BSK_HOME=<daemon-home>
```

remote 继续使用：

```text
OPENCLI_BSK_RELAY_URL
OPENCLI_BSK_VISITOR_ID
OPENCLI_RELAY_SECRET
OPENCLI_RELAY_BROWSER_ID
```

### 6.3 默认行为

- 默认 `transport=remote`。
- `--transport remote` 时，local 参数不参与连接。
- `--transport local` 时，不允许再传 `--relay`。
- `--daemon-socket` 优先于 `daemon.json.sock_path`，主要用于测试和特殊部署。
- `--bsk-home` 优先于 `BSK_HOME`。

### 6.4 本地模式示例

```powershell
bsk --transport local status
bsk --transport local browsers
bsk --transport local session start --browser <instance-id>
bsk --transport local navigate https://example.com --session <returned-session-id>
bsk --transport local observe --session <returned-session-id>
bsk --transport local session stop <returned-session-id>
```

### 6.5 远程模式示例

```powershell
$env:OPENCLI_BSK_RELAY_URL = "ws://127.0.0.1:8100/api/agent/browser/bsk-cli"
bsk status
bsk session start --session my-session
```

---

## 7. 本地 IPC 详细设计

### 7.1 daemon 发现

1. 读取 `--bsk-home`。
2. 未设置时读取 `BSK_HOME`。
3. 未设置时使用用户目录下的 `.bsk`。
4. 读取 `<bsk-home>/daemon.json`。
5. 使用其中的 `sock_path` 作为连接目标。

`daemon.json` 字段：

```json
{
  "pid": 1234,
  "sock_path": "\\\\.\\pipe\\bsk-daemon-...",
  "ws_port": 52800,
  "version": "0.4.2",
  "started_at_epoch_secs": 0
}
```

不允许 TS 自己重新计算 Windows pipe hash。`daemon.json.sock_path` 是唯一事实源。

### 7.2 连接方式

Windows：

```ts
net.connect({ path: daemonInfo.sock_path })
```

Unix：

```ts
net.connect({ path: daemonInfo.sock_path })
```

行为与 Rust CLI 对齐：

- 每次 `call` 建立一条新连接。
- 发送一行 JSON。
- 读取一行 JSON。
- 关闭连接。
- 不同调用之间不共享 socket。

### 7.3 请求帧

```json
{
  "id": "bsk-local-abc-1",
  "method": "system.status",
  "params": {}
}
```

`params` 不存在时省略，保持与 Rust serde 序列化一致。

### 7.4 响应帧

成功：

```json
{
  "id": "bsk-local-abc-1",
  "result": {}
}
```

失败：

```json
{
  "id": "bsk-local-abc-1",
  "error": {
    "code": "timeout",
    "message": "operation timed out",
    "data": {}
  }
}
```

必须校验响应 `id` 与请求 `id` 完全一致。

### 7.5 取消

`AbortSignal` 触发时：

1. 保留原调用正在等待的响应。
2. 新开一条 IPC 连接。
3. 发送 `{id, method:"cancel", params:{rpc_id:<原请求 id>}}`。
4. 等待 daemon 确认 `cancelled`，或等待取消宽限期。
5. 原调用仍以 daemon 返回的最终结果为准，避免把“可能已经执行”的动作误报为未执行。

### 7.6 超时

- 连接超时：建议 2-5 秒。
- 普通 RPC 超时：沿用现有命令层 `BskCallOptions.timeoutMs`。
- 取消帧超时：沿用现有 `CANCEL_FRAME_TIMEOUT`。
- 取消宽限期：沿用现有 `CANCEL_RESPONSE_GRACE`。

### 7.7 事件帧

CLI 侧 IPC 正常情况下只返回 response。

如果收到 event 或 request 帧：

- 记录协议错误。
- 当前调用立即失败。
- 不静默吞掉。

---

## 8. 会话策略

### 8.1 方法映射

| 操作 | remote | local |
|---|---|---|
| 新建会话 | `tool.session_start` | `session.start` |
| 可恢复新建 | `session.start_tracked` | `session.start_tracked` |
| 停止会话 | `tool.session_stop` | `session.stop` |
| 停止全部 | `session.stop_all` | `session.stop_all` |
| 会话列表 | `session.list` | `session.list` |
| 会话请求 | `session.request` | `session.request` |

### 8.2 session id 语义

remote：

- 扩展层 `tool.session_start` 要求调用方自带 `session_id`。
- CLI 在未显式传 `--session` 时生成新 id。

local：

- daemon 层 `session.start` 不接受 `session_id`。
- daemon 自己生成 session id。
- CLI 必须返回 daemon 返回的 `session_id`。
- `--session` 只用于后续命令，不用于强制指定 local 新会话 id。
- local 模式对 `session start --session` 的显式输入应给出明确错误，避免假装接受但不生效。

如果未来要求在 local 模式强制指定 session id，需要单独修改 Rust daemon 或增加本地 alias 机制，不放在本期。

### 8.3 能力矩阵

| 命令 | local | remote | 说明 |
|---|---|---|---|
| `status` | 支持 | 支持 | local 使用 `system.status` |
| `browsers` | 支持 | 支持 | local 使用 `browser.list` |
| `session start` | 支持 | 支持 | session id 语义不同 |
| `session stop` | 支持 | 支持 | local 使用 daemon 层 |
| `session list` | 支持 | 支持 | 都由 daemon/网关方法应答 |
| 普通 `tool.*` | 支持 | 支持 | 由 daemon 转发扩展 |
| `cookies` | 不支持 | 支持 | 属于 Cute 扩展专属方法 |
| `frames` | 不支持 | 支持 | 属于 Cute 扩展专属方法 |
| `cdp` | 不支持 | 支持 | 属于 Cute 扩展专属方法 |
| `handshake` | 不支持 | 仅诊断 | local CLI 不走扩展握手 |

不支持的命令必须返回结构化错误，不能把请求发到 Rust daemon 后再等待失败。

---

## 9. 错误模型

建议本地传输错误统一包含：

- 原因。
- 检查项。
- 下一步动作。

示例：

```text
Error: local_daemon_unavailable
Reason: no BSK daemon is listening on the configured IPC endpoint
Check: BSK_HOME=<path>; daemon.json exists and sock_path is reachable
Action: start the local Rust daemon, then retry
```

需要覆盖的错误：

| 场景 | 建议错误 |
|---|---|
| `daemon.json` 不存在 | `local_daemon_unavailable` |
| `daemon.json` 解析失败 | `local_daemon_discovery_failed` |
| socket/pipe 不存在 | `local_daemon_unavailable` |
| Windows pipe busy | `local_daemon_busy` |
| Windows access denied | `local_daemon_access_denied` |
| 连接超时 | `local_daemon_timeout` |
| 响应 id 不匹配 | `protocol_error` |
| daemon 返回标准错误 | 原样映射为 `BskRpcError` |
| local 不支持的方法 | `unsupported_transport` |

错误文本只用于用户和 Agent 判断，不改变协议层的标准错误码。

---

## 10. 开发阶段

### P0：基线与契约冻结

预计：0.5 天

任务：

- 从当前 `sync/browserskill-0.4.2` 切出 `feature/bsk-local-ipc-transport`。
- 录制定量基线：现有 remote CLI 的测试、输出和退出码。
- 编写 transport/session/capability 契约文档。
- 确认 Rust daemon 版本和实际 `daemon.json`。

验收：

- remote 基线测试全部通过。
- 契约文档列出所有差异。
- 不修改 Java、Rust daemon 和扩展。

### P1：连接接口和 CLI 传输选择

预计：1 天

任务：

- 新增 `BskConnection`。
- 让 `BskClient` 实现统一接口。
- 改造 `BskCliClientFactory` 和 `getClient()`。
- 增加 `--transport`、`OPENCLI_BSK_TRANSPORT`。
- `remote` 保持默认。

验收：

- remote 行为无变化。
- local 不再要求 relay URL。
- 传输选择有单元测试。

### P2：本地 daemon 发现和 IPC 客户端

预计：2-3 天

任务：

- 实现 `BSK_HOME` 和 `daemon.json` 发现。
- 实现 Windows named pipe / Unix UDS 连接。
- 实现 JSON line 编解码。
- 实现响应 id 校验。
- 实现标准错误映射。
- 实现超时和取消。
- 实现 `--daemon-socket` 测试入口。

验收：

- 模拟 IPC server 测试通过。
- Windows named pipe 和 Unix UDS 路径均有测试。
- 取消不会挂死。
- 连接失败有清晰错误。

### P3：会话策略和能力矩阵

预计：2 天

任务：

- 新增 `SessionStrategy`。
- local 使用 `session.start` / `session.stop`。
- remote 保持 `tool.session_start` / `tool.session_stop`。
- 明确 local session id 由 daemon 分配。
- 增加 `cookies`、`frames`、`cdp` 的 local 拒绝对话。
- 增加 `handshake` 的 local 拒绝。

验收：

- local 不发送扩展层 session 方法。
- remote 不发送 daemon 层 session 方法。
- 不支持的方法在本地提前失败。

### P4：CLI 参数和错误体验

预计：1 天

任务：

- 增加 `--bsk-home`、`--daemon-socket`。
- 增加参数互斥校验。
- 增加 local 连接错误提示。
- 更新 `--help`。
- 更新 JSON 错误信封。

验收：

- `--transport local --relay ...` 明确报错。
- local 不读取 secret 和 visitor id。
- remote 不读取 `BSK_HOME`。

### P5：测试和实机验收

预计：2 天

任务：

- 单元测试。
- 模拟 IPC 集成测试。
- Windows 实机 daemon 测试。
- remote 回归测试。
- 本地 Agent 全链路测试。

验收：

- 完成第 12 节验收矩阵。
- 没有只靠单元测试就宣称端到端完成。

### P6：文档与发布

预计：0.5-1 天

任务：

- 更新 `adapter-host/README.md`。
- 增加本地模式配置说明。
- 增加故障排查。
- 更新 changelog 或发布说明。

验收：

- 用户能按文档启动 local 模式。
- 文档明确 local 不启动 daemon。

---

## 11. 文件改动清单

| 文件 | 改动 |
|---|---|
| `adapter-host/src/bsk/connection.ts` | 新增统一连接接口 |
| `adapter-host/src/bsk/local/discovery.ts` | 新增 daemon 发现 |
| `adapter-host/src/bsk/local/json-line-codec.ts` | 新增 JSON line 编解码 |
| `adapter-host/src/bsk/local/local-ipc-client.ts` | 新增本地 IPC 客户端 |
| `adapter-host/src/bsk/local/local-errors.ts` | 新增本地错误转换 |
| `adapter-host/src/bsk/session-strategy.ts` | 新增会话策略 |
| `adapter-host/src/bsk/transport-capabilities.ts` | 新增能力矩阵 |
| `adapter-host/src/bsk-cli.ts` | 增加 transport 选择和参数 |
| `adapter-host/src/bsk/env.ts` | 增加本地模式环境变量 |
| `adapter-host/src/bsk/commands/session.ts` | 接入会话策略 |
| `adapter-host/src/bsk/index.ts` | 导出新模块 |
| `adapter-host/src/bsk/local/*.test.ts` | 新增测试 |
| `adapter-host/src/bsk-cli.test.ts` | 增加 transport 测试 |
| `adapter-host/README.md` | 本地模式说明 |

---

## 12. 测试计划

### 12.1 单元测试

| 用例 | 预期 |
|---|---|
| `daemon.json` 存在且合法 | 正确解析 `sock_path` |
| `BSK_HOME` 覆盖 | 使用指定目录 |
| `daemon.json` 缺失 | `local_daemon_unavailable` |
| `daemon.json` 损坏 | `local_daemon_discovery_failed` |
| JSON 响应分片 | 正确拼成一行 |
| 多行响应 | 只读取当前请求对应响应 |
| 响应 id 不匹配 | `protocol_error` |
| `{id,result}` | 成功 |
| `{id,error}` | 保持原始错误码 |
| event 帧 | 协议错误 |
| AbortSignal | 发送 cancel |
| cancel 无确认 | 宽限期后取消 |
| `tool.cookies` local | `unsupported_transport` |
| `session.start` local | 使用 daemon 方法 |
| `tool.session_start` remote | 保持原方法 |

### 12.2 模拟 IPC 集成测试

使用 Node `net.createServer()` 创建临时 named pipe / UDS，模拟 daemon：

- 正常请求响应。
- 响应延迟。
- 主动断开。
- 返回标准错误。
- 并发请求。
- 取消请求。

### 12.3 Windows 实机测试

1. 启动本机 Rust daemon。
2. 确认扩展处于 Local connection。
3. 执行 `bsk --transport local status --json`。
4. 执行 `bsk --transport local browsers --json`。
5. 执行 `session start`。
6. 执行 `navigate`、`observe`、`click`。
7. 执行 `session stop`。
8. 确认没有启动 Java 后端。
9. 确认没有启动官方 `bsk.exe`。

### 12.4 remote 回归

- 现有 remote 单元测试全部通过。
- Java Agent 路径的行为、参数和输出不变。
- `OPENCLI_BSK_RELAY_URL` 仍然有效。
- `X-Adapter-Secret` 和 `user_id` 逻辑不变。

---

## 13. 验收标准

1. `bsk --transport local status` 能读取本机 daemon 状态。
2. `bsk --transport local browsers` 能列出本机已连接浏览器。
3. `bsk --transport local session start` 返回 daemon 分配的 session id。
4. 使用该 session id 可以执行 `navigate`、`observe`、`click`。
5. `bsk --transport local session stop` 正常释放会话和标签页。
6. local 模式不依赖 Java 网关。
7. local 模式不启动官方 `bsk.exe`。
8. local 模式不读取 relay secret 和 visitor id。
9. remote 模式现有行为不变。
10. Windows named pipe 和 Unix UDS 都有自动化测试。
11. 取消、超时、daemon 断开都不会挂死。
12. `cookies/frames/cdp` 在 local 模式返回明确不支持错误。

---

## 14. 风险与应对

| 风险 | 影响 | 应对 |
|---|---|---|
| Windows named pipe `EBUSY` / `EPERM` 行为不一致 | 本地连接不稳定 | 在 Windows 实机最先验证 |
| local session id 由 daemon 分配 | 与 remote 语义不同 | 明确文档和 CLI 错误 |
| Rust daemon 方法表随版本变化 | TS 协议漂移 | 保留 `methods.test.ts` 源码 diff |
| local 模式没有自动启动 | daemon 未运行时直接失败 | 提供清晰启动提示 |
| Cute 扩展专属方法被误用 | Rust daemon 解析失败 | 能力矩阵提前拒绝 |
| 多进程并发调用 | socket 竞争或响应错配 | 每次调用独立连接，随机 id，严格校验 |

---

## 15. 本期假设

1. 本机 Rust daemon 已经由用户或安装器启动。
2. daemon 版本与 TS CLI 的协议基线兼容，建议同一版本或至少同 major protocol。
3. 本机使用官方/自定义 BSK 扩展，不使用 OpenCLI 的旧 Cute 扩展。
4. local 模式只允许本机访问，不暴露网络端口。
5. 本地 Agent 可以直接执行 TypeScript CLI。

---

## 16. 参考资料

- `adapter-host/src/bsk-cli.ts`
- `adapter-host/src/bsk/client.ts`
- `adapter-host/src/bsk/endpoint.ts`
- `adapter-host/src/bsk/commands/session.ts`
- `adapter-host/src/bsk/methods.ts`
- `BrowserSkill/crates/bsk-cli/src/ipc_client.rs`
- `BrowserSkill/crates/bsk-cli/src/daemon/ipc.rs`
- `BrowserSkill/crates/bsk-cli/src/daemon/paths.rs`
- `BrowserSkill/crates/bsk-cli/src/daemon/info.rs`
- `BrowserSkill/crates/bsk-cli/src/daemon/start.rs`
- `BrowserSkill/crates/bsk-protocol/src/frame.rs`
- `BrowserSkill/crates/bsk-protocol/src/system.rs`
