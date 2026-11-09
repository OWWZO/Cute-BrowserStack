# BSK Agent Cursor Visual Port Plan

> 状态：计划稿，等待确认后再实施  
> 目标项目：`Cute-BrowserStack/BrowserSkill`  
> 本文只讨论 Ego 的“用户可见鼠标光标/滑动特效”移植，不改变 BSK 的真实浏览器输入。

## 1. 结论先行

1. 这次做的是 **视觉层移植**：在页面最上层显示一个 Agent 光标，并让它的移动、点击、拖拽和滚轮反馈看起来接近 Ego。
2. Ego 的原生鼠标动画实现不在公开仓库里。公开源码只暴露 `animationHighlightMouseToPosition(x, y)` 这个调用入口，实际光标由 Ego 浏览器壳/native 层绘制。因此无法做“逐行复制源码”的严格 1:1。
3. 本计划把“1:1”定义为：**视觉行为、触发时机和动画观感等效**。如果要做像素级对齐，需要以 Ego 实机录屏或截图作为最终校准基准。
4. 视觉光标不会向网站发送额外的鼠标事件，不会伪造鼠标轨迹，也不会改变反自动化检测结果。它只是给用户看的提示层。
5. 真实点击、悬停、输入、拖拽和滚轮仍然走 BSK 现有的 CDP 输入路径；视觉动画不能阻塞、重试或改变这些输入。

## 2. 目标与非目标

### 2.1 目标

- 在 BSK 的页面 overlay 中增加一个可见的 Agent 光标。
- 支持平滑移动到目标点，而不是每次瞬移。
- 为点击增加按下/松开反馈和点击波纹。
- 为拖拽显示连续路径移动。
- 为滚轮显示轻微的方向提示。
- 覆盖 `click`、`hover`、`fill`、`drag`、`wheel` 五类 Agent 动作。
- 在 iframe、Shadow DOM、滚动后目标、后台标签页等情况下不产生错误或遮挡。
- 保持现有真实输入事件序列不变。
- 尊重 `prefers-reduced-motion`，并复用现有截图抑制和人工接管逻辑。

### 2.2 非目标

- 不增加公开的 `bsk mouse move/click` CLI 原语。
- 不修改 Agent 的调用方式、RPC schema 或 CLI 参数。
- 不向网站补发 `mousemove` 轨迹来“模拟真人”。
- 不把视觉特效当成反检测、反 CAPTCHA 或反封禁能力。
- 不移植 Ego 的 TaskSpace、脚本执行模型或页面 Snapshot 体系。
- 不改变 BSK 现有点击前的遮挡检查、输入租约和错误分类。

## 3. 为什么不能做“源码逐行 1:1”

### 3.1 Ego 公开源码能证明什么

- Ego 的文档把光标接口描述为“显示动画高亮”，见  
  `D:\ego-lite\docs\native-bindings-api.md:666-684`。
- Ego 在页面动作层调用 `services.showAgentMousePosition(x, y)`，并明确把它当作 display-only hint：渲染失败不能影响网页动作，见  
  `D:\ego-lite\package\ego-browser\src\driver\page-actions.ts:1934-1973`。
- Ego 的普通点击实际发送的事件是 `mouseMoved`、`mousePressed`、`mouseReleased`，见  
  `D:\ego-lite\package\ego-browser\src\driver\pointer.ts:96-114`。
- Ego 的拖拽会在多个点之间发送真实的 `mouseMoved`，见  
  `D:\ego-lite\package\ego-browser\src\driver\pointer.ts:175-215`。
- Ego 的滚轮会把一次逻辑滚动拆成多个 `mouseWheel` 并做缓动，见  
  `D:\ego-lite\package\ego-browser\src\driver\scroll-motion.ts:16-24`。

这些代码能说明“什么时候显示光标”和“真实输入是什么”，但不能提供 native 光标的 SVG、阴影、动画曲线和精确时长。

