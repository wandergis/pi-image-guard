# Changelog

Pi shows these entries after a package update, so each heading has to match a
published version in `package.json`.

## [0.2.2] - 2026-12-16

### Added

- `README.zh-CN.md`：面向中文读者的版本，不是英文那份的直译。
- `CHANGELOG.md`：这个文件。

### Changed

- `peerDependencies` 里 `@earendil-works/pi-coding-agent` 的约束从 `>=1.0.0` 改成
  `"*"`。pi 的包规范就是这么要求的（宿主提供的包一律 `"*"`，且不进 `dependencies`），
  而且带下限的 peer 会让 `npm install pi-image-guard` 在装着旧版 pi 的项目里报 ERESOLVE。

## [0.2.1] - 2026-12-16

### Fixed

- 配置目录改成读 Pi 自己的 `PI_CODING_AGENT_DIR`。0.2.0 读的是 `PI_AGENT_DIR`，
  在 WanderPilot 这类会改 agent 目录的宿主里，配置会写到全局 `~/.pi/agent/` 去。

## [0.2.0] - 2026-12-16

### Changed

- **BREAKING**：去掉 `sharp`，改用 `@silvia-odwyer/photon-node`（2 MB 纯 WASM，
  不用编译）。原来的问题是 `sharp` 只写在 `peerDependencies` 里并标了 optional，
  npm 不会装它，而 Pi 对托管包又会抑制 peer 安装 —— 从 npm 装出来的用户拿到的
  `image library` 是 `none`，压缩和解码校验静默失效。
- `format webp` 现在是无损重编码，没有质量参数，`quality` 只对 `format jpeg` 生效。
- 解码失败的原因从 WASM 的 `unreachable` 换成一句能读懂的话
  （`truncated or corrupt image data`）。

### Added

- 从 PNG/JPEG/GIF/WebP 文件头读尺寸，超过 4000 万像素的图在解码前就拒绝 ——
  否则一张 12000×12000 的图要先吃掉 576 MB 堆内存，才知道没有 provider 会用。

## [0.1.0] - 2026-12-15

首个版本：工具结果的图片重编码与解码校验、`data:` URL 抽取、按字节预算裁剪历史。
