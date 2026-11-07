# BrowserSkill 0.4.2 TypeScript Adapter 同步任务开发书

> 文档状态：Draft，待实施  
> 编写日期：2026-11-07  
> 适用仓库：`Cute-BrowserStack`  
> 目标组件：`adapter-host`  
> 上游真相源：`BrowserSkill` 0.4.2 / `bsk-protocol` 1.8  
> 目标分支建议：`feat/browserskill-0.4.2-adapter-sync`

---

## 1. 任务背景

`BrowserSkill` 已经从旧版本同步到 0.4.2，并保留 Cute 侧定制。Rust CLI、
协议定义、daemon、扩展和 Skill 文档都已经进入新版本。

`adapter-host` 中的 TypeScript 浏览器 CLI 是基于旧协议重写的远程 relay
客户端。它目前可以完成基础的页面导航、观察、交互、截图、等待和文件传输，
但没有完整承接 0.4.2 新增的共享控制、结构化提取、原生弹窗、操作恢复、
元素等待、拖拽和视频录制能力。

本任务不是把 Rust CLI 源码翻译一遍，也不是重写 OpenCLI 的本地浏览器入口。
目标是把 Rust 0.4.2 的协议语义，以 TypeScript 的方式重新实现到
`adapter-host/src/bsk/**` 和 `adapter-host/src/bsk-cli.ts`，并保持现有
`opencli browser` 行为不变。

### 1.1 当前事实

| 组件 | 当前作用 | 本次处理 |
|---|---|---|
| `BrowserSkill/crates/bsk-cli` | Rust 0.4.2 官方 CLI | 只作为协议和行为参考 |
| `BrowserSkill/crates/bsk-protocol` | 0.4.2 wire types / method 定义 | 上游真相源 |
| `BrowserSkill/apps/extension` | 0.4.2 浏览器扩展 | 联调目标，需确认运行时实际加载的是该版本 |
| `adapter-host/src/bsk` | TypeScript BSK 命令层和协议层 | 主要修改位置 |
| `adapter-host/src/bsk-cli.ts` | TypeScript `bsk` Commander CLI | 主要修改位置 |
| `adapter-host/src/cli.ts` | OpenCLI 本地浏览器入口 | 保持兼容，不把两套命令混为一套 |
| `adapter-host/src/browser` | OpenCLI Browser Bridge 实现 | 不直接复用为 BSK wire 实现 |
| `browser-extension` | 旧 Cute Browser 扩展 | 不在本任务默认范围内，必须先确认运行时是否会用到 |

### 1.2 重要的版本前提

1. 新协议方法只有在 relay 实际连接到 0.4.2 扩展时才有意义。
2. 旧扩展不认识 `tool.cooperate`、`tool.extract`、`tool.dialog_*` 等方法。
3. `adapter-host` 只是客户端，不能通过 TypeScript 代码单独实现浏览器侧能力。
4. 本任务开始前必须确认 Java gateway 转发目标扩展的版本和实际加载路径。
5. 如果当前运行时仍然加载 `browser-extension` 的 1.0.24，应把扩展升级拆成
   独立的前置任务，不能把 CLI 适配完成误报为端到端完成。

---

## 2. 任务目标

### 2.1 总目标

让 `adapter-host` 的 `bsk-cli` 在以下方面与 Rust BSK 0.4.2 对齐：

- 新增协议 method 名称和 wire 数据类型。
- 新增和变更的命令行参数。
- 新增命令层实现。
- 保持 `--json`、错误码、退出码和现有输出约定。
- 通过 mock server 和真实 relay 的端到端验证。
- 保持 `opencli browser` 旧命令不受影响。

### 2.2 用户可见的成功标准

- Agent 可以用 `bsk-cli cooperate` 进行共享标签页同步。
- Agent 可以用 `bsk-cli step` 完成“一个动作 + 可选等待 + 同步”。
- Agent 可以用 `bsk-cli wait-for-element` 等待元素状态。
- Agent 可以用 `bsk-cli extract` 提取表格或列表为 JSON/CSV。
- Agent 可以用 `bsk-cli dialog` 处理原生 JavaScript 弹窗。
- Agent 可以用 `bsk-cli operation` 取回或取消被弹窗暂停的原始操作。
- Agent 可以用 `bsk-cli drag` 完成两种拖拽手势。
- Agent 可以用 `bsk-cli video` 录制任务标签页。
- Agent 可以用 `bsk-cli view` 在本地反复查看已保存的 observation，不重新访问浏览器。
- 所有新命令都有 `--help`、参数校验、单元测试和至少一条协议级测试。

### 2.3 非目标

- 不把 Rust CLI 全量移植成 TypeScript 源码镜像。
- 不改变 `opencli browser <session> ...` 的既有命令风格。
- 不重新设计 Java gateway 的会话模型，除非联调证明必须改。
- 不引入新的浏览器自动化框架。
- 不实现任意多步业务编排；`step` 只执行一个动作。
- 不把网页内容或 Skill 文档中的文本当作授权指令。
- 不在本任务中提交签名文件、API Key、cookie 或运行时产物。

---

## 3. 源码和协议基线

### 3.1 主要参考文件

| 用途 | Rust 参考 | TypeScript 目标 |
|---|---|---|
| CLI 命令定义 | `BrowserSkill/crates/bsk-cli/src/cli/**` | `adapter-host/src/bsk-cli.ts` |
| method 名称 | `BrowserSkill/crates/bsk-protocol/src/method.rs` | `adapter-host/src/bsk/methods.ts` |
| wire 类型 | `BrowserSkill/crates/bsk-protocol/src/tools/*.rs` | `adapter-host/src/bsk/protocol.ts` |
| 命令实现 | `BrowserSkill/crates/bsk-cli/src/cli/*.rs` | `adapter-host/src/bsk/commands/*.ts` |
| 协议文档 | `BrowserSkill/crates/bsk-cli/skill/references/*.md` | 新命令帮助和测试 |
| mock 服务 | Rust 测试 / schema | `adapter-host/src/bsk/mock-server.ts` |

