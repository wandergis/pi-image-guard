# pi-image-guard

Pi 的扩展，用于控制图片占用的上下文空间。

## 解决的问题

长会话被图片拖垮，通常是四类情况，处理方式各不相同：

| 情况 | 表现 | 处理 |
|---|---|---|
| 单张图片过大 | 工具返回 3.2 MB 的 2000×1229 PNG，重复二十几次就超过 50 MB | 超过阈值时重编码为 WebP |
| 图片数量累积 | 单张都不大，但几百轮之后请求体超过 provider 的限制 | 按字节预算裁剪历史 |
| 图片已损坏 | 文件头完整但数据被截断。provider 返回 502，而该图片留在历史里，后续每次请求都失败 | 完整解码；无法解码的替换为文字说明 |
| data URL 以文本形式出现 | 工具结果包含超长 `data:` URL，模型在下一轮复制时可能抄错字符 | 提取为图片块，避免模型重写 |

## 安装

```bash
pi install npm:pi-image-guard
```

从仓库安装：

```bash
pi install git:github.com/wandergis/pi-image-guard
```

修改代码时直接指向目录：

```bash
pi install /absolute/path/to/pi-image-guard
```

## 依赖

只有一个依赖：[`@silvia-odwyer/photon-node`](https://www.npmjs.com/package/@silvia-odwyer/photon-node)，也就是 Pi 在 `images.autoResize` 中使用的 Rust/WASM 图像库。它写在 `dependencies` 里，`pi install` 会一并安装。体积约 2 MB，纯 WASM，不需要编译，各平台使用同一份产物。

`/imageguard status` 第一行显示实际使用的图像库。显示 `none` 表示 WASM 加载失败，此时只有历史裁剪生效，超限的图片不会被处理。

## 格式

`format` 支持 `webp`（默认）、`jpeg`、`png`。

Photon 的 WebP 编码是无损的，不接受质量参数，因此 `quality` 只对 `format jpeg` 有效。默认选 WebP 的原因是需要压缩的工具输出多为截图或界面图，无损 WebP 通常能减少一半体积，而 JPEG 会使文字变模糊。照片类内容相反，`format jpeg` 配合 `quality 80` 效果更好。

如果重编码结果比原图更大，会丢弃结果并保留原图。WebP 没有可调的质量档，保留体积较小的一份更合理。

## 命令

```
/imageguard status              当前设置、图像库、本次运行的计数
/imageguard on | off            总开关
/imageguard compress on | off   是否重编码超限的图片
/imageguard width <px>          重编码后最长边（默认 2000）
/imageguard quality <1-100>     jpeg 质量（默认 90；webp 无损，不受影响）
/imageguard format <fmt>        webp | jpeg | png（默认 webp）
/imageguard bytes <size>        单张图片大小上限，例如 300kb、1mb
/imageguard count <n>           图片数量超过多少触发裁剪（默认 24）
/imageguard repair              下一次请求时重新检查会话中的所有图片
/imageguard reset               恢复全部默认值
```

`repair` 用于处理安装扩展之前就已存在的损坏图片。守卫只检查新产生的工具结果，之前已经在历史里的图片需要手动触发一次检查。正常运行时不需要设置。

## 配置

配置文件位于 `~/.pi/agent/image-guard.json`，`$PI_CODING_AGENT_DIR` 可以修改这个目录。所有字段都可以省略；文件缺失或格式错误时使用默认值，不会导致会话无法启动。

```json
{
  "enabled": true,
  "compress": {
    "enabled": true,
    "maxBytes": 307200,
    "maxEdge": 2000,
    "quality": 90,
    "format": "webp"
  },
  "budget": {
    "enabled": true,
    "highBytes": 12582912,
    "highCount": 24,
    "lowRatio": 0.5
  },
  "dataUrl": {
    "enabled": true,
    "minChars": 1024,
    "maxPerTurn": 2
  }
}
```

## 为什么裁剪的是后缀而不是滑动窗口

prompt 缓存以请求前缀为键。滑动窗口（只保留最新 N 张图片）会在每一轮移动变更点：进入一张，移除一张，缓存前缀随之失效。

这里的规则基于位置。从最新消息向前累计图片数量和字节数，超出上限的位置即为分界，分界之前的所有图片全部丢弃。

裁剪一次到低水位（`highBytes × lowRatio`），而不是恰好停在低水位与高水位之间。保留的余量可以让后续若干轮不再触发裁剪。

相同输入始终得到相同输出，因此对已裁剪过的会话再次裁剪不会发生变化。

## 为什么每张图片都要解码

文件大小不能代表文件有效。被截断的 JPEG 文件头可能完全正常，出错的是像素数据。只读取文件头会返回 4000×3000 这类尺寸，随后 provider 拒绝整个请求。完整解码才能与 provider 的判断一致。

例外是像素上限：超过 4000 万像素的图片在解码前直接拒绝。WASM 解码每像素需要 4 字节堆内存，12000×12000 的图片需要 576 MB，而这类图片不会被任何 provider 接受。

无法解码的图片会替换为一行文字，说明原本的内容和失败原因，模型可以据此决定是否让工具重新生成。

## 不做的事

- 不处理 `read` 的结果。Pi 的 `images.autoResize` 已经处理过，再处理一次会对同一批像素重复编码。
- 不重复实现 Pi 的按模型图片限制。Pi 只在图片超过模型输入限制时缩放，量级是 MB，且只针对会被拒绝的图片。这里的 300 KB 针对的是每轮都要支付的 token 成本，两者目的不同。
- 不压缩用户粘贴的图片。`autoResize` 已有限制。但损坏的粘贴仍会被删除，因为它会导致后续每次请求失败。
- 不修改图片。没有裁切、标注或格式转换，只做缩放、重编码和丢弃。

## License

MIT
