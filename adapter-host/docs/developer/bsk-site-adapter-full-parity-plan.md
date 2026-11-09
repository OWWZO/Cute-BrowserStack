# BSK 站点适配器本地/云端全能力对齐开发计划

> 文档状态：Implemented（云端文件传输延期）
> 编写日期：2026-11-08  
> 适用仓库：`Cute-BrowserStack`  
> 目标组件：`adapter-host`、`BrowserSkill`、Java BSK 网关  
> 目标分支建议：`feature/bsk-site-adapter-full-parity`  
> 协议基线：BrowserSkill 0.4.2 / `bsk-protocol` 1.8  
> 前置计划：`bsk-local-ipc-transport-plan.md`

## 0. 决策摘要

本计划采用 **单一站点适配器层 + 双命令入口 + 可插拔 BSK 传输层** 的方案：

```text
                         adapter-host/clis/*
                         一份站点适配器
                                |
                                v
                       executeCommand + IPage
                          /              \
                         /                \
          opencli <site> ...          bsk <site> ...
                 |                         |
                 v                         v
            OpenCliPage                CutePage
                 |                         |
        BrowserBridge/CDPBridge      BSK 浏览器原语
                 |                         |
                 v                         v
          原有 OpenCLI 链路       RemoteBskTransport / LocalBskTransport
```

核心原则：

1. `clis/` 只保留一份，本地和云端不复制站点适配器。
2. 站点适配器只依赖 `IPage`，不感知 OpenCLI/BSK 的实现细节。
3. 命令入口决定页面实现：
   - `opencli <site> ...` 使用 `OpenCliPage`，保留原有 BrowserBridge/CDPBridge 逻辑。
   - `bsk <site> ...` 使用 `CutePage`，映射到 BSK 浏览器原语。
4. local/remote 的差异只存在于 BSK 传输层和会话生命周期。
5. 不允许为了兼容而在每个站点适配器里复制 opencli/bsk 分支。
6. 命令入口一旦选定，不允许自动切换到另一套浏览器原语；缺少能力时返回明确的 capability 错误。
7. 云端 upload/download 本期先不实现；依赖远程文件传输的命令在兼容矩阵中单独标记，不能算作已通过。

这不是“所有站点命令都必须走 CutePage → BSK 原语”。同一份站点适配器可以
被两种浏览器原语执行，具体走哪一套由命令前缀决定：

| 命令形态 | 分发结果 | 浏览器原语 |
|---|---|---|
| `opencli <site> <command> [args]` | 站点适配器 | `OpenCliPage` → BrowserBridge/CDPBridge |
| `bsk <site> <command> [args]` | 站点适配器 | `CutePage` → BSK 原语 |
| `bsk <native-command> [args]` | BSK 原生命令 | BSK 原语 |
| `bsk adapter <site> <command> [args]` | 站点适配器 | `CutePage` → BSK 原语 |

`opencli` 入口不会因为环境变量或 BSK 配置而偷偷切到 BSK；`bsk` 入口也不会
因为 OpenCLI 配置而偷偷切回 OpenCLI。缺少对应原语时直接返回 capability
错误，不做自动跨后端回退。

### 0.1 当前实现进度（2026-11-08）

Phase 0 至 Phase 5 已完成首轮实现：

- 已生成命令级能力矩阵：
  `docs/developer/bsk-site-adapter-capability-matrix.md`
- `opencli <site>` 显式固定 `OpenCliPage`，不受 `BROWSER_BACKEND=bsk` 影响。
- `bsk <site>` 已接入同一份 `clis/`，显式固定 `CutePage`。
- `bsk <site>` 已支持 `OPENCLI_BSK_TRANSPORT=local|remote`。
- 本地和云端共用 `BskSessionTransport`，分别使用 `session.*` 和
  `tool.session_*`。
- 站点名与 BSK 原生命令冲突时，使用 `bsk adapter <site> ...`。
- `CutePage` 已补齐页面层核心能力：`autoScroll`、`getFormState`、
  interceptor、`frames`、`evaluateInFrame`、`cdp`、native input、
  `insertText`、`drag`、`closeWindow`、网络捕获和标签页状态。
- Rust `bsk-protocol` 与本地 daemon 已转发 `tool.cookies`、`tool.frames`、
  `tool.cdp`。
- 当前静态矩阵：1366 条命令中 1032 条为 `pass`，10 条为
  `deferred_remote_file_transfer`，324 条为非浏览器命令；静态矩阵不等于
  真实站点验收，仍需真实 local/remote 链路回归。