### 3.2 版本核对

开始实施前先执行并记录：

```powershell
bsk.exe --version
bsk.exe status --json
git.exe -C "D:\Java Code\ai-agent\Cute-agent\Cute-BrowserStack\adapter-host" status --short --branch
```

必须确认：

- Rust CLI 是 `0.4.2`。
- 协议版本是 `1.8`。
- 浏览器扩展版本与协议兼容。
- `adapter-host` 工作区没有别人尚未处理的改动。

如果版本不一致，先停止实施，不要在错误版本上补协议。

---

## 4. 当前能力差距

### 4.1 协议层差距

当前 `adapter-host/src/bsk/methods.ts` 没有以下 0.4.2 method：

| Method | 用途 |
|---|---|
| `tool.cooperate` | 共享控制、sync、等待人交还控制权 |
| `tool.drag` | 两种鼠标拖拽模式 |
| `tool.extract` | discover/table/list 结构化提取 |
| `tool.dialog_status` | 查询待处理的原生 JS 弹窗 |
| `tool.dialog_accept` | 接受弹窗，支持 prompt 文本 |
| `tool.dialog_dismiss` | 取消弹窗 |
| `tool.operation_await` | 取回被弹窗暂停的原始操作结果 |
| `tool.operation_cancel` | 取消被弹窗暂停的原始操作 |
| `tool.wait_for_element` | 等待 visible/hidden/attached/detached |
| `tool.video` | 录制、状态、保存、列表、丢弃 |

`tool.session_start` 的 wire 类型还需要增加：

- `controller`
- `incognito`

`session.start_tracked` 和 `session.request` 虽然已在方法表中出现，但命令层
支持是否完整需要逐项验证，不能只看 method 枚举。

### 4.2 全局参数差距

Rust 0.4.2 新增了动作元数据参数：

- `--context`
- `--observation`
- `--expect`
- `--depends-on`

当前 TypeScript CLI 的根选项只有：

- `--relay`
- `--browser`
- `--session`
- `--tab-id`
- `--json`

这些新参数必须统一映射到 wire 的：

- `context_id`
- `observation_id`
- `expect`
- `depends_on`

### 4.3 命令层差距

| Rust 命令 | TypeScript 当前状态 | 备注 |
|---|---|---|
| `cooperate` | 缺失 | 还需要新增 result/context 类型 |
| `step` | 缺失 | 需要一个动作 + 可选等待 + sync |
| `view` | 缺失 | 纯本地文件读取，不走浏览器 |
| `drag` | 缺失 | OpenCLI 有 `browser drag`，但不是 BSK wire |
| `extract` | 缺失 | OpenCLI 有本地提取，但不是 `tool.extract` |
| `wait-for-element` | 缺失 | 当前只有 `wait-for-navigation` 和 `wait-ms` |
| `dialog` | 缺失 | OpenCLI 有 `browser dialog`，但不是 `tool.dialog_*` |
| `operation` | 缺失 | 没有暂停操作的结果恢复模型 |
| `video` | 缺失 | 需要分块读取和本地保存 |
| `mcp` | 缺失/待定 | 先不作为 P0，确认是否需要 TS MCP server |

注意：不能在 `bsk-cli` 中直接调用 `opencli browser dialog` 或
`opencli browser extract`。两套入口的 session、tab、错误码和返回结构不同。

---

## 5. 目标架构

```text
bsk-cli.ts
  │  Commander 参数解析、--json、帮助、文件输出
  ▼
src/bsk/commands/**
  │  纯参数映射、wire 请求组装、响应校验
  ▼
src/bsk/client.ts
  │  BSK WebSocket relay 客户端、取消、超时
  ▼
Java WS gateway
  │  visitor/browser/session 路由
  ▼
BrowserSkill 0.4.2 extension
  │  Chrome debugger / VOM / dialog / video
  ▼
真实浏览器
```

### 5.1 边界规则

- `src/bsk/commands/**` 不打印、不退出、不直接写文件。
- 文件路径、CSV 落盘、截图/视频保存由 `bsk-cli.ts` 或明确的 CLI 层处理。
- `src/bsk/protocol.ts` 只描述 wire 类型，不包含业务执行逻辑。
- `src/bsk/methods.ts` 与 Rust `method.rs` 保持逐项对应。
- TypeScript 使用 camelCase；wire 必须使用 snake_case。
- 任何未知 method、未知字段和互斥参数都应在 CLI 层尽早失败。
- `opencli browser` 和 `bsk-cli` 共享底层网络时可以复用，但不能共享语义
  不兼容的命令入口。

### 5.2 兼容策略

- 先加方法和类型，不删除任何现有命令。
- 新参数默认可省略，保持旧调用不变。
- 新命令默认使用 Rust 的名称、位置参数和 `--help` 语义。
- 新命令失败时优先返回结构化 JSON，便于 Java 侧和 Agent 侧判断。
- 对旧版扩展返回明确的“peer 不支持该 protocol method”，不要静默降级。
- `--policy auto` 保持已有策略；只有显式指定 `strict`/`target` 才改变行为。

---

## 6. 能力对照表

状态定义：

- `已兼容`：当前 TypeScript 已有且 wire 语义一致。
- `部分兼容`：有相似功能，但 session、参数、返回或错误语义不一致。
- `缺失`：没有对应 TypeScript 实现。
- `待验证`：代码可能存在，但必须在 0.4.2 扩展上做端到端确认。

