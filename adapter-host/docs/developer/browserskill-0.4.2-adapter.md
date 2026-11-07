# BrowserSkill 0.4.2 TypeScript Adapter

> 适用组件：`adapter-host/src/bsk-cli.ts`、`adapter-host/src/bsk/**`  
> 上游基线：BrowserSkill 0.4.2 / protocol 1.8

## 组件边界

| 层 | 职责 |
|---|---|
| `bsk-cli` | 解析 Agent 参数、连接 relay、分片写文件、输出 JSON/人类可读结果 |
| `opencli browser` | 原有本地浏览器入口；命令、session 和错误语义保持独立 |
| Java WS gateway | 将 `tool.*` 请求转发到目标用户的 0.4.2 扩展 |
| BrowserSkill extension | 真正执行 CDP、DOM、弹窗、提取和视频录制 |

`bsk-cli` 不会启动本地 daemon，也不会把 `opencli browser` 的相似命令冒充成
BSK 协议实现。旧扩展缺少新 method 时应返回明确的 `unknown_method` /
`unsupported`，不能静默降级。

## 常用命令

```powershell
# 首次同步，取得后续 DOM 动作使用的 context
npx tsx src/bsk-cli.ts --relay $env:OPENCLI_BSK_RELAY_URL --session task cooperate sync --json

# 只执行一个动作，可选等待，然后做一次只读同步
npx tsx src/bsk-cli.ts --relay $env:OPENCLI_BSK_RELAY_URL --session task `
  --context CTX step --action click --params '{"ref":"@e3"}' `
  --until-visible '#details-panel' --json

# 直接执行一个动作也可以使用 global action evidence
npx tsx src/bsk-cli.ts --relay $env:OPENCLI_BSK_RELAY_URL --session task `
  --context CTX --expect '[{"target":"#price","field":"text","equals":"$12"}]' `
  click '@e3' --json

# 元素等待；超时是 satisfied:false 且退出码为 0
npx tsx src/bsk-cli.ts --relay $env:OPENCLI_BSK_RELAY_URL --session task `
  wait-for-element '#mask' --state hidden --timeout 10s --json

# 两种拖拽模式
npx tsx src/bsk-cli.ts --relay $env:OPENCLI_BSK_RELAY_URL --session task `
  drag @e3 --to @e8 --session task
npx tsx src/bsk-cli.ts --relay $env:OPENCLI_BSK_RELAY_URL --session task `
  drag '#source' --dx 100 --dy -20 --session task

# 表格/列表提取
npx tsx src/bsk-cli.ts --relay $env:OPENCLI_BSK_RELAY_URL --session task `
  extract table --selector '#orders' --format csv --out orders.csv

# 原生弹窗被挂起时，处理后再取回原始操作，不要重放原动作
npx tsx src/bsk-cli.ts --relay $env:OPENCLI_BSK_RELAY_URL --session task dialog status --json
npx tsx src/bsk-cli.ts --relay $env:OPENCLI_BSK_RELAY_URL --session task `
  dialog accept DIALOG_ID --text 'confirm' --json
npx tsx src/bsk-cli.ts --relay $env:OPENCLI_BSK_RELAY_URL --session task `
  operation await OPERATION_ID --out result.bin --json

# 纯本地读取已保存的 step/sync JSON，不连接浏览器
npx tsx src/bsk-cli.ts view .\step.json --find '订单号' --line-count 80
```

## 语义规则

- `step` 只执行一个动作，不是多动作业务编排；动作失败后不重试。
- `cooperate sync` 返回的 `context_id` 只能原样复用，CLI 不会猜造。
- `observation_id` 与 `context_id` 不同；视觉动作、无目标按键和脚本动作按
  上游规则使用同步返回的顶层 `observation_id`。
- 收到 `dialog_pending` 后，原动作已被暂停，先 `dialog`，再 `operation await`。
- `wait-for-element` 超时返回完整证据与退出码 0；调用方必须读取 `satisfied`。
- `extract` 保留 `coverage`、`warnings` 与 `truncated`；CSV 同时写
  `<out>.meta.json`，含 null cell、公式转义记录和 SHA-256。
- `video` 使用 `tool.video` 分片读取视频，不把整段视频读进 Node 内存；
  `failed` 或 `completeness:partial` 会明确返回非零退出码。
- `view` 不打开 WebSocket，不返回可执行的新 context。

## 验证

```powershell
npx.cmd tsc --noEmit
npx.cmd vitest run --project unit src/bsk src/bsk-cli.test.ts
npm.cmd run build
```

真实联调至少需要协议的 0.4.2 扩展（本机为 `bsk 0.4.2` / protocol `1.8` /
extension `0.4.2`），并且 Java relay gateway 正在运行。仅 mock server 通过
不能替代真实网关与扩展的端到端验证。