- 已知语义差异：
  - `setChecked` 由扩展在同一 ref 上读取真实 checked 状态、按需点击并再次
    验证；已满足时不点击，radio 取消会明确拒绝。
  - `closeWindow` 关闭当前 BSK tab；若 Agent Window 仍有其他 tab，不会强制
    关闭整个浏览器窗口。
  - 网络捕获复用 `tool.network` 的元数据缓冲，并在扩展侧对文本响应做有界、
    脱敏的 `response_preview` 捕获；非文本响应、超限响应和浏览器已释放的正文
    仍可能没有 preview。
  - 本地 `uploadFiles` 和 `setFileInput` 已接入，路径必须位于
    `OPENCLI_BSK_FILE_ROOTS`（用系统路径分隔符分隔）内；未配置时只允许
    `process.cwd()`。
  - 本地下载使用新增的 `IPage.download(ref)` 映射 BSK `tool.download`。
    Midjourney 等需要点击下载的命令在支持该原语时走点击并捕获；旧的
    `waitForDownload` 仍只服务于 OpenCLI BrowserBridge，不在 BSK 上伪造
    浏览器全局下载事件。

Phase 6 的本地 cookies 已打通协议转发；Phase 7 的本地上传、
`setFileInput` 和点击式下载已完成；网络正文 preview 已打通 local/remote
协议转发。浏览器全局下载等待和云端文件传输继续延期。

本计划会改变 `bsk-local-ipc-transport-plan.md` 中“不恢复 `tool.cookies`、`tool.frames`、`tool.cdp`”的旧非目标；这是本计划明确要扩展的范围。

---

## 1. 背景与当前事实

### 1.1 已具备的基础

| 组件 | 当前能力 |
|---|---|
| `adapter-host/clis/` | 已存在大量站点适配器，manifest 约 1366 条命令、180 个站点目录 |
| `adapter-host/src/page/cute-page.ts` | 已实现核心 `IPage`：`goto`、`evaluate`、`click`、`fillText`、`snapshot`、`getCookies`、`tabs`、`network`、`console`、`screenshot` |
| `adapter-host/src/page/opencli-page.ts` | 已有 `OpenCliPage`，把 `IPage` 原样转发到 OpenCLI 的 `Page` |
| `adapter-host/src/page/bsk-browser-factory.ts` | 已支持远程 BSK 会话，但只接 `BskClient` WebSocket |
| `adapter-host/src/bsk-cli.ts` | 已支持 `--transport local` 和 `--transport remote` |
| `adapter-host/src/bsk/local/` | 已有 named pipe/UDS 发现、`LocalIpcClient`、`session.start/stop` |
| BrowserSkill 扩展 | 已实现 `tool.cookies`、`tool.frames`、`tool.cdp`、`tool.upload`、`tool.download` 等能力 |
| Java BSK 网关 | 已能转发未知 `tool.*` 帧，CLI 侧与扩展侧是两条独立 WS 路径 |

### 1.2 当前缺口

| 能力 | OpenCLI 默认后端 | BSK 云端 | BSK 本地 | 缺口 |
|---|---|---|---|---|
| cookies | 有 | 有 `tool.cookies`，`CutePage.getCookies` 已接 | 没有，daemon 标为 `remote_only_security` | 本地协议 + 安全策略 |
| upload/download | 有 | 没有，远程扩展明确拒绝 | daemon 支持，`CutePage` 未接线 | 本地接线；云端远程传输延期 |
| interceptor | 有，页面内 XHR/fetch patch | 没有直接方法，可用 `evaluate` 实现 | 同云端 | `CutePage` 页面层实现 |
| frames | 有 | 扩展有 `tool.frames`，`CutePage` 未接线 | daemon 标为 `daemon_protocol_gap` | 页面接线 + 本地协议 |
| cdp | 有 | 扩展有 `tool.cdp`，`CutePage` 未接线 | daemon 标为 `extension_only_method` | 页面接线 + 本地协议 |
| nativeClick/nativeType/nativeKeyPress | 有，走 CDP | 可通过 `tool.cdp` 组合 | 没有 CDP | 页面实现 + 本地 CDP 支持 |
| setFileInput/insertText | 有，走 CDP/文件输入 | 远程文件路径不可用 | upload 可替代一部分 | 文件传输 + CDP |
| autoScroll/getFormState | 有 | 可用 `evaluate` 实现 | 可用 `evaluate` 实现 | `CutePage` 页面层 |
| handleJavaScriptDialog | 有，走 CDP | 扩展有 dialog 控制 | 本地 CDP 缺失 | 页面接线 + 本地协议 |

### 1.3 关键判断

“全部兼容”不是要求为 1366 条命令各写一套逻辑，而是要求：

1. 适配器实际调用的 `IPage` 方法在对应页面实现中存在。
2. `opencli` 入口继续使用 `OpenCliPage`，不改变原有行为。
3. `bsk` 入口通过 `CutePage` 映射到 BSK 原语。
4. 两种入口的输出结构、错误码、字段命名一致。
5. 缺少能力时不能静默成功，必须返回稳定的 capability 错误。
6. 不允许出现 `CutePage` 上“方法存在但调用必抛错”，导致适配器的 `typeof` 能力检测误判。

---

## 2. 目标与非目标

### 2.1 目标