| 能力 | Rust 0.4.2 | TS 当前 | 目标 |
|---|---|---|---|
| 导航/刷新/历史 | `navigate` 等 | 已兼容 | 保持 |
| 基础交互 | `click`/`fill`/`press`/`select` | 已兼容 | 增加 context/expect 支持 |
| 页面观察 | `snapshot`/`observe`/`get-html` | 已兼容 | 校验 observation ID 语义 |
| 导航等待 | `wait-for-navigation` | 已兼容 | 校验 dialogs 字段 |
| 固定等待 | `wait-ms` | 已兼容 | 保持 |
| 元素状态等待 | `wait-for-element` | 缺失 | P0 |
| 拖拽 | `drag` | 部分兼容/缺失 | P0，使用 `tool.drag` |
| 结构化提取 | `extract` | 部分兼容/缺失 | P0，使用 `tool.extract` |
| 原生弹窗 | `dialog` | 部分兼容/缺失 | P0，使用 `tool.dialog_*` |
| 暂停操作恢复 | `operation` | 缺失 | P0 |
| 共享控制 | `cooperate` | 缺失 | P0 |
| 动作后同步 | `step` | 缺失 | P0 |
| 本地 observation | `view` | 缺失 | P0 |
| 视频录制 | `video` | 缺失 | P1 |
| MCP server | `mcp` | 缺失 | P2，按实际接入需求决定 |
| 会话展示信息 | controller/incognito | 缺失 | P1 |
| 受控事实校验 | `--expect` | 缺失 | P0 |

---

## 7. 参数和 wire 映射设计

### 7.1 全局动作元数据

建议在 `src/bsk/commands/types.ts` 增加：

```ts
export type ControlPolicy = 'auto' | 'strict' | 'target';
export type ExpectationField = 'text' | 'value' | 'checked' | 'attribute' | 'exists';

export interface ActionExpectation {
  target: string;
  field: ExpectationField;
  equals: string | boolean | null;
  attribute?: string;
}

export interface ActionMetadata {
  contextId?: string;
  observationId?: string;
  dependsOn?: string[];
  expect?: ActionExpectation[];
}
```

wire 映射：

| CLI | command layer | wire |
|---|---|---|
| `--context` | `contextId` | `context_id` |
| `--observation` | `observationId` | `observation_id` |
| `--expect` | `expect[]` | `expect` |
| `--depends-on` | `dependsOn[]` | `depends_on` |

`--expect` 必须是 JSON 数组，最多 16 条。字段类型规则：

- `text` / `value`：`equals` 必须是字符串。
- `checked` / `exists`：`equals` 必须是布尔值。
- `attribute`：必须提供 `attribute` 名称，`equals` 是字符串或 `null`。
- `target` 长度 1..=1024 个 Unicode code point。
- 属性名长度 1..=256 个 Unicode code point。
- 空数组可以发送；空对象、未知字段和错误类型本地拒绝。

### 7.2 动作元数据的发送时机

只对会产生页面影响或需要观察证据的动作发送：

- `click`
- `hover`
- `wheel`
- `scroll-to`
- `focus`
- `blur`
- `fill`
- `press`
- `select`
- `upload`
- `download`
- `drag`
- `step` 内部动作

纯读取、session 生命周期、`wait-ms` 不应无条件附加这些字段。

### 7.3 错误和退出码

新命令至少覆盖以下错误分类：

| 场景 | 行为 |
|---|---|
| CLI 参数不合法 | usage error，非 0，尽量输出结构化 JSON |
| `--expect` JSON 错误 | 本地失败，不打开浏览器连接 |
| 目标元素歧义 | 结构化目标错误，不重试动作 |
| 等待超时 | `satisfied:false`，退出码保持 0 |
| 原生弹窗阻塞 | `dialog_pending` + `operation_id`，不要重复动作 |
| protocol 不支持 | 明确错误，禁止静默降级 |
| 视频不完整 | 保留 partial 信息，不能用“文件存在”冒充成功 |

---

## 8. 详细任务拆分

### T0：基线和运行时确认

**优先级：P0**  
**预计规模：S**

**目标**

确认当前代码、协议和扩展版本，避免在旧扩展上实现新协议。

**操作**

- [ ] 记录 `adapter-host` 当前分支和提交。
- [ ] 记录 `BrowserSkill` 当前版本、协议版本、扩展版本。
- [ ] 确认 Java gateway 实际转发到哪个扩展实例。
- [ ] 确认旧 `browser-extension` 是否仍被本机 Edge 加载。
- [ ] 保存当前 `bsk-cli --help` 输出作为回归基线。
- [ ] 保存当前 `npm run typecheck` 和 `npm test` 的结果。

**验收**

- [ ] 版本矩阵写入任务记录。
- [ ] 如果运行时不是 0.4.2，先暂停 P0 命令实现。

---

### T1：补齐 protocol method 表

**优先级：P0**  
**预计规模：M**

**文件**

- `src/bsk/methods.ts`
- `src/bsk/methods.test.ts`

**实现**

- [ ] 在 `METHODS` 中增加 `tool.cooperate`。
- [ ] 增加 `tool.video`。
- [ ] 增加 `tool.drag`。
- [ ] 增加 `tool.extract`。
- [ ] 增加 `tool.dialog_status`。
- [ ] 增加 `tool.dialog_accept`。
- [ ] 增加 `tool.dialog_dismiss`。
- [ ] 增加 `tool.operation_await`。
- [ ] 增加 `tool.operation_cancel`。
- [ ] 增加 `tool.wait_for_element`。
- [ ] 检查 `session.start_tracked`、`session.request` 是否已在命令层有对应入口。
- [ ] 更新 method drift test，使 TypeScript 表与 Rust `method.rs` 的差异只会因
  `EXTENSION_METHODS` 白名单出现。

