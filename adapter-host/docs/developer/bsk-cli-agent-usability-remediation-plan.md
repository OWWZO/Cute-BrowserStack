# BSK CLI Agent 可用性修复计划

> 文档状态：In Progress（WP1-WP7 代码已实现；扩展重载、最小化截图与小红书实机验收待用户操作）  
> 编写日期：2026-11-08  
> 适用仓库：`Cute-BrowserStack`  
> 目标组件：`adapter-host`、`BrowserSkill` 浏览器扩展、Codex 本地启动包装器  
> 建议分支：`feature/bsk-cli-agent-usability`  
> 协议基线：BrowserSkill 0.4.2 / protocol 1.8  
> 验证环境：Windows + PowerShell 7 + Edge + BrowserSkill 扩展 0.4.2

---

## 1. 背景

在真实小红书任务中，Codex 已经可以通过以下链路完成搜索、打开笔记、读取评论、返回和继续搜索：

```text
Codex
  -> bsk-local
  -> TypeScript bsk-cli
  -> Windows named pipe
  -> Rust daemon
  -> BrowserSkill extension
  -> Edge
```

这说明核心链路是通的，但当前 CLI 仍偏开发者调试工具，不是成熟的 Agent 接口。主要问题集中在：

- 默认输出缺少 Agent 必需的字段。
- 错误码过粗，恢复提示经常误导。
- context / observation 的恢复成本过高。
- 动态页面上的严格观察容易失效。
- 窗口最小化时截图失败。
- snapshot 包含大量页面噪声，浪费 Token。
- Windows PowerShell 参数和 daemon 生命周期还有额外摩擦。

本计划把这些修复拆成可独立实现、独立验证的工作包。

---

## 2. 目标

### 2.1 核心目标

1. Agent 不使用 `--json` 也能拿到完成下一步所需的关键信息。
2. 所有失败都返回可机器判断的 `reason`、`effect_state` 和恢复建议。
3. 只对只读或可逆动作执行安全自动恢复，绝不对写操作盲目重试。
4. 动态页面上的普通滚动、返回和截图不再频繁被整页变化误伤。
5. 最小化 Agent Window 可以直接截图，或在无法截图时返回明确可执行的错误。
6. 默认 snapshot 更适合 Agent，显著降低 Token，同时保留可用 ref。
7. Windows PowerShell、daemon 生命周期和 local/remote 能力差异可被发现，而不是靠失败试错。

### 2.2 非目标

- 不重写 Rust daemon 的 Session、IPC 或浏览器控制模型。
- 不取消 context / observation 安全校验。
- 不默认重试 `click`、`fill`、`press`、`upload` 等写操作。
- 不默认暴露 cookies、token、authorization header 等敏感数据。
- 不实现小红书、知乎等站点专用适配器。
- 不改变 Java 云端网关的现有行为。
- 不强制所有用户都使用 JSON 输出。

---

## 3. 问题清单

| ID | 优先级 | 问题 | 当前表现 | 主要影响 |
|---|---|---|---|---|
| U-01 | P0 | `snapshot` / `observe` 默认没有页面内容 | 只输出 `snapshot ok` / `observe ok` | Agent 无法继续分析页面 |
| U-02 | P0 | `cooperate sync` 默认隐藏关键 ID | 不输出 `context_id`、`observation_id` | 后续动作无法执行 |
| U-03 | P0 | JSON 错误丢失 `data` | `reason`、`phase`、`effect_state` 不可见 | 无法做精确恢复 |
| U-04 | P0 | `permission_denied` 提示过于泛化 | 所有权限错误都提示 `tab borrow` | 错误引导 Agent |
| U-05 | P0 | `navigate-back` 等动作恢复成本高 | 需要手动重新 sync 并传 context/observation | Agent 容易卡死或乱试 |
| U-06 | P1 | strict observation 容易失效 | 动态页滚动报 `observation changed` | 普通读取/滚动不稳定 |
| U-07 | P1 | 最小化窗口截图失败 | `Cannot capture ... minimized` | 后台 Session 无法截图 |
| U-08 | P1 | snapshot 噪声过大 | 页脚、备案、隐藏节点、长样式重复出现 | Token 浪费、正文定位慢 |
| U-09 | P1 | 动态列表只暴露当前视口 | 搜索结果需要手动滚动才出现 | Agent 容易误判“没有结果” |
| U-10 | P2 | PowerShell 下 `@eN` 参数易出错 | 未加引号时 target 丢失 | 命令看似随机失败 |
| U-11 | P2 | 根参数和子命令参数位置不一致 | `--focus` 放错位置报 unknown option | 初次使用成本高 |
| U-12 | P2 | daemon 空闲退出后首次命令失败 | CLI 不会自动启动 daemon | 工作流多一步排障 |
| U-13 | P2 | local/remote 能力差异不可发现 | 执行后才知道 cookies/frames/cdp 不支持 | Agent 试错成本高 |

