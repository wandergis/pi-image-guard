# HANDOFF — 临时交接文档

> 这份是给下一个会话看的，写完代码验证通过后删掉，或者把「设计决策」那几节
> 挪进 README。别提交。

## 这是什么

`pi-image-guard` 是一个 **Pi 扩展**（不是 WanderPilot 插件），独立仓库，
独立 npm 包，无 scope：`pi-image-guard`。

对应 GitHub issue：`wandergis/wanderpilot#5`
「自带一个 pi-image-guard 插件防止图片撑爆上下文和坏图拖垮会话」。

## 现在的状态

代码全部写完，**一行都没跑过**。

```
package.json          已写（pi.extensions 指向 extensions/image-guard/index.ts）
tsconfig.json         已写
.gitignore            已写
src/config.ts         已写 — 配置读写与逐字段校验
src/image.ts          已写 — sharp/photon 探测、全量解码校验、重编码
src/budget.ts         已写 — 预算裁剪（纯函数）
src/dataurl.ts        已写 — 大 base64 dataURL 抽取
src/guard.ts          已写 — tool_result 的处理流水线
src/command.ts        已写 — /imageguard 子命令
extensions/image-guard/index.ts  已写 — 接线
test/{budget,guard,config,command,dataurl}.test.ts  已写
```

**下一步就是验证**：

```bash
cd /Users/wandergis/Documents/code/pi-image-guard
npm install
npm test          # vitest run
npx tsc --noEmit  # 类型
```

已知需要注意的点：

- `npm install` 会拉 `sharp`（原生模块）+ `@earendil-works/pi-coding-agent`
  （类型用，peer dep 标了 optional）。
- 测试不依赖 sharp：`guard.test.ts` 用注入的假 codec（`guardToolResult` 的
  `options.codec`），`budget.test.ts` 是纯算术。
- `package.json` 里 `vitest@^3` / `typescript@^5.7` 是估的，装不上就按实际
  可用版本改。

## Pi 扩展的事实（踩过的）

这些是查证过的，不要再重新猜：

| 事实 | 说明 |
|---|---|
| 扩展形态 | `export default async function (pi: ExtensionAPI) {}`，用 `pi.on(...)` |
| 加载器 | **jiti**，能解析 TS 的相对 import 和 `.js` → `.ts`（实测过） |
| 包形态 | `package.json` 里 `"pi": { "extensions": ["./路径"] }`；`keywords` 含 `pi-package` |
| 全局目录 | `~/.pi/agent/extensions/*.ts`；配置惯例 `~/.pi/agent/<name>.json` |
| 同类包参考 | `@aliou/pi-processes`、`@ff-labs/pi-fff`、`@tintinweb/pi-subagents` |

用到的钩子签名（来自 `pi-coding-agent@1.7.0` 的 `dist/core/extensions/types.d.ts`）：

```ts
pi.on("tool_result", async (event, ctx) => {
  // event: { toolName, toolCallId, input, content: (TextContent|ImageContent)[], isError, ... }
  // 返回 { content?, details?, structuredContent?, isError? }，省略的字段保持原值
});

pi.on("message_end", async (event, ctx) => {
  // event.message: AgentMessage
  // 返回 { message } 替换，必须保持原 role
});

pi.on("context", async (event, ctx) => {
  // event.messages: AgentMessage[]
  // 返回 { messages } 替换；返回 undefined = 不改
});

pi.on("session_start", async (event, ctx) => {
  // event.reason: "startup" | "reload" | "new" | "resume" | "fork"
});

pi.registerCommand("imageguard", {
  description: "...",
  handler: async (args, ctx) => { ctx.ui.notify(text, "info" | "warning" | "error"); },
});
```

图片块形状：`{ type: "image", data: string /* base64 */, mimeType: string }`
文本块：`{ type: "text", text: string }`

## 三个关键设计决策

### 1. `context` 里裁的是「后缀」，不是滑动窗口

滑动窗口（保留最新 N 张）会让变更点每轮都移动，prompt 缓存前缀直接失效。
现在的规则：**从最新往回累计，装得下就保留，装不下的全部丢掉**，并且一次
裁到低水位（`highBytes × lowRatio`），而不是刚好卡在高水位。

一次裁到低水位才买得到后面几轮不裁；卡在高水位下一轮又要裁、边界又动。

幂等性靠「纯函数」而不是外部状态：同样输入给同样输出，输出再喂回去不会
再动（已写测试 `is stable when its own output is trimmed again`）。

### 2. 只丢图，不丢文字

一条消息的图被丢掉，它的 text block 留着 —— 「rendered map.png」这几个字
在图片没了之后仍然值它的 token。只有整条消息都是图时，才把消息一起删
（空 `content` 数组有些 provider 会直接拒绝）。

### 3. `read` 工具整个跳过

Pi 自己的 `images.autoResize` 已经管 read 的图，我们再压一遍就是同一批像素
编码两次。

## 验收标准（issue 原文）

1. 超 300KB 的外来图入库后为 WebP 且最长边 ≤ 2000 → `guard.test.ts` 覆盖
   （mimeType 断言；最长边是 sharp 的职责）
2. 数据损坏的 JPEG 不会让下一轮请求失败，被换成占位文本 → `guard.test.ts`
   `replaces an undecodable image with text`
3. 越过水位后一次降到低水位以下，连续多轮前缀稳定 → `budget.test.ts`
   `trims below the low-water mark` / `is stable when its own output is trimmed again`
4. 无 sharp 时扩展仍加载，重复轮次仍能裁剪旧图 → 需要补一条：codec 为
   `"none"` 时 `trimToBudget` 照常工作（budget 不 import image.ts 以外的
   东西，天然成立，但要写成测试）
5. `/imageguard` 命令全套 → `command.test.ts`

## 还差的

- [ ] `npm install` + `npm test` + `tsc --noEmit` 跑通
- [ ] README（安装方式、`/imageguard` 命令表、配置字段说明）
- [ ] LICENSE（MIT）
- [ ] 建 GitHub 仓库 `wandergis/pi-image-guard`（公开）
- [ ] 真实环境验证：丢到 `~/.pi/agent/extensions/` 或
      `pi install ./` 试一次，用一张坏 JPEG + 一张 3MB PNG 走一遍
- [ ] 可选：`npm login` 后发 npm

## 一个已知的不完美

`src/guard.ts` 里 `bytesBefore/bytesAfter` 的统计经过一次返工，现在是
`Settled { before, after }` 结构，调用方汇总。如果测试报数字不对，先看这里。

`extensions/image-guard/index.ts` 的 `repairTranscript` 是「下一次 context
时全量校验历史图」，由 `/imageguard repair` 触发。它没有直接在命令里跑，
因为命令执行时拿不到 transcript。