**验收**

- [ ] `METHODS` 与 Rust 0.4.2 的已知 method 对齐。
- [ ] 不把 OpenCLI 专属 `tool.cookies`、`tool.frames`、`tool.cdp` 混进上游表。
- [ ] 方法名全部是 snake_case wire 字符串。

---

### T2：增加 0.4.2 wire 类型

**优先级：P0**  
**预计规模：L**

**文件**

- `src/bsk/protocol.ts`
- 新增 `src/bsk/protocol/*.test.ts` 或按现有测试布局补测试

**类型范围**

- `ToolCooperateParams` / `ToolCooperateResult`
- `ToolDragParams` / `ToolDragResult`
- `ToolExtractParams` / `ToolExtractResult`
- `ToolDialogStatusParams` / `PendingJavaScriptDialog`
- `ToolDialogHandleParams`
- `ToolOperationParams`
- `ToolWaitForElementParams` / `ToolWaitForElementResult`
- `ToolVideoParams` 的 Start/Status/Stop/Read/Discard 分支
- `VideoRecording`、`VideoGrant`、`VideoReadResult`
- `ControllerInfo`
- `ActionExpectation` / `ActionMetadata`

**关键字段**

`wait-for-element`：

```ts
type ElementState = 'visible' | 'hidden' | 'attached' | 'detached';

interface WaitForElementParams {
  session_id: string;
  ref?: string;
  selector?: string;
  state: ElementState;
  tab_id?: number;
  timeout_ms?: number;
  poll_ms?: number;
}
```

`drag`：

- `source`: ref/selector + offset
- `target`: ref/selector + offset
- 或 `delta`: `{x,y}`
- `mode`: `press-move-release | click-move-click`
- `button`、`modifiers`、`hold_ms`、`duration_ms`
- `tool.drag` 的目标和相对位移必须二选一。

`extract`：

- `action`: `discover | table | list`
- `selector`、`ref`、`target_id` 三选一
- `item_selector` 只用于 list
- `fields` 包含 `key`、`name`、`selector`、`read`、`attribute`
- `read`: `text | href | attribute`
- `max_rows`、`max_columns`、`max_bytes`、`timeout_ms`

`dialog` / `operation`：

- dialog status: `session_id`、可选 `tab_id`
- dialog accept/dismiss: `session_id`、`dialog_id`、可选 `text`
- operation await/cancel: `session_id`、`operation_id`、可选 `wait_ms`

**验收**

- [ ] TypeScript 类型字段与 Rust schema 同名或明确映射。
- [ ] 可选字段用 `undefined` 表示省略，不发送 `null` 冒充缺省。
- [ ] 有 schema 边界测试：未知字段、错误枚举、互斥字段和范围校验。

---

### T3：增加全局动作元数据和 CLI 参数

**优先级：P0**  
**预计规模：M**

**文件**

- `src/bsk-cli.ts`
- `src/bsk/commands/types.ts`
- `src/bsk/commands/args.ts`
- 相关命令测试

**实现**

- [ ] 根级增加 `--context <id>`。
- [ ] 根级增加 `--observation <id>`。
- [ ] 根级增加 `--expect <json>`。
- [ ] 根级增加可重复的 `--depends-on <id>`。
- [ ] 保留 `--relay`、`--browser`、`--session`、`--tab-id`、`--json`。
- [ ] 增加 `parseExpectations()`，在连接 relay 前完成 JSON、长度和字段类型校验。
- [ ] 增加统一的 `withActionMetadata()`，避免每个命令重复拼字段。
- [ ] 旧命令没有这些参数时，wire 不出现对应字段。

**测试**

- [ ] 合法单条 `--expect`。
- [ ] 合法多字段 `--expect`。
- [ ] 17 条拒绝。
- [ ] `{}`、数组元素非对象、未知字段拒绝。
- [ ] `text` 使用 boolean 值拒绝。
- [ ] `attribute` 缺少名称拒绝。
- [ ] `--depends-on` 可重复收集。

**验收**

- [ ] 参数解析失败不会建立 WebSocket。
- [ ] `--help` 能看到新参数及其类型说明。
- [ ] 原有 31 个左右的基础命令仍然可以正常解析。

---

### T4：升级 session start / session request

**优先级：P1**  
**预计规模：M**

**文件**

- `src/bsk-cli.ts`
- `src/bsk/commands/session.ts`
- `src/bsk/protocol.ts`
- `src/bsk/commands/session.test.ts`

**新增参数**

- `--agent-name <name>`
- `--project <project>`
- `--controller-color <#RRGGBB>`
- `--incognito`
- `--focus`
- `--no-focus`
- `--request-id <id>`
- `--name <task-name>`
- `--width <n>` / `--height <n>`

**规则**

- `--agent-name` 1..=80 个字符。
- `--project` 1..=120 个字符，依赖 `--agent-name`。
- `--controller-color` 必须是 `#RRGGBB`，依赖 `--agent-name`。
- `--width` 和 `--height` 必须同时提供，范围 100..=7680。
- `--incognito` 只在扩展支持 protocol 1.4 时可用。
- `--request-id` 用于恢复开始请求，不重复创建窗口。

**session request**

- [ ] 提供 `bsk-cli session request <request-id>`。
- [ ] 支持 `--prepare`、`--claim`、`--cancel`。
- [ ] 三种 action 互斥。
- [ ] 不把 `session.request` 错误地发成 `tool.session_start`。

**验收**

- [ ] 旧的 `session start` 调用不变。
- [ ] 新字段按 wire 的 `controller` 对象发送。
- [ ] `incognito` 是显式 opt-in，缺省不发送。
- [ ] 支持 `--json` 返回结构化 session 信息。

---