---

## 4. 修复原则

### 4.1 输出与协议分离

命令层继续返回完整结构化结果。展示层负责选择：

- 机器可读 JSON。
- 面向人的摘要。
- 面向 Agent 的紧凑文本。

不能通过删除结果字段来实现“人类可读”。

### 4.2 错误必须可分类

不能只依赖 `permission_denied` 这类粗粒度错误码。恢复逻辑应优先读取：

- `data.reason`
- `data.phase`
- `data.effect_state`
- `data.recovery`

### 4.3 自动恢复必须受安全约束

只有同时满足以下条件才允许自动重新 sync 并重试一次：

1. 命令属于只读或可逆动作。
2. 扩展明确返回 `effect_state = none`。
3. 错误属于 context / observation 前置条件失败。
4. 当前 Session 和 tab 仍然存在。
5. 最多重试一次。

写操作永远不自动重试。

### 4.4 默认 Agent 友好，但不破坏现有调用方

- 保留 `--json`。
- 新增 `--format auto|text|json`。
- `auto` 在 stdout 非 TTY 时选择 JSON。
- 真实终端仍显示摘要。
- 所有现有 `--json` 输出保持兼容。

---

## 5. 详细设计

### 5.1 输出契约

#### 5.1.1 输出模式

新增根参数：

```text
--format auto|text|json
```

优先级：

```text
--format
  > BSK_OUTPUT_FORMAT
  > auto
```

`auto` 规则：

| stdout 状态 | 默认输出 |
|---|---|
| TTY | text |
| 非 TTY | json |

兼容规则：

- `--json` 等价于 `--format json`。
- `--format text` 与 `--json` 同时出现时报参数冲突。
- `BSK_AGENT_MODE=1` 强制 `--format json`，供 `bsk-local` 使用。

#### 5.1.2 命令专属文本渲染

不再只依赖通用 `humanLine()`。为关键命令增加专属渲染：

| 命令 | 必需输出 |
|---|---|
| `snapshot` | `tab_id`、`observation_id`、`text`、`truncated` |
| `observe` | `tab_id`、`observation_id`、`ref_count`、`text`、`truncated` |
| `cooperate sync` | `context_id`、`observation_id`、`ref_count`、`tab_id`、`text` |
| `session start` | `session_id`、`browser_instance_id`、`agent_window_id` |
| `session list` | 每个 session 一行或结构化列表 |
| `browsers` | 每个实例一行，包含版本、协议、session 数 |
| `status` | daemon、browser、session 状态分组展示 |

#### 5.1.3 JSON 成功响应

JSON 成功响应继续直接返回命令结果，不新增外层 envelope，避免破坏现有调用方。

对于 Agent 关键命令，结果必须包含：

```json
{
  "tab_id": 4,
  "observation_id": "uuid",
  "truncated": false,
  "text": "..."
}
```

#### 5.1.4 JSON 错误响应

错误响应必须保留 RPC 详情：

```json
{
  "error": {
    "code": "permission_denied",
    "message": "This action requires a valid control context from cooperate sync",
    "data": {
      "reason": "control_context_invalid",
      "phase": "precondition",
      "effect_state": "none",
      "recovery": "auto_sync"
    },
    "rpc_id": "rpc-123",
    "retry": "retry_after_fix",
    "hint": "Run cooperate sync again and retry this reversible action."
  }
}
```

实现要求：

- 复用 `BskRpcError.toJSON()`。
- `failureEnvelope()` 不再丢弃 `data` 和 `rpc_id`。
- 文本错误模式同步显示 reason，但保持现有三行结构兼容。

---

### 5.2 错误分类与恢复提示