### 3.2 因此本计划的“1:1”标准

- 视觉结构尽量接近：箭头形状、描边、阴影、点击波纹、移动曲线。
- 动画触发点与 Ego 一致：真实输入发生时显示，而不是等工具返回后才补动画。
- 输入行为严格保持 BSK 原样：视觉层不参与点击是否成功。
- 最终以 Ego 实机录屏/截图做人工视觉验收；没有参考素材时，先按本文默认值实现，再校准。

## 4. BSK 当前基线

### 4.1 Overlay 基础

- content script 只挂在顶层页面，使用 WXT 的 Shadow DOM overlay，见  
  `Cute-BrowserStack/BrowserSkill/apps/extension/src/entrypoints/content.ts:114-130`。
- overlay host 默认 `pointer-events: none`，见  
  `Cute-BrowserStack/BrowserSkill/apps/extension/src/content/overlay.css:1-13`。
- 现有 overlay 已经包含控制卡片、橙色光晕、人工接管和截图隐藏逻辑。
- 截图抑制会隐藏整个 overlay host，见  
  `Cute-BrowserStack/BrowserSkill/apps/extension/src/content/capture-suppress.ts:1-30`。新增光标放在同一个 host 内即可自动继承该行为。

### 4.2 BSK 的真实输入入口

- 点击：`interaction.ts:548` 的 `dispatchClickAtPoint()`，发送 `mouseMoved`、`mousePressed`、`mouseReleased`。
- 悬停：`interaction.ts:719` 的 `handleHover()`，发送 `mouseMoved`。
- 填表：`interaction.ts:1086` 的 `handleFill()`，使用 `DOM.focus` 和键盘输入，不发送鼠标点击。
- 拖拽：`drag.ts:74` 的 `handleDrag()`，按步骤发送 `mouseMoved`。
- 滚轮：`wheel.ts:44` 的 `handleWheel()`，发送 `mouseMoved` 和 `mouseWheel`。

BSK 目前没有公开的任意坐标 `mouse.move()`/`mouse.click()` CLI，但这不影响本次视觉移植：视觉提示可以挂在上面的高层动作上，不需要新增 CLI。

## 5. 视觉规格

以下数值是首版默认值，最终以 Ego 实机素材校准。所有坐标使用顶层 viewport 的 CSS 像素。

### 5.1 光标

- 尺寸：初版按 24 × 30 CSS px 制作，热点位于箭头尖端。
- 外观：白色箭头、深色细描边、轻量投影，确保浅色和深色页面都可见。
- 不使用页面字体，不依赖外部图片；使用内联 SVG，避免资源加载和 CSP 问题。
- 光标层固定在视口内，使用 `transform: translate3d(x, y, 0)` 移动，避免触发布局。
- `pointer-events: none`，不能挡住页面元素，也不能参与 hit-test。

### 5.2 移动

- 默认时长：180-240 ms。
- 默认曲线：`cubic-bezier(0.22, 1, 0.36, 1)`，快速启动、柔和收尾。
- 新动作到来时，从当前视觉位置继续移动到新目标，不跳回上一次的逻辑坐标。
- 只动画 `transform` 和 `opacity`，不逐帧修改 `left/top`。
- 页面不可见或处于后台标签页时，不做逐帧动画，直接显示最终位置。

### 5.3 点击反馈

- 光标按下时缩小到约 `0.88`，松开后恢复。
- 在目标点播放一圈扩散波纹：约 260 ms，`scale(0.4) -> scale(1.8)`，透明度逐渐降为 0。
- 可选第二圈更淡的波纹，但不能遮挡页面内容。
- 波纹在视觉上跟随光标到达目标后播放；真实点击不等待波纹。

### 5.4 拖拽反馈

