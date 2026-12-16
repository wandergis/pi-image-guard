# pi-image-guard

[Pi](https://pi.dev) 的一个扩展，专治「图片把上下文窗口吃干净」。

## 它到底在治什么

长会话被图片搞崩，其实是四种不一样的事故，修法也各不相同。混在一起看，会觉得"图片很麻烦"；拆开看，每一件都有一个明确的动作。

| 事故 | 长什么样 | 这里怎么处理 |
|---|---|---|
| **单张太大** | 一个工具返回 3.2 MB 的 2000×1229 PNG，来回二十几次就 57 MB | 超过阈值就重编码成 WebP |
| **越攒越多** | 每张都不大，但几百轮之后请求体超过了 provider 的上限 | 按字节预算裁历史 |
| **某张是坏的** | 文件头没问题，扫描数据截断了。provider 回 502，而这张图还在历史里，于是**之后每一轮都失败** | 真解码，不是读文件头；解不开的换成一行文字 |
| **模型手抄了一遍** | 工具结果里有一大段 `data:` URL 文本，模型下一轮把它复制进去，抄漏几个字符 | 把它抽成图片块，模型没法再手抄 |

## 安装

```bash
pi install npm:pi-image-guard
```

从仓库装：

```bash
pi install git:github.com/wandergis/pi-image-guard
```

改代码时直接指向目录：

```bash
pi install /absolute/path/to/pi-image-guard
```

## 依赖

只有一个：[`@silvia-odwyer/photon-node`](https://www.npmjs.com/package/@silvia-odwyer/photon-node)，就是 Pi 自己做 `images.autoResize` 用的那个 Rust/WASM 图像引擎。它是正经的 `dependencies`，`pi install` 会一起装上——大约 2 MB，纯 WASM，不用编译，各平台同一份产物。

`/imageguard status` 第一行会打出实际用到的图像库。如果显示 `none`，说明 WASM 没加载成功，这时只有裁剪那一半在工作：历史照样裁，但大图还是大图。

## 默认压成 WebP，以及为什么 `quality` 对它无效

`format` 可以选 `webp`（默认）、`jpeg`、`png`。

Photon 的 WebP 编码器是**无损**的，不接受质量参数，所以 `quality` 只对 `format jpeg` 起作用。默认这么选是有意的：会被压缩的工具输出多半是截图或者界面图，无损 WebP 通常能省掉一半，而 JPEG 会把文字压糊。照片类的内容反过来——`format jpeg` + `quality 80` 能把 WebP 甩得很远。

还有一种情况：重编码之后**比原图更大**。这时直接丢掉结果，保留原图。WebP 没有质量档可以往下调，留小的那个是唯一诚实的做法。

## 命令

```
/imageguard status              当前设置、图像库、本次运行的计数
/imageguard on | off            总开关
/imageguard compress on | off   是否重编码超限的图
/imageguard width <px>          重编码后最长边（默认 2000）
/imageguard quality <1-100>     jpeg 质量（默认 90；webp 无损，不受影响）
/imageguard format <fmt>        webp | jpeg | png（默认 webp）
/imageguard bytes <size>        单张图的大小上限，比如 300kb、1mb
/imageguard count <n>           张数超过多少触发裁剪（默认 24）
/imageguard repair              下一次请求时重查会话里的所有图片
/imageguard reset               全部恢复默认
```

`repair` 是给「装这个扩展之前会话里就已经有坏图」的情况准备的。守卫盯的是新产生的工具结果，装之前留下的窟窿得你自己点一下。

## 配置

配置文件在 `~/.pi/agent/image-guard.json`（`$PI_CODING_AGENT_DIR` 会改这个目录）。每一项都可以不写；文件缺失或者写坏了，只会回落到默认值，不会让会话起不来。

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

## 为什么裁的是「后缀」，不是滑动窗口

prompt 缓存认的是前缀。滑动窗口——「只留最新 N 张图」——每轮都在挪动那个变更点：进来一张、出去一张，缓存命中率直接归零。

所以这里的规则是位置性的：从最新的一条消息往回走，累计张数和字节数，一旦装不下就划线；划线之前的图片**全部**丢掉，不是丢到刚好够。

而且一次就裁到低水位（`highBytes × lowRatio`），不是贴着高水位收手。留出的这段余量，买的正是后面好几轮不用再裁。

同样的输入永远得到同样的输出，所以对一份已经裁过的会话再裁一次，什么都不会变。

## 为什么每张图都要真解码

文件大小不等于文件有效。一张 4 KB 的截断 JPEG，头信息没有任何问题，坏的全在像素里。只读头会愉快地报给你 4000×3000，然后 provider 拒掉整个请求。真解码是唯一和 provider 判断一致的检查。

只有一个例外：解码预算。超过 4000 万像素的图在分配内存之前就被拒了——WASM 每像素要 4 字节堆内存，一张 12000×12000 的图要先吃掉 576 MB，才知道一个 provider 根本不会接受的结论。

解不开的图会被替换成一行文字，说明这里原本是什么、为什么没了。模型据此可以决定要不要让工具重新生成一张。

## 有意不做的事

- **不碰 `read` 的结果。** Pi 自己的 `images.autoResize` 已经在管了，再压一遍等于同一批像素编码两次。
- **不重复实现 Pi 的按模型图片上限。** Pi 会在图片超过某个模型的输入限制时才缩放——那是几 MB 量级，而且只针对「不缩就会被拒」的图。这里的 300 KB 是另一个问题：每一轮都要为它付 token，这个预算紧得多。
- **不压用户自己粘的图。** `autoResize` 已经限过了。但坏掉的粘贴照样删——它会毒掉之后每一次请求。
- **不改图。** 不裁切、不标注、不做无谓的格式转换。它只做三件事：缩放、重编码、丢掉。

## License

MIT