#### 5.2.1 分类规则

`classifyFailure()` 改为读取完整错误对象，并优先匹配 `data.reason`。

| reason | retry | hint |
|---|---|---|
| `control_context_invalid` | `retry_after_fix` | 重新 `cooperate sync`，可逆动作可自动恢复 |
| `observation_required` | `retry_after_fix` | 显式传 sync 顶层 `observation_id` |
| `observation_changed` | `retry_after_fix` | 重新同步并重新观察 |
| `tab_not_borrowed` / `borrow_conflict` | `retry_after_fix` | 执行对应的 `tab borrow` |
| `element_not_visible` | `retry_after_fix` | `scroll-to` 或重新 observe |
| `window_minimized` | `retry_after_fix` | 恢复窗口或由 CLI 自动恢复 |
| `page_navigated_mid_action` | `unsafe_to_retry` | 先检查页面结果 |
| `effect_unknown` | `unsafe_to_retry` | 检查是否已提交，禁止盲目重试 |

只有缺少 `data.reason` 时，才使用当前基于 code/message 的 fallback。

#### 5.2.2 扩展错误补齐

扩展侧在所有动作前置失败中统一附加：

```ts
{
  reason,
  phase: "precondition" | "target" | "execution" | "verification",
  effect_state: "none" | "unknown" | "applied",
  recovery: "auto_sync" | "observe_again" | "borrow_tab" | "bring_to_front" | "none"
}
```

重点修改位置：

- `BrowserSkill/apps/extension/src/cooperation/controller.ts`
  - control context 失败。
  - unused strict observation 失败。
  - observation changed 失败。
- `BrowserSkill/apps/extension/src/tools/observation.ts`
  - screenshot 前置失败。
  - tab inactive、window minimized、capture fallback 失败。

---

### 5.3 安全自动恢复

#### 5.3.1 命令效果分类

| 类型 | 命令 | 自动恢复 |
|---|---|---|
| PassiveRead | `snapshot`、`observe`、`get-html`、`status`、`browsers` | 允许重新 sync 后重试 |
| Reversible | `navigate-back`、`navigate-forward`、`reload`、`wheel`、`scroll-to` | `effect_state=none` 时允许一次 |
| Write | `click`、`fill`、`press`、`select`、`drag`、`upload`、`download`、`dialog` | 禁止自动重试 |

#### 5.3.2 CLI 恢复流程

新增统一 helper：

```text
runWithContextRecovery(commandClass, handler)
```

流程：

1. 执行命令。
2. 捕获 `BskRpcError`。
3. 判断 `reason` 是否为 context / observation 前置条件失败。
4. 判断 `effect_state` 是否为 `none`。
5. 判断命令是否允许自动恢复。
6. 执行一次 `cooperate sync`。
7. 使用新的 context / observation 重试一次。
8. 第二次失败直接返回，不循环重试。

#### 5.3.3 明确禁止

- `click` 失败后不得自动重试。
- `fill` / `press` 不得自动重试。
- `effect_state=unknown` 不得自动重试。
- 自动恢复不得吞掉第一次错误；调试模式应保留恢复记录。

---

### 5.4 Observation 稳定性

#### 5.4.1 sync 等待稳定

`cooperate sync` 增加：

```text
--wait-stable-ms <n>
--max-wait-ms <n>
```

建议默认：

- `wait_stable_ms = 200`
- `max_wait_ms = 2000`

扩展在生成 observation 前等待：

- DOM mutation 暂停。
- 目标文档 revision 稳定。
- 当前页面没有 loading 状态的顶层容器变更。

超时后允许返回当前 observation，但必须带：

```json
{
  "stable": false,
  "waited_ms": 2000
}
```

#### 5.4.2 非写动作降低严格度

`wheel`、`scroll-to`、截图等动作：

- 有目标 ref/selector 时，只校验目标附近区域。
- 无目标滚动时，优先校验滚动容器。
- 只有无法确定滚动容器时，才使用整页校验。
- 支持 `--depends-on` 作为 Agent 显式声明依赖。

#### 5.4.3 observation changed 错误详情

失败时应返回：

```json
{
  "reason": "observation_changed",
  "effect_state": "none",
  "expected_revision": 71,
  "current_revision": 72,
  "changed_regions": ["main-results"],
  "recovery": "auto_sync"
}
```