- 视觉光标沿拖拽路径移动，路径来自 `drag.ts` 的实际起点、中间点和终点。
- 首版发送一条包含路径和 `durationMs` 的消息，由 content script 用动画插值；不要求每个 CDP step 都单独发一条 UI 消息。
- 如果实际拖拽过程中目标改变或工具取消，立即停止视觉路径并清理光标状态。
- 默认不画拖拽尾迹；只有在 Ego 参考素材确认有尾迹时才增加。

### 5.5 滚轮反馈

- 光标停在滚轮动作的 viewport 坐标。
- 显示一次短促的向上/向下提示：两个小箭头或一圈淡色脉冲，约 320 ms。
- 只做视觉提示，不额外发送任何 `mouseWheel` 事件。

### 5.6 动作标签

- 可选显示一个靠近光标的短标签，例如“点击”“输入”“拖拽”“滚动”。
- 标签最多显示 3-6 个词，超出截断，约 1 秒后淡出。
- 首版可以先只实现光标和点击波纹，标签作为第二阶段；如果 Ego 参考中有明显标签，再一起做。

### 5.7 动效降级

- `prefers-reduced-motion: reduce` 时：
  - 不做跨点滑动；
  - 不做扩散波纹；
  - 光标直接出现在目标点，只用很短的透明度变化提示动作。
- 动画层不能捕获焦点，也不能改变页面当前 focus。
- 不使用 `requestAnimationFrame` 做无限循环；动画结束后停止。

## 6. 架构方案

### 6.1 数据流

```text
click / hover / fill / drag / wheel
        |
        v
tools/agent-cursor.ts  (best-effort emitter)
        |
        v
chrome.tabs.sendMessage(tabId, agentCursorMessage)
        |
        v
content.ts  (message validation + session filtering)
        |
        v
AgentCursorController  (imperative DOM animation)
        |
        v
Shadow DOM cursor layer
```

### 6.2 新增内部消息

建议新增一个内部 bridge，不放进公开 CLI 协议：

```ts
type AgentCursorAction = "move" | "click" | "fill" | "drag" | "wheel";

interface AgentCursorMessage {
  type: "bsk/agent-cursor";
  sessionId: string;
  sequence: number;
  action: AgentCursorAction;
  x: number;
  y: number;
  label?: string;
  path?: Array<{ x: number; y: number }>;
  durationMs?: number;
  direction?: "up" | "down" | "left" | "right";
}
```

约束：

- `x/y` 必须是有限数字，坐标范围限制在 viewport 内。
- `sequence` 由发送端递增，content script 丢弃旧序号，避免异步消息把光标拉回旧位置。
- `sessionId` 必须匹配当前 Agent session；没有活动 Agent session 时不显示。
- 消息只允许视觉字段，不接受任意 CSS、HTML 或脚本。
- 消息校验放在 bridge 的 `isAgentCursorMessage()` 中，单测覆盖非法输入。

### 6.3 发送端

新增 `tools/agent-cursor.ts`，提供类似下面的 best-effort helper：

```ts
function emitAgentCursor(tabId: number, message: AgentCursorMessage): void {
  void chrome.tabs.sendMessage(tabId, message).catch(() => {
    // Restricted pages and tabs without the content script simply have no overlay.
  });
}
```

关键点：

- 不 `await` 视觉消息，不把 `chrome.tabs.sendMessage` 的错误变成工具错误。
- 在真实 CDP 输入之前发出，让动画和输入尽可能同时开始。
- 点击、悬停、填表使用动作点；拖拽使用起点/路径；滚轮使用滚轮坐标。
- 不把 `onInputSent` 当作光标通道。它现有语义是“短弹窗观察”，混用会让视觉逻辑和输入逻辑耦合。

### 6.4 接收端

在 `content.ts` 的 Shadow DOM 中增加一个固定的光标层：

