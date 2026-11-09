# BSK Agent Cursor 视觉层移植计划

> 状态：已实施，待浏览器视觉签收  
> 目标项目：`Cute-BrowserStack/BrowserSkill`  
> 参考项目：Vercel Agent Browser（Apache-2.0）  
> 范围：只移植视觉层，不改变真实浏览器输入

## 1. 目标

在 BSK 现有页面 overlay 中增加一个 Agent 光标，视觉上对齐 Agent Browser 的 recording cursor：

- 白色箭头
- 黑色描边
- 蓝色点击波纹
- 鼠标按下时箭头缩小
- closed Shadow DOM
- `pointer-events: none`
- 不遮挡页面点击
- 不向网站发送任何额外鼠标事件
- 不增加真实点击、悬停、填表、拖拽、滚轮的事件数量
- 不等待视觉动画完成，因此不增加工具调用耗时

这次做的是“看得见的 Agent 动作提示”，不是“真实鼠标轨迹模拟”。

## 2. 非目标

以下内容明确不做：

- 不发送额外的 `mouseMoved`
- 不发送额外的 `pointermove`
- 不发送额外的 `mousePressed` / `mouseReleased`
- 不模拟真人鼠标轨迹
- 不改变点击、悬停、填表、拖拽、滚轮的真实 CDP 参数
- 不新增公开 CLI 命令
- 不改变 Agent 的调用方式
- 不修改页面自身的 CSS cursor
- 不把视觉层当成反检测或反封禁能力

视觉动画失败时，真实工具调用仍然按原逻辑成功或失败。

## 3. 对齐 Agent Browser 的视觉规格

参考文件：

`D:\Java Code\ai-agent\agent-browser\cli\src\native\recording-cursor.js`

### 3.1 光标容器

使用一个独立的 closed Shadow DOM host：

- `position: fixed`
- `inset: 0`
- `z-index: 2147483647`
- `pointer-events: none`
- `overflow: visible`
- `contain: layout style`
- `aria-hidden="true"`
- `inert`

光标层挂在 BSK 现有 WXT overlay 内部，因此会自然继承：

- 截图隐藏
- 页面 overlay 生命周期
- session reset
- 人工接管清理

### 3.2 箭头 SVG

直接对齐 Agent Browser 的 SVG：

```html
<svg viewBox="0 0 24 24">
  <path
    d="M0 0L14 8.5L7.5 10L4 16Z"
    fill="white"
    stroke="black"
    stroke-width="1.5"
    stroke-linejoin="round"
  />
</svg>
```

样式：

- SVG 尺寸：`28px × 28px`
- `transform-origin: 0 0`
- `filter: drop-shadow(0 1px 1px #0008)`
- 箭头位置使用 `translate3d(x, y, 0)`

### 3.3 按下缩放

当视觉动作进入按下阶段：

```css
.pressed svg {
  transform: scale(0.8);
}
```

按下缩放只影响视觉 SVG，不影响真实点击。

### 3.4 蓝色波纹

对齐 Agent Browser 的波纹参数：

```css
.ripple {
  position: fixed;
  width: 64px;
  height: 64px;
  margin: -32px;
  border-radius: 50%;
  border: 2px solid #60a5fa;
  background: #60a5fa80;
  box-sizing: border-box;
  animation: ripple 0.4s linear forwards;
}

@keyframes ripple {
  from {
    transform: scale(0);
    opacity: 0.8;
  }
  to {
    transform: scale(1);
    opacity: 0;
  }
}
```

波纹只用于点击类视觉反馈，不参与页面事件。

## 4. 视觉动画策略

Agent Browser 的 recording cursor 是跟随真实 pointer 事件绘制的。  
BSK 这次不监听页面 pointer 事件，而是由工具层发送内部视觉消息。

为了看起来不生硬，视觉光标会从当前视觉位置移动到新位置：

- 默认移动时长：`160ms`
- 使用 `requestAnimationFrame`
- 只更新 `transform`
- 新动作到来时取消旧动画，从当前视觉位置继续
- 页面不可见或 `prefers-reduced-motion` 时直接落到目标位置
- 视觉动画不阻塞工具返回

点击动作的顺序：

1. 工具层先发送视觉消息
2. 视觉光标向目标点移动
3. 视觉光标到达后显示按下缩放
4. 同时播放蓝色波纹
5. 约 120ms 后恢复箭头大小

真实 CDP 点击仍然按原顺序立即执行，不等待视觉动画。

## 5. 触发矩阵

| BSK 动作 | 视觉表现 | 是否增加页面事件 |
|---|---|---|
| `click` | 移动到目标、按下缩放、蓝色波纹 | 否 |
| `hover` | 移动到目标 | 否 |
| `fill` | 移动到字段中心 | 否 |
| `drag` | 沿起点到终点显示视觉路径，按住状态 | 否 |
| `wheel` | 移动到滚轮位置 | 否 |
| `goto` / 导航 | 不显示 | 否 |
| `keyboard.*` | 不显示 | 否 |

拖拽的视觉路径只使用 BSK 已经计算出的真实起点、终点和持续时间，不额外发送鼠标事件。

## 6. 内部消息设计

新增内部消息：