有明确 `effect_state=none` 时，CLI 对可逆动作自动重新 sync 并重试一次。

---

### 5.5 截图与最小化窗口

#### 5.5.1 窗口状态恢复

新增扩展 helper：

```text
withCapturableWindow(target, options, capture)
```

流程：

1. 读取目标窗口状态。
2. 若为 minimized：
   - 记录原状态。
   - 恢复为 normal。
   - 等待窗口和 compositor ready。
3. 激活目标 tab。
4. 截图。
5. 尽力恢复之前的 active tab 和 minimized 状态。

#### 5.5.2 CLI 参数

增加：

```text
--restore-window    default: true
--no-restore-window
```

说明：

- 默认允许临时恢复窗口，截图结束后恢复原状态。
- 不希望窗口闪动时使用 `--no-restore-window`。
- `--no-restore-window` 遇到 minimized 窗口返回 `window_minimized`，不返回泛化 `cdp_failed`。

#### 5.5.3 错误原因

统一错误：

```json
{
  "code": "cdp_failed",
  "message": "Cannot capture while the Agent Window is minimized",
  "data": {
    "reason": "window_minimized",
    "effect_state": "none",
    "recovery": "bring_to_front"
  }
}
```

---

### 5.6 Snapshot / Observe Agent Profile

#### 5.6.1 新增 profile

```text
--profile agent|interactive|full
```

默认：

- `bsk-local` 的 Agent 模式使用 `agent`。
- 直接 CLI 默认保持兼容，可先使用 `full`。

#### 5.6.2 agent profile 规则

- 只保留可见节点。
- 删除 style/script 内容和超长 CSS 文本。
- 保留 `main`、dialog、form、表格、列表和交互元素。
- 页脚备案链接折叠为一行。
- 相同文本和相同目标的重复链接去重。
- 保留所有 `@eN` ref，避免 ref 失效。
- 无 ref 的装饰性 StaticText 默认过滤。
- 返回统计字段：

```json
{
  "node_count": 120,
  "tokens_saved": 3400,
  "truncated": false
}
```

#### 5.6.3 可访问性

- `full` 保留当前行为，用于排查。
- `interactive` 只保留可点击、可输入、可滚动、可选择节点。
- profile 过滤不得改变已有 ref 的编号或目标。
- 过滤结果必须可被 `view` 重新加载。

---

### 5.7 动态列表与无限滚动

#### 5.7.1 snapshot 等待

增加：

```text
--wait-stable-ms <n>
--max-wait-ms <n>
--include-offscreen
```

滚动后默认等待节点数稳定，再生成 observation。

#### 5.7.2 高层滚动命令

新增可选命令：

```powershell
bsk-local --session s1 page-scroll --until-selector ".note-card" --max-attempts 10
bsk-local --session s1 page-scroll --until-text "加载更多" --max-attempts 5
```

该命令只负责滚动和等待，不负责提取业务数据。

#### 5.7.3 明确分页信息

`snapshot` / `observe` 返回：

```json
{
  "has_more": true,
  "next_cursor": "cursor-2",
  "truncated": true
}
```

没有分页信息时，明确返回 `null`，不能省略。

---

### 5.8 Windows / PowerShell 兼容

#### 5.8.1 文档规则

Windows 示例统一使用以下两种形式之一：

```powershell
bsk-local --session s1 click e3 --context CTX
bsk-local --session s1 click "@e3" --context CTX
```

禁止在 PowerShell 示例中使用裸 `@e3`。

#### 5.8.2 包装器

`bsk-local` 增加参数预检查：

- 检测明显的 `--ref` / `--selector` 缺值。
- 错误提示直接给出 PowerShell 正确写法。
- 不尝试猜测并修复被 PowerShell 拆坏的参数。

#### 5.8.3 集成测试

新增 Windows-only 测试：

- 通过 `.cmd` 调用 `--ref "@e3"`.
- 通过 `.cmd` 调用 `--ref e3`.
- 中文 `--value` 参数。
- 带空格路径。

---

### 5.9 参数位置兼容

#### 5.9.1 `--focus`

支持以下调用：

```powershell
bsk-local --session s1 session start --focus
bsk-local --session s1 --foreground session start
```

