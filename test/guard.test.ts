import { describe, expect, it, vi } from "vitest";

import { guardToolResult, placeholderText, type Block } from "../src/guard.js";
import type { Codec } from "../src/image.js";
import { DEFAULT_CONFIG, type ImageGuardConfig } from "../src/config.js";

const config = (patch: Partial<ImageGuardConfig> = {}): ImageGuardConfig => ({
  ...structuredClone(DEFAULT_CONFIG),
  compress: { ...DEFAULT_CONFIG.compress, maxBytes: 1000, maxEdge: 2000, quality: 90, format: "webp" },
  ...patch,
});

const imageBlock = (bytes: number, mimeType = "image/png"): Block => ({
  type: "image",
  data: Buffer.alloc(bytes, 3).toString("base64"),
  mimeType,
});

const textBlock = (text: string): Block => ({ type: "text", text });

/**
 * A codec whose two halves can be scripted independently.
 *
 * Verifying and compressing are separate failures with separate behaviours:
 * an undecodable image is replaced, an incompressible one is kept. Testing
 * them through one stub that fails both at once would hide which branch ran.
 */
const fakeCodec = (options: {
  verify?: "ok" | "corrupt";
  compress?: "ok" | "fails" | "larger";
  onVerify?: (bytes: number) => void;
}): Codec => ({
  name: "photon",
  verify: async (bytes) => {
    options.onVerify?.(bytes.byteLength);
    return options.verify === "corrupt"
      ? { ok: false, reason: "bad scan data" }
      : { ok: true, info: { width: 10, height: 10, bytes: bytes.byteLength, mimeType: "image/png" } };
  },
  compress: async (bytes) => {
    if (options.compress === "fails") return { ok: false, reason: "nope" };
    if (options.compress === "larger") {
      return { ok: false, reason: "re-encode was not smaller" };
    }
    const out = Buffer.alloc(Math.floor(bytes.byteLength / 2), 1);
    return {
      ok: true,
      image: { data: out.toString("base64"), mimeType: "image/webp" },
      before: bytes.byteLength,
      after: out.byteLength,
    };
  },
});

describe("guardToolResult", () => {
  it("leaves read results alone", async () => {
    const verify = vi.fn();
    const outcome = await guardToolResult(
      "read",
      [imageBlock(5000)],
      config(),
      { codec: fakeCodec({ onVerify: verify }) },
    );
    // Pi's own autoResize owns read images; a second pass would re-encode the
    // same bytes twice.
    expect(outcome).toBeUndefined();
    expect(verify).not.toHaveBeenCalled();
  });

  it("reports nothing when no image needs work", async () => {
    const outcome = await guardToolResult(
      "bash",
      [textBlock("done"), imageBlock(500)],
      config(),
      { codec: fakeCodec({}) },
    );
    expect(outcome).toBeUndefined();
  });

  /*
   * Acceptance: "数据损坏的 JPEG 不会让下一轮请求失败".
   *
   * The image has to be gone from the result — not flagged, not kept next to a
   * warning — because whatever stays in content is resent on every later turn.
   */
  it("replaces an undecodable image with text", async () => {
    const outcome = await guardToolResult(
      "bash",
      [textBlock("rendered"), imageBlock(500, "image/jpeg")],
      config(),
      { codec: fakeCodec({ verify: "corrupt" }) },
    );
    expect(outcome).toBeDefined();
    expect(outcome!.replaced).toBe(1);
    const blocks = outcome!.content as { type: string; text?: string }[];
    expect(blocks.some((block) => block.type === "image")).toBe(false);
    const text = blocks.find((block) => block.type === "text" && block.text?.includes("image-guard"));
    expect(text).toBeDefined();
    expect(text!.text).toContain("could not decode");
  });

  /*
   * Acceptance: "超 300KB 的外来图入库后为 WebP 且最长边 ≤ 2000".
   *
   * The edge cap itself is the codec's job; what this asserts is that the guard
   * hands the oversized image to the re-encoder and uses its output.
   */
  it("re-encodes an image over the size cap", async () => {
    const outcome = await guardToolResult(
      "bash",
      [imageBlock(4000)],
      config(),
      { codec: fakeCodec({ compress: "ok" }) },
    );
    expect(outcome).toBeDefined();
    expect(outcome!.compressed).toBe(1);
    expect(outcome!.bytesAfter).toBeLessThan(outcome!.bytesBefore);
    const blocks = outcome!.content as { type: string; mimeType?: string }[];
    const image = blocks.find((block) => block.type === "image");
    expect(image?.mimeType).toBe("image/webp");
  });

  it("keeps a small image untouched", async () => {
    const verify = vi.fn();
    const outcome = await guardToolResult(
      "bash",
      [imageBlock(500)],
      config(),
      { codec: fakeCodec({ onVerify: verify, compress: "ok" }) },
    );
    expect(outcome).toBeUndefined();
    // Validation still runs on small images: size is not a proxy for validity.
    expect(verify).toHaveBeenCalled();
  });

  it("keeps the original when re-encoding would not be smaller", async () => {
    const outcome = await guardToolResult(
      "bash",
      [imageBlock(4000)],
      config(),
      { codec: fakeCodec({ compress: "larger" }) },
    );
    // Nothing changed, so the guard reports no change and the caller skips the
    // replacement entirely.
    expect(outcome).toBeUndefined();
  });

  it("keeps the image when compression fails outright", async () => {
    const outcome = await guardToolResult(
      "bash",
      [imageBlock(4000)],
      config(),
      { codec: fakeCodec({ compress: "fails" }) },
    );
    // A valid-but-large image is readable; only the budget layer should touch
    // it. Losing it to a compressor bug would be the worse outcome.
    expect(outcome).toBeUndefined();
  });

  it("does nothing when the extension is switched off", async () => {
    const outcome = await guardToolResult(
      "bash",
      [imageBlock(9000)],
      { ...config(), enabled: false },
      { codec: fakeCodec({ verify: "corrupt" }) },
    );
    expect(outcome).toBeUndefined();
  });

  it("passes through blocks it does not understand", async () => {
    const custom = { type: "resource", uri: "file:///x" } as unknown as Block;
    const outcome = await guardToolResult(
      "bash",
      [custom, imageBlock(9000)],
      config(),
      { codec: fakeCodec({ compress: "ok" }) },
    );
    expect(outcome).toBeDefined();
    expect((outcome!.content as { type: string }[])[0]!.type).toBe("resource");
  });
});