1. 同一份 `adapter-host/clis/` 同时支持 `opencli <site>` 和 `bsk <site>` 两种入口。
2. `opencli <site>` 使用 OpenCLI 原有浏览器原语；`bsk <site>` 使用 BSK 浏览器原语。
3. `bsk <site>` 下，`OPENCLI_BSK_TRANSPORT=local|remote` 选择本地或云端 BSK 传输。
4. 本地和云端都能运行站点适配器，并保持 `IPage` 语义一致。
5. 补齐 BSK 侧的 cookies、interceptor、frames、cdp、native input、文件输入和富文本输入。
6. 本地补齐 upload/download；云端 upload/download 延期，但保留兼容矩阵标记和后续设计入口。
7. 建立命令级兼容矩阵，能够判断每条命令在三种后端下的状态。
8. 所有新增能力都有单元测试、协议测试和至少一条真实链路验收。

### 2.2 非目标

- 不把 Rust CLI 全量翻译成 TypeScript。
- 不把 Java 网关逻辑搬到 `adapter-host`。
- 不改变 `opencli <site> ...` 和 `opencli browser <session> ...` 的既有行为。
- 本地 cookies 按本计划开放，但仍只允许 domain/url scoped 读取，禁止全 profile 导出。
- 本期不实现云端 upload/download 的远程文件传输。
- 不在第一阶段解决所有站点的反爬、登录和风控问题。

---

## 3. 目标架构

### 3.1 分层

```text
站点适配器层
  adapter-host/clis/**
  只依赖 IPage，不感知 OpenCLI/BSK transport

命令分发层
  opencli <site> ... -> OpenCliPage
  bsk <site> ...     -> CutePage

页面语义层
  OpenCliPage
    -> OpenCLI Page / BrowserBridge / CDPBridge
  CutePage
    -> IPage -> BSK RPC 参数和结果转换

BSK 传输层
  BskSessionTransport
  ├─ RemoteBskTransport
  │    ├─ BskClient
  │    ├─ tool.session_start / tool.session_stop
  │    └─ OPENCLI_BSK_RELAY_URL
  └─ LocalBskTransport
       ├─ discoverLocalDaemon
       ├─ LocalIpcClient
       ├─ session.start / session.stop
       └─ BSK_HOME / daemon.json

浏览器侧
  BrowserSkill extension
  Rust daemon
  Java BSK gateway
```

### 3.2 传输选择

命令入口是页面实现的第一选择依据：

```text
opencli <site> <command>  -> OpenCliPage
bsk <site> <command>      -> CutePage
```

`bsk` 入口再选择 BSK 传输：

```text
OPENCLI_BSK_TRANSPORT=remote|local
OPENCLI_BSK_RELAY_URL=ws://...     # remote
BSK_HOME=C:\Users\<user>\.bsk      # local
```

`BROWSER_BACKEND` 只保留为直接运行 `adapter-host/src/main.js` 时的兼容入口；
通过 `opencli`/`bsk` 命令面运行时，以命令入口为准，不能让环境变量把
`opencli <site>` 偷偷切到 BSK，也不能让 `bsk <site>` 偷偷切回 OpenCLI。

如果 `bsk` 入口缺少某个 BSK 原语，直接返回 capability 错误，不切换到
OpenCLI 默认后端。

本地 BSK 模式：

```text
bsk <site> <command>
  -> BskBrowserFactory
  -> LocalBskTransport
  -> LocalIpcClient
  -> Rust daemon
  -> BrowserSkill extension
```

云端 BSK 模式：

```text
bsk <site> <command>
  -> BskBrowserFactory
  -> RemoteBskTransport
  -> Java BSK gateway
  -> BrowserSkill extension
```

### 3.3 会话生命周期

| 传输 | 启动会话 | 停止会话 | 会话所有权 |
|---|---|---|---|
| remote | `tool.session_start` | `tool.session_stop` | 扩展 |
| local | `session.start` | `session.stop` | Rust daemon |

站点适配器继续使用现有命名规则：

```text
ephemeral: site:<site>:<uuid>
persistent: site:<site>
```

本地和云端各自拥有自己的会话注册表，不共享 session ID 或标签页租约。

---

## 4. 能力模型

### 4.1 能力分层

| 类别 | 方法 | 实现层 |
|---|---|---|
| 核心导航 | `goto`、`wait`、`getCurrentUrl` | `CutePage` |
| 核心交互 | `click`、`fillText`、`typeText`、`pressKey`、`hover`、`focus`、`scrollTo`、`scroll` | `CutePage` + BSK 原语 |
| 核心读取 | `snapshot`、`evaluate`、`networkRequests`、`consoleMessages`、`screenshot` | `CutePage` + BSK 原语 |
| cookies | `getCookies` | remote 已有；local 需协议/安全决策 |
| 网络拦截 | `installInterceptor`、`getInterceptedRequests`、`waitForCapture` | 页面内 JS；优先用 `evaluate` 实现 |
| 网络捕获 | `startNetworkCapture`、`readNetworkCapture` | `tool.network` + 页面层适配 |
| 跨 frame | `frames`、`evaluateInFrame` | `tool.frames` + `tool.evaluate(frame_id)` |
| CDP | `cdp` | `tool.cdp` |
| native input | `nativeClick`、`nativeType`、`nativeKeyPress` | `tool.cdp` 组合 |
| 文件输入 | `setFileInput`、`uploadFiles`、`download` | local transfer + remote transfer 设计 |
| 表单状态 | `getFormState`、`setChecked` | 页面内 JS |
| 窗口 | `closeWindow`、`getActivePage`、`setActivePage` | 会话/标签页映射 |