推荐长期使用 `--foreground` 作为根级别名，避免 `focus` 子命令产生歧义。

#### 5.9.2 argv 预处理

仅对 `session start` 特殊处理：

- 根级 `--focus` 自动移动到 `session start` 后面。
- 根级 `--no-focus` 自动移动。
- `--foreground` 转换为 `--focus`。

其他命令不得改变参数顺序。

---

### 5.10 daemon 生命周期与 doctor

#### 5.10.1 新增命令

```powershell
bsk-local doctor
bsk-local ensure-daemon
bsk-local capabilities --json
```

#### 5.10.2 doctor 输出

- Node 版本。
- CLI 构建路径和是否存在。
- `BSK_HOME`。
- `daemon.json` 是否存在、是否过期。
- named pipe / UDS 是否可达。
- daemon PID、版本、uptime。
- 扩展版本、协议版本。
- 已连接浏览器数量。
- 当前 session 列表。
- local/remote 能力矩阵。

#### 5.10.3 ensure-daemon

流程：

1. 先执行 `status`。
2. 已运行则直接成功。
3. 未运行则启动 daemon。
4. 最多等待 5 秒。
5. 仍失败则返回结构化诊断。
6. 不自动重启已经在运行但繁忙的 daemon。

#### 5.10.4 `bsk-local` 自动启动

仅在以下条件启用：

```text
BSK_AUTO_START_DAEMON=1
```

默认不改变底层 `bsk-cli` 的“不启动 daemon”契约。

---

### 5.11 Capabilities

`capabilities --json` 返回：

```json
{
  "transport": "local",
  "daemon_version": "0.4.2",
  "extension_protocol": "1.8",
  "commands": {
    "snapshot": true,
    "observe": true,
    "screenshot": true,
    "upload": true,
    "download": true,
    "cookies": false,
    "frames": false,
    "cdp": false
  },
  "unsupported_reason": {
    "cookies": "remote_only_security",
    "frames": "daemon_protocol_gap",
    "cdp": "extension_only_method"
  }
}
```

Agent 应在执行能力不确定的命令前先读取该信息。

---

## 6. 工作包拆分

### WP1：输出与错误契约

优先级：P0  
组件：TypeScript CLI

文件：

- `adapter-host/src/bsk-cli.ts`
- `adapter-host/src/bsk/errors.ts`
- `adapter-host/src/bsk-cli.test.ts`
- `adapter-host/src/bsk/errors.test.ts`

任务：

- [x] 增加 `--format` 和 `BSK_OUTPUT_FORMAT`。
- [x] 非 TTY 自动 JSON。
- [x] 增加命令专属文本渲染。
- [x] JSON 错误保留 `data` 和 `rpc_id`。
- [x] `classifyFailure()` 支持 `data.reason`。

验收：

- [x] `snapshot` 无 `--json` 也返回正文。
- [x] `cooperate sync` 无 `--json` 也返回两个 ID。
- [x] JSON 错误包含结构化 `data`。
- [x] 现有 `--json` 测试全部通过。

### WP2：Context 恢复与错误提示

优先级：P0  
组件：TypeScript CLI + Extension

文件：

- `adapter-host/src/bsk-cli.ts`
- `adapter-host/src/bsk/effects.ts`
- `BrowserSkill/apps/extension/src/cooperation/controller.ts`
- 对应测试

任务：

- [x] 增加命令效果分类。
- [x] 增加 `runWithContextRecovery()`。
- [x] `navigate-back` 在前置失败时自动 sync 并重试一次。
- [x] `wheel` / `scroll-to` 在 `effect_state=none` 时自动恢复。
- [x] 修正 `permission_denied` 的 reason-specific hint。

验收：

- [x] `navigate-back` 不再要求 Agent 手工拼 context/observation。
- [x] `click` / `fill` 不自动重试。
- [x] `effect_state=unknown` 不自动重试。

### WP3：Observation 稳定性

优先级：P1  
组件：Extension + TypeScript CLI

文件：

- `BrowserSkill/apps/extension/src/cooperation/controller.ts`
- `BrowserSkill/apps/extension/src/content/cooperation-capture.ts`
- `adapter-host/src/bsk/commands/cooperate.ts`
- 对应测试

任务：