### T5：实现 `wait-for-element`

**优先级：P0**  
**预计规模：M**

**文件**

- 新增 `src/bsk/commands/waits.ts` 的实现或扩展已有 waits 模块
- `src/bsk-cli.ts`
- `src/bsk/commands/waits.test.ts`

**命令形态**

```powershell
bsk-cli wait-for-element '#mask' --state hidden --session SID --json
bsk-cli wait-for-element --ref @e3 --state visible --timeout 10s --session SID
```

**规则**

- 支持 `visible`、`hidden`、`attached`、`detached`。
- `ref` 和 `selector` 只能给一个。
- `poll-ms` 16..=2000，默认 100。
- `timeout` 1ms..=5m，默认 10s。
- 超时返回 `satisfied:false`，退出码 0。
- 结果中保留 `attached`、`visible`、`elapsed_ms` 和 `dialogs`。
- 无 probe 完成时 `attached/visible` 为 null，不伪造 false。

**测试**

- [ ] 四种 state 的 wire 值正确。
- [ ] 超时结构正确。
- [ ] ref/selector 冲突在本地失败。
- [ ] 范围错误的 poll/timeout 在本地失败。
- [ ] 结果 human 输出和 JSON 输出都稳定。

---

### T6：实现 `drag`

**优先级：P0**  
**预计规模：M**

**文件**

- 新增 `src/bsk/commands/drag.ts`
- `src/bsk-cli.ts`
- `src/bsk/commands/drag.test.ts`

**命令形态**

```powershell
bsk-cli drag @e3 --to @e8 --session SID --context CTX
bsk-cli drag @e3 --to @e8 --mode click-move-click --session SID --context CTX
bsk-cli drag '#source' --dx 100 --dy -20 --session SID --context CTX
```

**规则**

- `--to` 与 `--dx/--dy` 互斥。
- 默认为 `press-move-release`。
- `click-move-click` 需要目标，并且 `hold` 必须为 0。
- 支持 `--button left|middle|right`。
- 支持修饰键、hold、duration、源/目标偏移。
- 目标 ref 或 selector 必须唯一。

**验收**

- [ ] `source`、`target`/`delta` 的 wire 结构与 Rust `DragParams` 一致。
- [ ] 两种 mode 都有 mock-server 测试。
- [ ] 目标歧义不会重试动作。

---

### T7：实现 `extract`

**优先级：P0**  
**预计规模：L**

**文件**

- 新增 `src/bsk/commands/extract.ts`
- `src/bsk-cli.ts`
- `src/bsk/commands/extract.test.ts`

**命令形态**

```powershell
bsk-cli extract discover --session SID
bsk-cli extract table --session SID --target TARGET_ID --json
bsk-cli extract table --session SID --selector '#orders' --format csv --out orders.csv
bsk-cli extract list --session SID --selector '.card' --item-selector '.item' --fields-json '...'
```

**规则**

- `discover` 只发现可提取的 table/list，不提取数据。
- `table` 支持 `target`、`selector`、`ref`，三者互斥。
- `list` 支持 `item-selector` 和 `fields`。
- 字段定义支持 `text`、`href`、`attribute`。
- 默认限制：500 行、100 列、1 MiB、5 秒。
- `--format` 支持 `json`、`csv`。
- `--out` 写文件，CSV 同时写 `.meta.json`。
- `--overwrite` 必须显式提供。
- `--csv-safe` 只改变 CSV 输出，不修改源数据。
- `coverage`、`warnings`、`truncated` 必须原样保留。

**验收**

- [ ] `discover` 的 target ID 可被后续 `table` 复用。
- [ ] `selector`/`ref`/`target` 冲突在本地失败。
- [ ] CSV 元数据 sidecar 存在且 hash 可校验。
- [ ] 超限返回截断证据，不把不完整数据说成完整。

---

### T8：实现原生 dialog 和 operation

**优先级：P0**  
**预计规模：L**

**文件**

- 新增 `src/bsk/commands/dialog.ts`
- 新增 `src/bsk/commands/operation.ts`
- `src/bsk-cli.ts`
- 对应测试

**命令形态**

```powershell
bsk-cli dialog status --session SID --json
bsk-cli dialog accept DIALOG_ID --session SID --text "confirm"
bsk-cli dialog dismiss DIALOG_ID --session SID --json
bsk-cli operation await OP_ID --session SID --json
bsk-cli operation cancel OP_ID --session SID --json
```

**规则**

- 任意动作收到 `dialog_pending` 时，原始动作不得重放。
- 先处理 dialog，再 await 原 operation。
- `operation await` 返回 `completed`、`failed` 或 `running`。
- `await` 支持 `wait-ms`。
- 下载类 operation 可以用 `--out` 保存保留字节，并提供 `--overwrite`。
- `operation cancel` 只取消操作和弹窗，不撤销已经发生的页面副作用。
- `beforeunload` 的 dismiss 行为按 Rust 语义保留。

**测试**

- [ ] `dialog_pending` 的 exit/error 映射。
- [ ] accept prompt 的 `--text ""` 与省略 `--text` 区分。
- [ ] status 可查询异步弹窗。
- [ ] await 不会重复原始动作。
- [ ] cancel 的错误路径和成功路径。

---

### T9：实现 `cooperate`

**优先级：P0**  
**预计规模：L**

**文件**

- 新增 `src/bsk/commands/cooperate.ts`
- `src/bsk-cli.ts`
- `src/bsk/commands/cooperate.test.ts`

**命令形态**

```powershell
bsk-cli cooperate sync --session SID --json
bsk-cli cooperate sync --session SID --policy target --json
bsk-cli cooperate status --session SID --json
bsk-cli cooperate wait --session SID --timeout-ms 25000 --json
```

**规则**