### 4.2 能力错误

所有未实现能力必须返回稳定错误，而不是裸 `throw`：

```text
code: bsk_capability_unavailable
data:
  method: "frames"
  transport: "local"
  reason: "daemon_protocol_gap"
```

这样可以：

- 让适配器有机会 fallback；
- 让 CLI 输出可诊断；
- 让兼容矩阵自动分类。

---

## 5. 多阶段实施计划

## Phase 0：基线、清单和验收标准

### 目标

在改代码前，先固定“当前到底有哪些命令、用了哪些能力、哪些已经失败”。

### 工作项

1. 以当前 `adapter-host/cli-manifest.json` 为基线，生成命令清单。
2. 对每条命令静态扫描适配器源码，记录使用的 `IPage` 方法。
3. 把命令分为：
   - 非浏览器命令
   - 只读公开命令
   - 只读登录命令
   - 写操作命令
   - 文件上传/下载命令
   - 破坏性/不可逆命令
4. 记录当前 `CutePage` 支持、缺失、会抛错的方法。
5. 建立三种后端的基准：
   - OpenCLI 默认后端
   - BSK remote
   - BSK local
6. 定义输出归一化规则：动态数据不比较具体值，只比较字段、类型、结构、错误码和关键不变量。
7. 建立 mock 测试基础设施：
   - 本地 named pipe mock
   - 远程 WebSocket mock
   - 扩展方法响应 fixture

### 交付物

- `docs/developer/bsk-site-adapter-capability-matrix.md`
- `adapter-host/test/fixtures/bsk/` 或现有测试目录下的 mock fixture
- 命令兼容性报告

### 验收

- 能列出每条命令依赖的 `IPage` 方法。
- 能自动标出“当前必然失败”的命令。
- 能把失败原因归类为：传输、页面层、协议、安全策略、站点登录、外部依赖。

---

## Phase 1：双入口分发与统一 BSK 传输层

### 目标

让同一份站点适配器代码同时支持：

- `opencli <site> ...` -> `OpenCliPage`
- `bsk <site> ...` -> `CutePage`

并让 `bsk` 入口同时支持 local 和 remote 传输。

### 工作项

1. 为 `executeCommand()` 增加显式页面后端参数，避免只靠全局环境变量：

```ts
type BrowserBackend = 'opencli' | 'bsk';
```

2. `opencli` 站点适配器入口固定传 `browserBackend: 'opencli'`。
3. `bsk` 站点适配器入口固定传 `browserBackend: 'bsk'`。
4. `BROWSER_BACKEND` 只作为直接运行 `main.js` 的兼容回退；显式入口优先。
5. 在 `bsk-cli.ts` 增加站点适配器分发：
   - 解析第一个非全局参数；
   - 如果它是 `cli-manifest.json` 中已注册的站点，交给站点适配器 runner；
   - 否则保持现有 BSK 原生命令（`navigate`、`click`、`session` 等）不变。
6. 处理站点名与 BSK 原生命令重名：
   - 先建立冲突表；
   - 默认原生命令优先；
   - 重名站点提供显式 `bsk adapter <site> ...` 入口，避免歧义。
7. 固化命令语法和分流规则：

```text
opencli <site> <command> [args]  # 站点适配器 + OpenCLI 原语
bsk <site> <command> [args]      # 站点适配器 + BSK 原语
bsk <native-command> [args]      # BSK 原生命令
bsk adapter <site> <command> ... # 重名站点的无歧义入口
```

   站点适配器代码不得根据入口前缀在内部复制两套逻辑；入口只负责选择
   `IPage` 实现。
8. 在 `adapter-host/src/bsk/` 增加统一传输接口：

```ts
interface BskSessionTransport {
  startSession(sessionId: string, browserId?: string): Promise<void>;
  stopSession(sessionId: string): Promise<void>;
  call<T>(method: string, params?: unknown, opts?: {
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<T>;
  close(): Promise<void>;
}
```

9. 实现 `RemoteBskTransport`：
   - 复用 `BskClient`
   - 使用 `tool.session_start` / `tool.session_stop`
   - 读取 `OPENCLI_BSK_RELAY_URL`
   - 保留 `OPENCLI_BSK_VISITOR_ID`、`OPENCLI_RELAY_BROWSER_ID`

10. 实现 `LocalBskTransport`：
   - 复用 `discoverLocalDaemon`
   - 复用 `LocalIpcClient`
   - 使用 `session.start` / `session.stop`
   - 读取 `BSK_HOME`，优先使用 `daemon.json.sock_path`
   - 明确不自动启动 daemon

11. 抽取 `bsk-cli.ts` 和 `BskBrowserFactory` 共用的 transport/session 连接逻辑，避免两套实现漂移。

12. `BskBrowserFactory` 根据 `OPENCLI_BSK_TRANSPORT` 选择 transport，默认 `remote`。