- 使用 `AgentCursorController` 持有光标、波纹和标签 DOM。
- 由 controller 直接操作 `style.transform`/`opacity`，不要让每次 `mousemove` 都触发整个 React overlay 重渲染。
- 控制器在 overlay host 重建时重新挂载。
- session reset、页面导航、`pageshow` 恢复、人工接管时清空光标。
- 截图抑制期间 host 被 `display: none`，光标自动隐藏，无需额外逻辑。

### 6.5 生命周期

- Agent session 开始：允许接收光标消息。
- Agent session 结束/中断：立即清除光标和未完成动画。
- 页面导航：旧 document 的 overlay 消失；新 document 从空白状态开始。
- 标签页隐藏：停止动画，保留最后位置或直接清除，避免后台任务堆积。
- 内容脚本不可用：静默降级，不影响真实工具调用。

## 7. 触发矩阵

| 动作 | 真实输入 | 视觉触发 | 备注 |
|---|---|---|---|
| `click` | `mouseMoved` → `mousePressed` → `mouseReleased` | `action: "click"`，目标点 | 先发视觉消息，再发 CDP 输入；不等待动画 |
| `hover` | `mouseMoved` | `action: "move"`，目标点 | 不显示点击波纹 |
| `fill` | `DOM.focus` + 键盘输入 | `action: "fill"`，字段中心 | 只移动视觉光标，不合成鼠标事件；与 Ego 的 fill 行为一致 |
| `drag` | 按住后多次 `mouseMoved`，最后松开 | `action: "drag"`，起点+路径+时长 | 视觉路径跟随实际拖拽时长；取消时停止 |
| `wheel` | `mouseMoved` + `mouseWheel` | `action: "wheel"`，滚轮点+方向 | 只显示方向提示，不额外发 wheel 事件 |
| `goto` / 导航 | 页面导航 | 不触发光标 | 旧页面 overlay 随导航销毁 |
| `keyboard.*` | 键盘输入 | 不触发光标 | 不伪造鼠标动作 |
| 截图 | 截图 API | 整个 overlay 隐藏 | 复用现有 capture suppress |

## 8. 坐标、iframe 与 Shadow DOM

- 视觉层只存在于顶层 frame；content script 当前 `allFrames: false`，不要给每个 iframe 再挂一个 overlay。
- 所有发往 content script 的坐标必须是顶层 viewport CSS 像素。
- BSK 现有的 `resolveNodeGeometry()`/`resolveActionTarget()` 已经把 iframe 内元素投影到顶层 viewport；实现时要在每个动作点确认这一点，不能直接把 iframe 内的 local point 发给 overlay。
- 跨进程 iframe 仍然使用顶层投影坐标，不在 iframe 内单独绘制光标。
- 页面元素在 Shadow DOM 内时，元素定位仍由 BSK 的 ref/geometry 路径处理；视觉层与页面 Shadow DOM 分离。
- 目标在视口外时，先完成 BSK 的 scroll-into-view，再用最终 `actionPoint` 显示光标。
- 坐标按 CSS 像素发送，不手动乘 `devicePixelRatio`；浏览器缩放和 Retina 由 CSS transform 自动处理。

## 9. 与现有 BSK 机制的关系

### 9.1 点击遮挡检查

- 视觉光标不能参与 `withClickOverlay()` 的 hit-test。
- 光标层必须 `pointer-events: none`，且位于页面 overlay 中，不改变 `document.elementFromPoint()` 对页面元素的判断。
- 现有 overlay 的 bypass/input-passthrough 逻辑保持不变。

### 9.2 人工接管和暂停

- 用户接管、Agent 暂停或 session 结束时清除光标。
- 用户看到的光标只代表 Agent 最近一次真实输入，不代表网页真实鼠标位置。
- 不把 BSK 光标和用户系统鼠标混淆；页面自身的 CSS cursor 不修改。

### 9.3 截图和录屏

- 短截图、长截图、录屏都复用现有 overlay 隐藏机制。
- 如果录屏希望保留光标，后续再单独讨论“录屏可见、截图隐藏”的策略；本次不做额外分支。