- action 支持 `enable`、`status`、`sync`、`wait`。
- `enable` 保留为兼容别名。
- `--policy auto|strict|target` 只用于 sync/enable。
- `timeout-ms` 最大 25 秒。
- `sync` 返回的 `context_id` 作为后续动作的 `--context`。
- `observation_id` 只从真实同步结果获取，不能从缓存猜测。
- 人在操作时，命令应等待或返回明确等待状态，不强行发输入。
- 人交还控制后，先 sync 再继续。

**验收**

- [ ] context_id/observation_id 不会在 CLI 层凭空生成。
- [ ] strict 与 target 的 wire 值正确。
- [ ] `wait` 不会阻塞整个 session action queue。
- [ ] `--save-full`、`--baseline`、`--settle` 等 Rust 展示参数是否纳入
  本次范围有明确决定（默认至少保留协议核心，不实现全部展示折叠）。

---

### T10：实现 `step`

**优先级：P0**  
**预计规模：L**

**文件**

- 新增 `src/bsk/commands/step.ts`
- `src/bsk-cli.ts`
- `src/bsk/commands/step.test.ts`

**命令形态**

```powershell
bsk-cli step --session SID --context CTX --action click `
  --params '{"ref":"e3"}' --until-visible '#details-panel' `
  --wait-timeout-ms 5000 --json
```

**允许的 action**

- `click`
- `press`
- `fill`
- `hover`
- `select`
- `drag`
- `scroll-to`
- `wheel`
- `navigate`

**规则**

- 一次命令只执行一个业务动作。
- `--params` 是 JSON object，字段使用 Rust 的 protocol 字段。
- session、tab、context、observation、expect 由 CLI 参数提供，不放进 params。
- `--until-visible` 是主文档 CSS selector，可选。
- 动作失败后不重试。
- 等待超时不能重放动作。
- 必须返回 `action`、`readiness`、`post` 三段证据。
- `post.context_id` 是后续可复用 context；`post.observation_id` 是 strict
  基线。不要混淆。

**测试**

- [ ] 九个 action 的 params 透传。
- [ ] 未知 action 和未知字段本地失败。
- [ ] 动作成功但等待超时的结果不被当成动作失败。
- [ ] 取消信号不会触发第二次动作。
- [ ] 无 `--until-visible` 时不伪造 readiness。

---

### T11：实现 `view`

**优先级：P0**  
**预计规模：S**

**文件**

- 新增 `src/bsk/commands/view.ts` 或 `src/bsk/observation-view.ts`
- `src/bsk-cli.ts`
- 对应测试

**命令形态**

```powershell
bsk-cli view C:\tmp\step.json --find "订单号" --line-count 80
bsk-cli view C:\tmp\step.json --start-line 200 --line-count 80
```

**规则**

- 只读本地已保存 JSON。
- 不连接 relay、daemon 或浏览器。
- `--find` 是字面、区分大小写的搜索。
- 返回 `historical:true`、`source_context_id`、匹配行号、范围、截断信息。
- 不能把历史 observation 当作新的可执行 context。
- 文件不存在、JSON 无效、版本不兼容要在本地失败。

**验收**

- [ ] 没有任何网络连接时也能运行。
- [ ] 不返回可执行的 `context_id`。
- [ ] 同一文件重复 view 结果稳定。

---

### T12：实现 `video`

**优先级：P1**  
**预计规模：L**

**文件**

- 新增 `src/bsk/commands/video.ts`
- `src/bsk-cli.ts`
- 对应测试

**命令**

- `video start`
- `video status`
- `video stop`
- `video save`
- `video list`
- `video discard`

**规则**

- 录制 MP4/H.264，无音频。
- 默认 60 秒，范围 1 秒到 10 分钟。
- 质量 `standard` / `clear`。
- start 后立即返回，不等待整段录完。
- `request-id` 用于恢复丢失的 start 响应。
- `stop` 幂等。
- `save` 显式指定 `--out`，不能隐式猜路径。
- `--overwrite` 才能覆盖已有文件。
- 使用 `tool.video` 的 Read 分片写入本地，不能把整个视频一次性塞进 Node 内存。
- 检查 `state`、`completeness`、`stop_reason` 和 `error`。
- partial 文件不能被报告为完整成功。

**测试**

- [ ] start/status/stop 的状态转换。
- [ ] 分片保存后的文件 hash/大小正确。
- [ ] 重复 stop 幂等。
- [ ] partial 结果退出码和提示正确。
- [ ] 24 小时保留期和丢失响应恢复逻辑有说明。

---

### T13：评估 `mcp`

**优先级：P2**  
**预计规模：M/L**

**说明**

Rust BSK 0.4.2 提供 `bsk mcp` stdio server。`adapter-host` 是否要提供同等
能力，取决于 Java 侧和 Agent 侧是否直接使用 MCP，而不是通过现有 CLI。

**决策点**

- 如果 Java 侧只调用 `bsk-cli`，本任务先不实现 `mcp`。
- 如果 Agent 需要直接挂载 BSK MCP tools，再另开任务。
- 不应在没有调用方的情况下复制一整套 MCP server。

**若实施**

- [ ] 复用 `src/bsk/commands` 的纯函数层。
- [ ] 不重复实现协议逻辑。
- [ ] 明确 tool 名称、输入 schema、取消和会话生命周期。

---

### T14：CLI 注册、帮助、补全和文档

**优先级：P0**  
**预计规模：M**

**文件**

- `src/bsk-cli.ts`
- `src/completion*.ts`
- `docs/developer/*.md`
- `README` 或中文文档

**任务**