13. `CutePage` 保持只依赖 `BskSessionHandle`，不直接依赖 `BskClient` 或 `LocalIpcClient`。

### 涉及文件

- `adapter-host/src/main.ts`
- `adapter-host/src/cli.ts`
- `adapter-host/src/execution.ts`
- `adapter-host/src/runtime.ts`
- `adapter-host/src/page/bsk-browser-factory.ts`
- `adapter-host/src/page/cute-page.ts`
- `adapter-host/src/page/opencli-page.ts`
- `adapter-host/src/bsk-cli.ts`
- `adapter-host/src/bsk/local/`
- `adapter-host/src/bsk/client.ts`
- `adapter-host/src/bsk/endpoint.ts`

### 验收

同一份 `main.js` 在两种模式下执行：

```text
opencli 12306 stations
opencli bilibili hot --limit 1
bsk bilibili hot --limit 1
bsk zhihu hot --limit 1
```

验收标准：

- `opencli <site>` 仍然走 `OpenCliPage`，不读取 BSK transport 配置。
- `bsk <site>` 走 `CutePage`，不读取 OpenCLI BrowserBridge 配置。
- `bsk <site>` 的站点命令与 `bsk <native-command>` 原生命令不串台。
- 重名站点有明确分发规则。
- local 模式不读取 `OPENCLI_BSK_RELAY_URL`。
- remote 模式不读取 `daemon.json`。
- 两种模式都能正确 start/stop session。
- 连接失败时错误信息明确指出 transport。
- 没有复制 `clis/`。

---

## Phase 2：页面层核心能力补齐（已完成首轮）

### 目标

把不需要新增底层协议的 `IPage` 方法补齐，优先消除“方法存在但必抛错”的问题。

### 工作项

1. `autoScroll`
   - 复用 OpenCLI `autoScrollJs` 或等价页面内 JS。
   - 通过 `CutePage.evaluate` 执行。

2. `getFormState`
   - 用页面内 JS 收集 form、input、contenteditable 状态。
   - 返回结构对齐 OpenCLI 默认后端。

3. `waitForCapture`
   - 用 `evaluate` 轮询拦截缓存。

4. `setChecked`
   - 通过 `tool.click.desired_checked` 读取真实状态、按需点击并验证。

5. `closeWindow`
   - 明确映射到 `tool.tab_close` 或 `tool.session_stop` 中的一种。
   - 必须区分“关闭自动化标签页”和“关闭整个会话”。

6. `getActivePage` / `setActivePage`
   - 用 `CutePage.activeTabId` 和 `tool.tab_select` 对齐。
   - 返回值使用字符串形式的 BSK `tab_id`。

7. `startNetworkCapture` / `readNetworkCapture`
   - 第一版用 `tool.network` 轮询实现。
   - 明确它与 OpenCLI 真实 interceptor 的语义差异。

### 验收

- 所有生产适配器实际调用的方法，不再因为 `CutePage` 未实现而失败。
- 每个新增方法都有参数形状和错误码测试。
- 对 `typeof page.method === 'function'` 的适配器不会误判为已支持。

---

## Phase 3：Interceptor 与网络捕获对齐（已完成首轮）

### 目标

让依赖 `installInterceptor`、`getInterceptedRequests`、`waitForCapture` 的适配器在 local/remote BSK 上工作。

### 关键判断

OpenCLI 的 interceptor 本身是页面内 JS monkey patch，因此第一版优先通过
`CutePage.evaluate` 复用现有 interceptor 生成器，不立即新增扩展协议。

### 工作项

1. 复用 `adapter-host/src/browser/base-page.ts` 的 interceptor 生成逻辑。
2. 在 `CutePage` 中实现：
   - `installInterceptor(pattern)`
   - `getInterceptedRequests()`
   - `waitForCapture(timeout)`
3. 处理导航后的拦截器丢失：
   - 明确适配器是先 install 再 goto，还是先 goto 再 install；
   - 对需要跨导航保留的适配器，增加重新安装机制或测试约束。
4. 保留 `tool.network` 作为第二路径：
   - 对只需要读取已缓冲请求的适配器，优先 `tool.network`；
   - 对需要精确 XHR/fetch 响应的适配器，使用页面内 interceptor。
5. 对 `startNetworkCapture` / `readNetworkCapture` 增加兼容层，避免和 interceptor 混淆。

### 验收

- `36kr article`、`band mentions`、`xiaohongshu creator-notes` 等依赖拦截器的命令通过。
- 导航后拦截器丢失时有明确错误或自动重装。
- 拦截结果字段与 OpenCLI 默认后端一致。

### 风险

如果页面使用 CSP、fetch 代理、Service Worker 或 iframe 拦截，页面内 monkey patch 可能不稳定；届时需要扩展级网络捕获作为 Phase 3B。

---

## Phase 4：Frames 与 evaluateInFrame（已完成首轮）

### 目标

让跨 frame 读取和操作与 OpenCLI 默认后端一致。

### 当前事实