### 9.4 可访问性

- 光标层设置 `aria-hidden="true"`，不进入可访问性树。
- 不抢 focus，不响应键盘，不拦截 pointer 事件。
- 动效遵循 `prefers-reduced-motion`。

## 10. 文件级改动清单

### 新增

- `apps/extension/src/lib/agent-cursor-bridge.ts`
  - 消息类型、常量、校验函数。
- `apps/extension/src/tools/agent-cursor.ts`
  - best-effort 发送 helper。
- `apps/extension/src/content/agent-cursor.ts`
  - 光标 DOM、移动、点击波纹、拖拽路径、滚轮提示、清理逻辑。
- `apps/extension/src/content/__tests__/agent-cursor.test.ts`
  - 消息校验、动画状态、清理和 reduced-motion 测试。

### 修改

- `apps/extension/src/entrypoints/content.ts`
  - 接收 `bsk/agent-cursor` 消息。
  - 创建/销毁 `AgentCursorController`。
  - 在 session reset 和页面生命周期事件中清理。
- `apps/extension/src/content/overlay.css`
  - 光标层、箭头、波纹、标签、reduced-motion 样式。
- `apps/extension/src/tools/interaction.ts`
  - `click`、`hover`、`fill` 发送视觉消息。
- `apps/extension/src/tools/drag.ts`
  - 发送起点、路径和时长。
- `apps/extension/src/tools/wheel.ts`
  - 发送滚轮点和方向。
- 对应 `__tests__` 文件
  - 断言视觉消息、坐标、失败降级和输入顺序。

### 不修改

- `bsk` CLI 参数和公开 RPC schema。
- Agent 的 JavaScript 调用方式。
- 真实 CDP 输入事件的顺序和参数。
- 现有 overlay 控制卡片、帮助请求、录屏和人工接管协议。

## 11. 实施阶段

### Phase 1：静态光标和点击

- 增加 bridge、controller、overlay 样式。
- 只接入 `click`。
- 验证光标可见、不挡点击、session 结束后清理。
- 验收：点击按钮时能看到移动和波纹，真实点击事件序列不变。

### Phase 2：悬停、填表、滚轮

- 接入 `hover`、`fill`、`wheel`。
- `fill` 只移动光标，不合成鼠标事件。
- `wheel` 增加方向提示。
- 验收：五类动作中除拖拽外都有正确的视觉反馈。

### Phase 3：拖拽路径和动效校准

- 接入 `drag` 的路径和时长。
- 对照 Ego 实机录屏校准箭头尺寸、阴影、移动曲线、波纹时长。
- 验收：拖拽视觉路径和真实拖拽过程同步，取消时能停止。

### Phase 4：回归和视觉验收

- 跑单元测试、扩展测试和浏览器 smoke。
- 录 5 段短视频：click、hover、fill、drag、wheel。
- 由用户做最终视觉签收；签收前不宣称“1:1 完成”。

## 12. 测试计划

### 12.1 单元测试

- `isAgentCursorMessage()` 拒绝非对象、未知 action、非有限坐标和超长 label。
- 序号递增时接受新消息，旧序号被丢弃。
- `click` 产生一次波纹；`hover` 不产生波纹。
- `fill` 只移动光标，不触发鼠标事件。
- `drag` 路径在 duration 内插值，取消后停止。
- `wheel` 方向提示正确，且不产生额外 `mouseWheel`。
- `prefers-reduced-motion` 下不启动跨点动画。
- `pointer-events: none` 和 `aria-hidden="true"` 被设置。

### 12.2 工具层回归

- `handleClick()` 的 CDP 调用顺序与改动前完全一致。
- `handleHover()` 仍只发送一次 `mouseMoved`。
- `handleFill()` 仍不发送鼠标点击，只显示视觉光标。
- `handleDrag()` 的真实 `mouseMoved` 数量和参数不变。
- `handleWheel()` 仍只发送原有的 `mouseWheel`，不因视觉提示增加事件。
- `chrome.tabs.sendMessage` 抛错时，工具仍返回原来的成功/失败结果。