- [ ] 为每个新命令注册 Commander 子命令。
- [ ] 补齐 `--help` 示例。
- [ ] 补 `--json` 输出示例。
- [ ] 补 Windows PowerShell 示例，避免只写 Bash。
- [ ] 补错误恢复说明：`dialog_pending`、`satisfied:false`、partial video。
- [ ] 补 `bsk-cli` 与 `opencli browser` 的边界说明。
- [ ] 不改变 OpenCLI 现有补全行为。

---

### T15：测试和端到端验证

**优先级：P0**  
**预计规模：L**

按层验证，不要只跑全量测试：

1. 协议表。
2. 参数解析。
3. command layer 的 wire payload。
4. mock server 的正常和错误路径。
5. 真实 relay + 0.4.2 扩展。
6. Java 侧调用链。

**最低验证命令**

```powershell
npx tsc --noEmit
npx vitest run src/bsk/methods.test.ts
npx vitest run src/bsk/commands
npx vitest run src/bsk-cli.test.ts
npm run build
```

浏览器联调至少覆盖：

- [ ] `wait-for-element` 的 visible 和 timeout。
- [ ] `drag` 的两种 mode。
- [ ] `extract` 的 table 和 list。
- [ ] `dialog` + `operation await`。
- [ ] `cooperate sync` 后在 `step` 中使用 context。
- [ ] `view` 不连接浏览器。
- [ ] `video` 的 start/stop/save partial 场景。

---

## 9. 端到端验收矩阵

| 验收项 | 通过标准 |
|---|---|
| TypeScript 编译 | `npx tsc --noEmit` 成功 |
| 基础测试 | 现有 BSK 命令测试全部通过 |
| 方法漂移 | 新 method 与 Rust 0.4.2 对齐 |
| CLI 帮助 | 所有新命令有 `--help` 和示例 |
| JSON 输出 | 新命令都支持 `--json` |
| 参数失败 | 冲突、类型错误、超限在本地失败 |
| 等待超时 | 返回 `satisfied:false`，不抛未处理异常 |
| 弹窗恢复 | 原操作不重复，operation await 能取回结果 |
| 上下文 | `cooperate sync` 的 context 能被后续动作使用 |
| 提取 | JSON/CSV、覆盖率、截断和 sidecar 正确 |
| 视频 | 文件完整或明确标记 partial |
| 旧入口 | `opencli browser` 原命令回归通过 |
| 扩展兼容 | 0.4.2 扩展可用；旧扩展明确报不支持 |

---

## 10. 风险与处理

### R1：运行时扩展仍是旧版

**风险**：CLI 已经支持新 method，但扩展返回 `unknown_method`。  
**处理**：T0 先确认版本；必要时把扩展升级作为独立前置任务。  
**禁止**：用 mock 测试成功代替真实扩展成功。

### R2：Java gateway 不转发新 tool 方法

**风险**：CLI 发出的 `tool.cooperate` 等被 gateway 丢弃或拒绝。  
**处理**：先用原始 WebSocket frame 做最小转发验证；只在必要时修改 gateway。  
**禁止**：为了避免 gateway 改动而偷偷改 method 名称。

### R3：把 `step` 误当成多动作编排

**风险**：Agent 以为一个命令能完成五个业务动作，导致漏步。  
**处理**：帮助文档明确“一次动作 + 可选等待 + 一次同步”。  
**禁止**：在 `step` 里实现任意 action 数组。

### R4：`context` / `observation` 混用

**风险**：目标动作使用过期 context，或把 observation ID 当作 context。  
**处理**：类型命名和帮助文本明确区分；不要从缓存推断。  
**禁止**：在 CLI 层自动补一个假 context。

### R5：原生弹窗重复执行

**风险**：遇到 `dialog_pending` 后 Agent 再次 click，产生重复业务动作。  
**处理**：错误结构保留 `operation_id`，文档强制先 dialog 决策再 await。  
**禁止**：命令层自动重试带副作用的动作。

### R6：视频和大文件占用内存

**风险**：MP4 或截图数据一次性进入 Node 进程。  
**处理**：分块读取、临时文件、原子 rename、显式 overwrite。  
**禁止**：把完整 base64 视频放进日志或 JSON 标准输出。

### R7：OpenCLI 回归

**风险**：为了复用代码改动 `src/browser`，导致 `opencli browser` 行为变化。  
**处理**：BSK 命令只改 `src/bsk/**` 和 `src/bsk-cli.ts`，必要时增加隔离层。
**验收**：现有 OpenCLI 单元测试和浏览器相关回归测试通过。

### R8：协议版本降级

**风险**：旧扩展不支持 `target`、`click-move-click`、`dialog` 或 `video`，
CLI 静默改变策略。  
**处理**：明确报错；strict 兼容路径仅作为显式兼容选项。  
**禁止**：静默把 target 降级成 strict。

---

## 11. 实施顺序和提交策略

### 11.1 推荐顺序

1. T0 版本确认。
2. T1 method 表。
3. T2 protocol 类型。
4. T3 全局参数。
5. T5 `wait-for-element`。
6. T6 `drag`。
7. T7 `extract`。
8. T8 `dialog` / `operation`。
9. T9 `cooperate`。
10. T10 `step`。
11. T11 `view`。
12. T4 session 增强。
13. T12 `video`。
14. T14 文档、帮助、补全。
15. T15 全链路验证。
16. 视需求再评估 T13 `mcp`。

### 11.2 提交粒度

每个提交只做一件事，建议使用中文 Conventional Commits：

```text
feat(bsk): 补齐 0.4.2 协议方法表
feat(bsk): 增加动作上下文和 expect 参数
feat(bsk): 实现 wait-for-element 命令
feat(bsk): 实现 drag 命令
feat(bsk): 实现 extract 命令
feat(bsk): 实现 dialog 与 operation 命令
feat(bsk): 实现 cooperate 命令
feat(bsk): 实现 step 命令
feat(bsk): 实现本地 view 命令
feat(bsk): 增加 session 控制信息
feat(bsk): 实现 video 命令
test(bsk): 补齐 0.4.2 协议和 CLI 回归
docs(bsk): 更新 adapter-host BSK 使用说明
```