- BrowserSkill 扩展已有 `tool.frames`。
- `bsk-cli` 远程支持 `frames`，本地标记为 `daemon_protocol_gap`。
- `CutePage.frames` 和 `CutePage.evaluateInFrame` 当前未实现。
- `tool.evaluate` 支持 `frame_id`，但 `CutePage.evaluate` 尚未暴露该参数。

### 工作项

1. 在 `CutePage` 中接 `bskFrames`，把 `FramesResult` 转换为 `IPage.frames()` 结构。
2. 给 `CutePage.evaluate` 增加内部 frame 选项，或增加专用 `evaluateInFrame` 路径。
3. 在 Rust daemon 中补齐 `tool.frames` 的 Method 枚举和转发。
4. 明确 OOPIF / 跨域 frame 的行为：
   - 能列出 frame；
   - 能在支持的 frame 中 evaluate；
   - 不能操作时返回稳定错误。
5. 为 `chatgpt`、`jd item` 等依赖 frames 的适配器增加回归测试。

### 验收

- `frames()` 在 remote/local 都返回相同结构。
- `evaluateInFrame` 能读取主 frame 和可访问子 frame。
- 跨域不可访问时返回明确 capability/security 错误，不返回空数组冒充成功。

---

## Phase 5：CDP、native input、文件输入和富文本输入（CDP/native input 已完成首轮；文件输入延期）

### 目标

让依赖 CDP 和原生输入事件的适配器在 local/remote BSK 上工作。

### 当前事实

- BrowserSkill 扩展已有 `tool.cdp`，且 allowlist 包含 `Input.insertText` 等原生输入方法。
- `CutePage.cdp` 当前未实现。
- `bsk-cli` 远程支持 `cdp`，本地标记为 `extension_only_method`。
- `nativeClick`、`nativeType`、`nativeKeyPress` 当前未实现。
- `setFileInput` 和 `insertText` 当前未实现。

### 工作项

1. 在 `CutePage` 中接 `tool.cdp`：
   - `cdp(method, params)`
   - 返回结构对齐 OpenCLI 默认后端
2. 在 Rust daemon 中补齐 `tool.cdp` 的 Method 枚举和转发。
3. 实现 native input：
   - `nativeClick`：`Input.dispatchMouseEvent`
   - `nativeType`：`Input.insertText`
   - `nativeKeyPress`：`Input.dispatchKeyEvent`
4. 实现 `insertText`：
   - 优先走 CDP `Input.insertText`
   - 保留页面内 `execCommand` fallback
5. 实现 `setFileInput`：
   - local：优先 `tool.upload` 或 CDP `DOM.setFileInputFiles`
   - remote：本期延期，随远程文件传输设计一起处理；当前必须返回明确的 capability 错误
6. 维护 CDP allowlist：
   - 只允许 OpenCLI 需要的 method；
   - 禁止任意 CDP 调用；
   - 对 `Page.navigate`、`Runtime.evaluate` 等高权限方法做显式审查。
7. 为 ChatGPT、Claude、DeepSeek、Codex 等依赖 native input 的适配器增加回归测试。

### 验收

- `nativeClick`、`nativeType`、`nativeKeyPress` 在 remote 可用。
- 本地 cdp 补齐后，同样可用。
- `insertText` 对 contenteditable 生效。
- 本地 `setFileInput` 不会读取或暴露未授权路径。
- 远程 `setFileInput` 在远程文件传输实现前返回 `deferred_remote_file_transfer`。
- CDP 拒绝非 allowlist method，并返回稳定错误。

---

## Phase 6：本地 cookies 与安全策略

### 目标

让需要 cookies 的站点适配器在本地 BSK 上工作，同时保持最小权限边界。

### 当前事实

- BrowserSkill 扩展已有 `tool.cookies`，并且只按 domain/url 读取。
- 远程 BSK 已有 `CutePage.getCookies`。
- 本地 daemon 当前把 cookies 标为 `remote_only_security`。

### 已确认的决策

本地 BSK 模式允许开放 cookies。实现时必须保留以下限制：

1. 只允许明确 domain/url 的 scoped 读取。
2. 禁止无 scope 导出整个浏览器 profile。
3. 仍然只读，不允许写入、修改或删除 cookie。
4. 记录调用来源、transport 和 scope，便于排查。

### 工作项

1. 在 Rust daemon 中补齐 `tool.cookies` 的 Method 和转发。
2. 保持扩展侧的 domain/url scope 校验，禁止无 scope 导出整个 profile。
3. 本地 BSK 模式默认允许 cookies；如果无法确定 scope，直接拒绝。
4. `CutePage.getCookies` 对 local/remote 使用同一返回结构。
5. 增加安全测试：
   - 无 scope 拒绝；
   - 跨域 scope 拒绝；
   - 只读校验；
   - 本地/远程返回结构一致。

### 验收

- 本地 cookies 可用，但只返回指定 domain/url 的 cookies。
- 不允许全 profile 导出。
- 远程行为不回归。

---

## Phase 7：本地 Upload/Download；云端远程文件延期

### 目标

让文件上传、下载、`setFileInput` 和下载结果在本地 BSK 上可用；
云端远程文件传输本期只保留设计入口，不作为本阶段交付。