```ts
type AgentCursorAction = "move" | "click" | "fill" | "drag" | "wheel";

interface AgentCursorMessage {
  type: "bsk/agent-cursor";
  sessionId: string;
  sequence: number;
  action: AgentCursorAction;
  x: number;
  y: number;
  durationMs?: number;
  path?: Array<{ x: number; y: number }>;
}
```

约束：

- `x` / `y` 必须是有限数字
- `sequence` 递增，旧消息丢弃
- `path` 最多 128 个点
- `durationMs` 限制在合理范围
- 消息不包含任意 HTML、CSS 或脚本
- content script 在存在活动 session 时校验 `sessionId`

## 7. 代码落点

### 新增

- `apps/extension/src/lib/agent-cursor-bridge.ts`
  - 消息常量
  - 消息类型
  - `isAgentCursorMessage()` 校验

- `apps/extension/src/tools/agent-cursor.ts`
  - best-effort 发送 helper
  - `chrome.tabs.sendMessage(...).catch(...)`
  - 视觉消息失败不影响工具结果

- `apps/extension/src/content/agent-cursor.ts`
  - closed Shadow DOM
  - 箭头、按下缩放、蓝色波纹
  - 视觉移动和清理

### 修改

- `apps/extension/src/entrypoints/content.ts`
  - 接收 `bsk/agent-cursor`
  - 创建/销毁 `AgentCursorController`
  - session reset、页面生命周期、overlay 重建时清理

- `apps/extension/src/tools/interaction.ts`
  - `click` 发送 `action: "click"`
  - `hover` 发送 `action: "move"`
  - `fill` 发送 `action: "fill"`

- `apps/extension/src/tools/drag.ts`
  - 发送起点、终点和拖拽持续时间

- `apps/extension/src/tools/wheel.ts`
  - 发送滚轮位置

- `apps/extension/src/tools/dispatcher.ts`
  - 注入内部视觉消息发送函数

### 不修改

- 公开 CLI 参数
- RPC schema
- 真实 CDP 输入事件顺序
- 点击遮挡检查
- 输入租约
- 页面快照和 observe 逻辑

## 8. 测试计划

### 8.1 单元测试

- `isAgentCursorMessage()` 拒绝非法 action、非有限坐标、过长 path
- 旧 sequence 被丢弃
- 新动作取消旧动画
- `click` 产生一次蓝色波纹
- `hover` / `fill` / `wheel` 不产生波纹
- `prefers-reduced-motion` 下直接落位
- host 为 `pointer-events: none`
- host 使用 closed Shadow DOM
- session 结束和 overlay 重建后清理光标

### 8.2 工具回归测试

- `click` 的 CDP 事件数量和顺序不变
- `hover` 仍只有原有的一次 `mouseMoved`
- `fill` 仍不新增鼠标事件
- `drag` 的 `mouseMoved` 数量和参数不变
- `wheel` 的 `mouseWheel` 数量和参数不变
- `chrome.tabs.sendMessage` 失败时工具结果不变

### 8.3 浏览器 smoke

- 普通页面点击按钮
- hover 菜单
- fill 输入框
- drag 滑块
- wheel 滚动
- iframe 内元素
- Shadow DOM 内元素
- 视口外元素
- 截图时 overlay 和光标都隐藏
- 快速连续动作不会让光标回跳

## 9. 验收标准

1. 白色箭头、黑色描边、蓝色波纹与 Agent Browser 参考实现一致。
2. 点击时能看到按下缩放和波纹。
3. 视觉层不增加任何页面鼠标事件。
4. 工具调用耗时与改动前一致，不等待视觉动画。
5. 光标不遮挡页面点击，页面 hit-test 不变。
6. 截图不包含 BSK overlay 或 Agent 光标。
7. session 结束、取消、导航、人工接管后无残留光标。
8. 现有扩展测试、工具回归测试和浏览器 smoke 通过。

## 10. 许可证与归属

视觉样式和 SVG 参考 Vercel Agent Browser 的 Apache-2.0 开源实现。

实施时保留来源说明，例如：

```text
Adapted from vercel-labs/agent-browser
cli/src/native/recording-cursor.js
Licensed under the Apache License, Version 2.0.
```

如果复制了较完整的实现，再补一份第三方 notice。

## 11. 实施顺序

1. 新增消息类型和校验
2. 新增 content 侧光标 controller
3. 在 `content.ts` 接收消息并接入生命周期
4. 接入 `click`
5. 接入 `hover`、`fill`
6. 接入 `drag`、`wheel`
7. 补单元测试和工具回归测试
8. 浏览器 smoke
9. 录一段点击、hover、fill、drag、wheel 的预览

## 12. 风险与回滚

风险：

- 某些页面使用极高 z-index 或 top-layer 元素遮住光标
- iframe 坐标投影错误会导致光标偏移
- overlay 重建时可能出现残留 host
- 高频动作可能导致动画堆积

回滚：

- 视觉层只新增内部消息和 overlay DOM
- 移除工具层的发送调用即可关闭视觉功能
- 真实输入路径不受影响

## 13. 实施结果

- 已新增内部视觉消息、content 侧光标控制器和工具层 best-effort 发送器。
- 已接入 `click`、`hover`、`fill`、`drag`、`wheel`。
- `fill` 的视觉坐标读取在后台执行，不进入工具主等待链。
- 全量测试：`204` 个测试文件通过，`3794` 条测试通过，`425` 条按原配置跳过。
- 类型检查与 WXT 生产构建通过。