- [x] `cooperate sync` 增加稳定等待参数。
- [x] 返回 `stable`、`waited_ms`。
- [x] `observation_changed` 返回 revision 和 changed frames。
- [ ] 非写动作优先使用目标区域或滚动容器。

验收：

- [ ] 动态搜索结果滚动不再频繁被无关变化阻塞（待小红书实机复验）。
- [x] 真正依赖区域发生变化时仍会阻止动作。

### WP4：截图窗口恢复

优先级：P1  
组件：Extension

文件：

- `BrowserSkill/apps/extension/src/tools/observation.ts`
- `BrowserSkill/apps/extension/src/session-manager/*`
- 对应测试

任务：

- [x] 实现 `withCapturableWindow()`。
- [x] 最小化窗口临时恢复，截图后恢复原状态。
- [ ] tab active 状态恢复。
- [x] 返回 `window_minimized` 结构化错误。

验收：

- [ ] 最小化 Agent Window 可以直接截图（待扩展重载后实机复验）。
- [x] `--no-restore-window` 返回明确错误。
- [ ] 截图后原窗口状态恢复已由测试覆盖；active tab 恢复仍未实现。

### WP5：Agent Snapshot Profile

优先级：P1  
组件：Extension + TypeScript CLI

文件：

- `BrowserSkill/apps/extension/src/tools/observation.ts`
- `adapter-host/src/bsk/commands/observe.ts`
- `adapter-host/src/bsk-cli.ts`
- 对应测试

任务：

- [x] 增加 `--profile`。
- [x] 过滤重复文本与超长标签；隐藏节点与页脚仍依赖上游 VOM 行为。
- [x] 保持 ref 有效。
- [x] 返回 `node_count`、`tokens_saved`。
- [x] `full` profile 保持兼容。

验收：

- [ ] 同一页面 Token 明显下降（待扩展重载后用真实页面对比）。
- [x] 关键交互元素和 ref 不丢失。
- [x] `full` profile 可用于排障。

### WP6：动态列表与 PowerShell

优先级：P1/P2  
组件：TypeScript CLI + 包装器 + 文档

任务：

- [x] snapshot / observe 增加稳定等待参数。
- [ ] 可选实现 `page-scroll`。
- [x] 更新所有 PowerShell 示例。
- [ ] 增加 `.cmd` 参数集成测试。
- [x] 统一 `--focus` / `--foreground`。

验收：

- [ ] 搜索页滚动后能看到已加载结果。
- [ ] PowerShell 下 `"@e3"` 和 `e3` 都可用。
- [x] `session start --focus` 和根级 `--foreground` 都可用。

### WP7：Doctor、daemon 与 capabilities

优先级：P2  
组件：TypeScript CLI + `bsk-local` 包装器

任务：

- [x] 增加 `doctor`。
- [x] 增加 `ensure-daemon`。
- [x] 增加 `capabilities --json`。
- [x] `BSK_AUTO_START_DAEMON=1` 接入包装器。

验收：

- [ ] daemon 空闲退出后，启用自动启动的包装器可直接恢复。
- [x] Agent 能在执行前判断 local 不支持的能力。

---

## 7. 测试矩阵

### 7.1 TypeScript 单元测试

- [x] `auto` 输出在 TTY / 非 TTY 下选择正确。
- [x] `--format` / `--json` 冲突检测。
- [x] `snapshot` 专属文本渲染。
- [x] `cooperate sync` 专属文本渲染。
- [x] `failureEnvelope()` 保留 data/rpc_id。
- [x] reason-specific hint。
- [x] 命令效果分类。
- [x] 自动恢复只执行一次。

### 7.2 Extension 测试

- [x] 动态页面 sync 稳定（ MutationObserver 等待与稳定元数据）。
- [ ] `wheel` 只校验滚动容器。
- [x] `observation_changed` 携带 revisions / changed frames。
- [x] 最小化窗口截图（普通可见标签与 CDP 元素截图）。
- [ ] 截图后窗口和 tab 恢复（窗口状态已覆盖，tab 状态未实现）。
- [x] agent snapshot 过滤不破坏 ref。

### 7.3 Rust / IPC 回归

- [ ] local session start/stop 不变。
- [ ] local error data 原样转发。
- [ ] daemon discovery 行为不变。
- [ ] Java remote gateway 不受影响。