### 当前事实

- 本地 daemon 已支持 `tool.upload` / `tool.download`。
- 远程扩展明确拒绝 `tool.upload` / `tool.download`。
- `CutePage` 当前对 upload/download 直接 `notImplemented`。

### Phase 7A：本地文件能力（上传、文件输入与点击式下载已完成首轮）

1. `CutePage.uploadFiles` 接 `tool.upload`。已完成；仅 local transport 可用，
   路径通过 `OPENCLI_BSK_FILE_ROOTS` 白名单校验。
2. `CutePage.download` 接 `tool.download`；适配器在能力存在时直接传入点击目标。
3. `setFileInput` 优先使用 upload transfer 或 CDP file input。已完成
   `DOM.setFileInputFiles` 路径，同样受本地文件根目录限制。
4. 本地文件路径必须限制在允许目录，禁止任意路径读取。
5. 测试上传、下载、超时、取消、文件大小限制。

### Phase 7B：云端远程文件能力（本期不做）

云端 upload/download 先不实现。兼容矩阵中必须把这些命令标为：

```text
deferred_remote_file_transfer
```

这意味着：

- 本期不能宣称这些命令已经全兼容；
- 本地模式仍可以正常使用；
- 后续需要单独设计文件来源、文件目标、分块传输、大小限制、取消和清理；
- 不允许把服务器本地路径直接暴露给用户浏览器。

### 验收

- 本地 upload/download 与 OpenCLI 默认后端结构一致。
- 本地 `setFileInput` 可用，并受允许目录限制。
- 云端 upload/download 在兼容矩阵中明确标为延期，不伪装成通过。
- 远程文件传输的实现入口保留，但本期不写死传输协议。

---

## Phase 8：全命令兼容矩阵与发布

### 目标

把“能跑”变成“可证明的兼容”。

### 工作项

1. 建立三后端矩阵：

```text
command | opencli | bsk-remote | bsk-local | status | reason
```

2. 状态定义：

- `pass`：输出结构和关键字段一致
- `partial`：可用但缺少可选能力
- `unsupported`：明确不支持
- `auth_required`：需要登录态
- `external_dependency`：需要 yt-dlp 等外部工具
- `destructive`：需要人工确认
- `site_changed`：站点适配器过期
- `deferred_remote_file_transfer`：依赖云端 upload/download，本期延期

3. 分层执行：
   - Tier 1：非浏览器命令
   - Tier 2：公开只读
   - Tier 3：登录只读
   - Tier 4：写操作/文件
   - Tier 5：破坏性操作，只做手工验收

4. 把兼容矩阵接入 CI：
   - 单元测试
   - mock protocol 测试
   - 可选真实链路 smoke test

5. 增加配置文档：
   - `opencli <site> ...`：OpenCLI 原语入口
   - `bsk <site> ...`：BSK 原语入口
   - `OPENCLI_BSK_TRANSPORT=local|remote`
   - `BSK_HOME`
   - `OPENCLI_BSK_RELAY_URL`
   - `BROWSER_BACKEND` 仅用于直接运行 `main.js` 的兼容场景
   - Java Agent 按入口选择 `opencli` 或 `bsk`

6. 发布顺序：
   - 先保留 `remote` 默认；
   - local 作为 opt-in；
   - 每次发布只扩大已验证的命令集合；
   - 兼容矩阵未通过的命令不进入“全部兼容”声明。

### 验收

- 矩阵能自动生成。
- 每条命令都有明确状态和原因。
- 没有“未知状态”的命令。
- 本地和云端使用同一份 `clis/`；`opencli` 使用 `OpenCliPage`，`bsk` 使用 `CutePage`。

---

## 6. 测试策略

### 6.1 单元测试

- `opencli <site>` / `bsk <site>` 入口分发
- 站点名与 BSK 原生命令冲突时的优先级
- transport 选择：local/remote/default
- session start/stop 方法名
- `BskBrowserFactory.close()` 的 local/remote 分支
- `CutePage` 每个新增方法的参数和结果转换
- capability error 的 code、method、transport、reason
- CDP allowlist
- cookie scope 校验
- 文件路径限制

### 6.2 协议级测试

- 本地 named pipe mock：断言 `session.start`、`tool.evaluate`、`session.stop`
- 远程 WebSocket mock：断言 `tool.session_start`、`tool.navigate`、`tool.evaluate`、`tool.session_stop`
- frames/cdp/cookies/upload/download 的帧形状
- 错误帧、超时、取消、断连

### 6.3 页面层测试

- `bilibili hot`
- `zhihu hot`
- `xiaohongshu note`
- `36kr article`
- `boss search`
- `chatgpt` / `claude` 的 native input
- `xiaohongshu creator-notes` 的 interceptor
- `jd item` 的 frames

### 6.4 真实链路验收

本地：

```text
本地 Agent
  -> adapter-host
  -> LocalIpcClient
  -> Rust daemon
  -> BrowserSkill extension
```

云端：

```text
Java Agent
  -> adapter-host
  -> RemoteBskTransport
  -> Java BSK gateway
  -> BrowserSkill extension
```