describe("data URL extraction inside tool results", () => {
  const bigDataUrl = `data:image/png;base64,${Buffer.alloc(2000, 5).toString("base64")}`;

  it("turns a large inline data URL into an image block", async () => {
    const outcome = await guardToolResult(
      "bash",
      [textBlock(`result: ${bigDataUrl}`)],
      config(),
      { codec: fakeCodec({}) },
    );
    expect(outcome).toBeDefined();
    expect(outcome!.extracted).toBe(1);
    const blocks = outcome!.content as { type: string; text?: string }[];
    expect(blocks.some((block) => block.type === "image")).toBe(true);
    const text = blocks.find((block) => block.type === "text")!;
    // The raw characters must be gone — that is what stops the model from
    // retyping them.
    expect(text.text).not.toContain("base64,");
    expect(text.text).toContain("extracted as an attachment");
  });

  it("leaves a short data URL in the text", async () => {
    const small = `data:image/png;base64,${Buffer.alloc(64, 5).toString("base64")}`;
    const outcome = await guardToolResult(
      "bash",
      [textBlock(`icon ${small}`)],
      config(),
      { codec: fakeCodec({}) },
    );
    expect(outcome).toBeUndefined();
  });
});

describe("no image library", () => {
  /*
   * Acceptance: "无图像库时扩展仍加载，重复轮次仍能裁剪旧图".
   *
   * The budget half never touches pixels, so it has to survive a codec that
   * answers nothing. This is the state a Pi install starts in when the image
   * library fails to load — it must not be a dead extension.
   */
  it("still reports no change when the codec can do nothing", async () => {
    const none: Codec = {
      name: "none",
      verify: async () => ({ ok: true }),
      compress: async () => ({ ok: false, reason: "no image library" }),
    };
    const outcome = await guardToolResult(
      "bash",
      [imageBlock(9000)],
      config(),
      { codec: none },
    );
    // The image is oversized and cannot be shrunk, but it is not corrupt —
    // keeping it is correct, and the budget hook will trim later.
    expect(outcome).toBeUndefined();
  });

  it("still catches a corrupt image without a compressor", async () => {
    const none: Codec = {
      name: "none",
      verify: async () => ({ ok: false, reason: "cannot decode" }),
      compress: async () => ({ ok: false }),
    };
    const outcome = await guardToolResult(
      "bash",
      [imageBlock(500)],
      config(),
      { codec: none },
    );
    // Validation is the half that keeps a session alive, so a codec that can
    // only verify is still worth having.
    expect(outcome?.replaced).toBe(1);
  });
});

describe("placeholderText", () => {
  it("says what was lost and what to do about it", () => {
    const text = placeholderText("image/jpeg", 19 * 1024, "unexpected end of file");
    expect(text).toContain("image/jpeg");
    expect(text).toContain("19 KB");
    expect(text).toContain("unexpected end of file");
    expect(text).toContain("produce it again");
  });

  it("scales the unit for large images", () => {
    expect(placeholderText("image/png", 3 * 1024 * 1024)).toContain("3.0 MB");
  });
});