### 7.4 Windows 实机验收

- [x] `bsk-local doctor`。
- [ ] 小红书搜索“程序员接单”。
- [ ] 滚动加载更多结果。
- [ ] 打开笔记。
- [ ] 读取正文和评论。
- [x] `navigate-back` 自动恢复。
- [ ] 最小化窗口截图（Edge 解包扩展仍待重新加载）。
- [x] 不传 `--json` 的 Agent 工作流可完成。
- [x] `session stop` 无残留。

---

## 8. 兼容性与发布策略

### 8.1 兼容性

- 保留现有 `--json`。
- `--format auto` 是新增行为，不改变显式 `--json`。
- `full` snapshot profile 保留旧输出。
- 自动恢复只对可逆命令启用。
- 新增 observation 参数需要协议 capability 检查。
- 如果扩展不支持新增参数，CLI 必须降级为旧行为并给出提示。

### 8.2 分阶段发布

#### Phase 1：无协议变更

- 输出契约。
- 错误 data 透传。
- reason-specific hint。
- 自动恢复框架。
- PowerShell 文档和测试。

#### Phase 2：扩展增强

- observation 稳定等待。
- 截图窗口恢复。
- structured error reason。
- agent snapshot profile。

#### Phase 3：工作流增强

- page-scroll。
- doctor。
- ensure-daemon。
- capabilities。

---

## 9. 成功指标

| 指标 | 当前 | 目标 |
|---|---|---|
| Agent 无需 `--json` 完成搜索/阅读 | 不能 | 可以 |
| 错误提示与真实原因匹配率 | 低 | 90%+ |
| `navigate-back` 前置失败自动恢复 | 无 | 可逆动作自动恢复 |
| 最小化窗口截图成功率 | 0 | 正常成功 |
| snapshot Token 消耗 | 基线 | 降低 30% 以上 |
| 写操作误重试 | 未定义 | 0 |
| Agent 手工 sync/retry 次数 | 多 | 显著下降 |

---

## 10. 风险与缓解

| 风险 | 影响 | 缓解 |
|---|---|---|
| 自动恢复导致重复动作 | 数据重复提交 | 仅 `effect_state=none` 且非写操作 |
| 自动恢复窗口抢焦点 | 干扰用户 | 恢复后还原状态，允许 `--no-restore-window` |
| profile 过滤丢失 ref | 动作失败 | 只过滤无 ref 装饰节点，保留 ref 完整性 |
| 稳定等待增加延迟 | 命令变慢 | 默认 200ms，最多 2s |
| 默认 JSON 改变交互体验 | 人类输出变化 | `auto` 根据 TTY 判断 |
| 新参数旧扩展不支持 | 协议错误 | capability 检查并降级 |
| 错误 data 太复杂 | Agent 难消费 | 固定 reason/effect_state/recovery 三字段 |

---

## 11. 待确认决策

1. `auto` 是否只对关键命令启用，还是所有命令统一启用？
   - 建议：所有命令统一启用，保持行为一致。
2. 截图最小化恢复是否默认开启？
   - 建议：默认开启，截图完成后恢复窗口状态。
3. `--focus` 是否长期改为 `--foreground`？
   - 建议：新增 `--foreground`，保留 `--focus` 兼容。
4. `page-scroll` 是否本期实现？
   - 建议：先实现 `--wait-stable-ms` 和 `--include-offscreen`，再根据实际需要实现 `page-scroll`。
5. agent snapshot 默认是否过滤无 ref 文本？
   - 建议：过滤装饰性文本，但保留正文、表格、列表和所有交互节点。

---

## 12. 完成定义

本计划完成需要同时满足：

- [ ] Codex 不传 `--json` 也能完成一整轮浏览器任务。
- [ ] JSON 错误能给出 reason 和 effect_state。
- [x] `navigate-back` 可逆前置失败可自动恢复。
- [ ] 动态页面普通滚动不再频繁误报。
- [ ] 最小化窗口可截图。
- [ ] agent snapshot Token 显著下降且不丢关键 ref。
- [ ] PowerShell ref 参数有明确文档和测试。
- [ ] daemon 可诊断、可显式 ensure。
- [ ] remote 模式无回归。
- [ ] 所有新增行为有自动化测试和 Windows 实机验收记录。