必须分别验证：

- 浏览器已登录
- 扩展版本匹配
- daemon 版本匹配
- 网关路径和鉴权正确
- 会话清理后没有残留 tab/session

---

## 7. 安全与权限

### 7.1 本地 cookies

- 本地 BSK 模式允许
- 只允许 domain/url scope
- 禁止 profile 全量导出
- 只读，不写入
- 记录调用来源、transport 和 scope

### 7.2 远程文件传输

- 本期不实现
- 相关命令在矩阵中标记 `deferred_remote_file_transfer`
- 不允许直接暴露服务器本地路径
- 必须有大小上限
- 必须有超时和取消
- 必须校验文件名和路径
- 下载结果必须通过受控 transfer 返回

### 7.3 CDP

- 保持 allowlist
- 禁止任意 method
- 对 `Input`、`DOM`、`Page` 做分组审查
- 任何新增 CDP method 都要有测试和安全说明

### 7.4 会话隔离

- local 和 remote 不共享 session ID
- 不自动从 local 回退到 remote
- 不自动从 remote 回退到 local
- 连接失败必须显式报错，避免把本地数据发送到云端

---

## 8. 风险与缓解

| 风险 | 影响 | 缓解 |
|---|---|---|
| 云端 upload/download 延期 | 依赖远程文件的命令暂时无法全兼容 | 兼容矩阵标记 `deferred_remote_file_transfer`，单独安排后续阶段 |
| 本地 cookies 被滥用 | 泄露用户登录态 | 强制 domain/url scope、只读、审计 |
| interceptor 在导航后丢失 | 部分适配器失败 | 复用页面 JS + 导航后重装 + 测试约束 |
| frames 跨域语义不一致 | 部分 iframe 适配器失败 | 明确 OOPIF 支持边界，返回稳定错误 |
| CDP allowlist 与 OpenCLI 不一致 | native input 失败 | 建立 method 对照表和测试 |
| `typeof` 误判能力 | 适配器 fallback 不生效 | 增加 capability 查询或 proxy 页面对象 |
| 站点适配器本身过期 | 与 transport 无关的失败 | 兼容矩阵区分 `site_changed` |
| 扩展/daemon 版本漂移 | 本地和云端行为不同 | 启动时校验版本并输出诊断 |

---

## 9. 需要确认的开放问题

已确认：

1. OpenCLI 的全部站点命令都要兼容。
2. `opencli <site>` 走 OpenCLI 原有浏览器原语，`bsk <site>` 走 `CutePage` 映射的 BSK 原语。
3. 本地 cookies 开放。
4. 云端 upload/download 本期先不做，但必须在兼容矩阵中标记延期。

仍需后续确认：

1. 远程文件传输的后续设计，是否采用扩展分块 transfer、本地 helper 文件桥，或只支持浏览器内小文件。
2. 是否允许 `CutePage` 暴露 capability 查询，供适配器显式 fallback。

---

## 10. Definition of Done

### 本期 Definition of Done

满足以下条件，才能宣称“除云端文件传输外，站点适配器已完成 BSK 兼容”：

1. `clis/` 只有一份，local/remote 共用。
2. `opencli <site> ...` 继续使用 `OpenCliPage`，行为不回归。
3. `bsk <site> ...` 使用 `CutePage`，并与 BSK 原生命令正确分流。
4. `BskBrowserFactory` 支持 `OPENCLI_BSK_TRANSPORT=local|remote`。
5. `CutePage` 不再对生产适配器使用的方法直接抛 `notImplemented`。
6. cookies、本地 upload/download、interceptor、frames、cdp、native input、文件输入、富文本输入均有实现或明确的安全降级。
7. local 和 remote 的 `IPage` 返回结构一致。
8. 兼容矩阵覆盖全部目标命令，且每条都有状态。
9. 本地和云端各有至少一轮真实链路验收。
10. 安全策略、配置文档、错误码、回滚方案齐全。
11. 云端 upload/download 相关命令明确标记为 `deferred_remote_file_transfer`，不得虚报为通过。

### 完整“全部兼容”的额外条件

只有云端 upload/download 也完成并通过真实链路验收后，才能去掉
`deferred_remote_file_transfer`，宣称 OpenCLI 全部站点命令完整兼容。

---

## 11. 建议的提交/评审顺序

1. `docs: add BSK site-adapter full parity plan`
2. `test: add BSK transport and capability matrix harness`
3. `feat: add opencli/bsk site-adapter dispatch`
4. `feat: add shared BSK session transport`
5. `feat: implement CutePage core parity`
6. `feat: implement CutePage interceptor parity`
7. `feat: add BSK frames and evaluateInFrame parity`
8. `feat: add BSK cdp and native input parity`
9. `feat: add local cookies capability gate`
10. `feat: add local file transfer parity`
11. `test: add full adapter compatibility matrix`
12. `docs: publish local/remote BSK configuration`
13. `docs: record deferred remote file-transfer commands`

每个提交必须独立可验证，不允许把 transport、页面能力、协议扩展和站点适配器修复混在一个提交里。