### 12.3 浏览器 smoke

- 普通页面：点击按钮、悬停菜单、输入框、拖拽滑块、滚轮滚动。
- iframe 页面：iframe 内按钮点击时，光标出现在顶层正确位置。
- Shadow DOM 页面：目标在 Shadow DOM 内时，光标不丢失。
- 页面滚动：目标在视口外时先滚动，再在正确位置显示光标。
- 截图：截图中不出现光标和 overlay。
- 快速连续动作：旧动画不会覆盖新动作，消息乱序不会让光标回跳。
- 后台标签页：不产生持续 rAF，不报错。

### 12.4 命令

```powershell
pnpm --filter @browser-skill/extension test
pnpm lint
pnpm eval:browser:check
```

真实浏览器 smoke 按项目现有方式执行；执行前确认 `bsk` 可执行文件和测试浏览器环境。具体 smoke 命令在实施阶段按当前仓库脚本再次核对，不在计划阶段假设参数。

## 13. 验收标准

满足以下条件才算完成：

1. `click`、`hover`、`fill`、`drag`、`wheel` 都有预期的视觉反馈。
2. 视觉光标不会挡住页面点击；页面 hit-test 仍命中真实页面元素。
3. 真实 CDP 输入事件序列与改动前一致，视觉消息失败不影响工具结果。
4. iframe、Shadow DOM、视口外目标和后台标签页场景通过测试。
5. `prefers-reduced-motion` 下自动降级，不出现强制动画。
6. 截图和录屏不会意外捕获 BSK overlay。
7. session 结束、取消、导航和人工接管后没有残留光标。
8. 用户对 click/hover/fill/drag/wheel 五段录屏完成视觉签收。

## 14. 风险与回滚

### 风险

- 某些网站的 z-index、fixed 定位或全屏元素可能遮住光标；需要在实际页面验证。
- iframe 坐标投影如果使用了 local point，会出现光标偏移；必须用顶层 viewport 坐标做测试。
- 页面滚动后，视觉光标是 viewport 坐标，不代表文档坐标；这是显示层设计，不应用于业务定位。
- 高频动作可能造成 DOM 动画堆积；通过序号覆盖、动画取消和单一 cursor 节点控制。
- 视觉光标可能被误认为真实系统鼠标；文档和 UI 文案要明确它是 Agent 提示。

### 回滚

- 视觉功能只新增内部消息和 overlay DOM，不改变 CLI/RPC。
- 如果出现兼容性问题，移除工具层的 `emitAgentCursor()` 调用即可让功能失效，真实输入路径不受影响。
- 不需要回滚数据库、会话协议或浏览器驱动。

## 15. 需要用户确认的视觉选项

以下选项不影响架构，只影响最终观感：

1. 是否接受“视觉等效复刻”，还是要求像素级 1:1？如果要像素级，请提供 Ego 实机录屏或关键帧截图。
2. 点击波纹使用中性色，还是使用 BSK 现有橙色作为强调色？
3. 是否显示“点击/输入/拖拽/滚动”动作标签？默认建议先做，但可关闭。
4. 拖拽是否显示淡色路径尾迹？默认建议不显示，优先贴近 Ego。
5. 光标是否跟随现有“隐藏控制提示”设置一起隐藏？默认建议跟随，避免用户关闭提示后仍看到光标。

## 16. 实施前检查清单

- [ ] 用户确认本计划的范围是“视觉层”，不是真实鼠标轨迹。
- [ ] 用户确认“1:1”按视觉等效验收，或提供像素级参考素材。
- [ ] 确认默认视觉选项。
- [ ] 确认是否允许新增内部 bridge 文件，但不改公开 CLI。
- [ ] 开始实施前先跑一遍现有扩展测试，记录基线。