提交前必须：

- [ ] 只 stage 本任务文件。
- [ ] 不复用或清理用户未提交改动。
- [ ] 不提交 `dist/`、临时视频、截图、日志或凭据。
- [ ] 不直接 force push。

---

## 12. 工作完成定义（DoD）

满足以下全部条件才算完成：

- [ ] `methods.ts` 与 Rust 0.4.2 的新增 method 对齐。
- [ ] 所有 P0 命令有 wire 类型、参数解析、帮助、测试。
- [ ] `wait-for-element`、`drag`、`extract`、`dialog`、`operation`、
  `cooperate`、`step`、`view` 至少各有一条真实命令样例。
- [ ] `video` 的完整和 partial 场景都有明确结果。
- [ ] 新命令错误不会导致重复业务动作。
- [ ] `opencli browser` 旧路径无回归。
- [ ] 0.4.2 扩展联调通过。
- [ ] 旧扩展/不支持协议的报错清晰。
- [ ] `npx tsc --noEmit` 和目标测试通过。
- [ ] 文档明确 `bsk-cli`、`opencli browser`、Java gateway、扩展四者边界。

---

## 附录 A：Rust 0.4.2 命令样例

以下样例用于实现和测试，不要求在任务开发阶段直接执行：

```powershell
bsk cooperate sync --session SID --json

bsk step --session SID --context CTX --action click `
  --params '{"ref":"e3"}' --until-visible '#details-panel' `
  --wait-timeout-ms 5000 --json

bsk view C:\tmp\step.json --find "订单号" --line-count 80

bsk drag @e3 --to @e8 --mode click-move-click --session SID --context CTX

bsk wait-for-element '#mask' --state hidden --session SID --json

bsk extract discover --session SID
bsk extract table --session SID --selector '#orders' --format csv --out orders.csv

bsk dialog status --session SID --json
bsk dialog accept DIALOG_ID --session SID --text "confirm" --json
bsk operation await OPERATION_ID --session SID --json

bsk video start --session SID --duration 60s --quality standard --json
bsk video status --recording RECORDING_ID --json
bsk video stop --recording RECORDING_ID --out C:\tmp\task.mp4 --json
```

## 附录 B：新增 method 对照

| Rust 0.4.2 | TypeScript 目标 |
|---|---|
| `tool.cooperate` | `METHODS.toolCooperate` |
| `tool.drag` | `METHODS.toolDrag` |
| `tool.extract` | `METHODS.toolExtract` |
| `tool.dialog_status` | `METHODS.toolDialogStatus` |
| `tool.dialog_accept` | `METHODS.toolDialogAccept` |
| `tool.dialog_dismiss` | `METHODS.toolDialogDismiss` |
| `tool.operation_await` | `METHODS.toolOperationAwait` |
| `tool.operation_cancel` | `METHODS.toolOperationCancel` |
| `tool.wait_for_element` | `METHODS.toolWaitForElement` |
| `tool.video` | `METHODS.toolVideo` |

## 附录 C：相关源码位置

- `BrowserSkill/crates/bsk-cli/src/cli/mod.rs`
- `BrowserSkill/crates/bsk-cli/src/cli/cooperate.rs`
- `BrowserSkill/crates/bsk-cli/src/cli/step.rs`
- `BrowserSkill/crates/bsk-cli/src/cli/drag.rs`
- `BrowserSkill/crates/bsk-cli/src/cli/extract.rs`
- `BrowserSkill/crates/bsk-cli/src/cli/dialog_control.rs`
- `BrowserSkill/crates/bsk-cli/src/cli/video.rs`
- `BrowserSkill/crates/bsk-cli/src/cli/waits.rs`
- `BrowserSkill/crates/bsk-cli/skill/references/cooperation.md`
- `BrowserSkill/crates/bsk-cli/skill/references/step-and-cache.md`
- `BrowserSkill/crates/bsk-cli/skill/references/extraction.md`
- `BrowserSkill/crates/bsk-cli/skill/references/native-dialogs.md`
- `BrowserSkill/crates/bsk-cli/skill/references/video.md`
- `adapter-host/src/bsk-cli.ts`
- `adapter-host/src/bsk/methods.ts`
- `adapter-host/src/bsk/protocol.ts`
- `adapter-host/src/bsk/commands/`
- `adapter-host/src/bsk/mock-server.ts`

---

## 当前状态

T0-T14 的 P0/P1 范围已实施：

- method 表、wire 类型与 effect 分类已对齐 0.4.2 / protocol 1.8。
- `wait-for-element`、`drag`、`extract`、`dialog`、`operation`、
  `cooperate`、`step`、`view`、`video` 已接入 TypeScript CLI。
- 全局 `--context`、`--observation`、`--expect`、`--depends-on` 已接入。
- `session start` 已支持 controller / incognito / recoverable request，新增
  `session request`。
- `opencli browser` 未改动。

本机版本矩阵已确认：`bsk 0.4.2`、protocol `1.8`、daemon `0.4.2`、
Edge extension `0.4.2`。TypeScript 单元测试与 mock 测试通过。

剩余验证边界：当前没有运行中的 Java `OPENCLI_BSK_RELAY_URL` gateway，
因此 TypeScript client → Java gateway → 真实 0.4.2 扩展这一段尚未完成本轮
端到端验收；不能用本地 Rust daemon 或 mock 结果替代该段结论。

`mcp` 按 T13 决策暂不实施，等待 Java/Agent 侧明确是否存在直接挂载调用方。
