import { describe, expect, it } from "vitest";

import { extractDataUrls, hasLargeDataUrl } from "../src/dataurl.js";
import { DEFAULT_CONFIG, type DataUrlSettings } from "../src/config.js";

const settings = (patch: Partial<DataUrlSettings> = {}): DataUrlSettings => ({
  ...DEFAULT_CONFIG.dataUrl,
  minChars: 1024,
  maxPerTurn: 2,
  ...patch,
});

const dataUrl = (bytes: number, mime = "image/png"): string =>
  `data:${mime};base64,${Buffer.alloc(bytes, 9).toString("base64")}`;

describe("extractDataUrls", () => {
  it("extracts a payload over the floor", () => {
    const url = dataUrl(2000);
    const result = extractDataUrls(`before ${url} after`, settings());
    expect(result.images).toHaveLength(1);
    expect(result.images[0]!.mimeType).toBe("image/png");
    expect(result.text).not.toContain("base64,");
    expect(result.text).toContain("before");
    expect(result.text).toContain("after");
  });

  it("leaves a payload under the floor alone", () => {
    const url = dataUrl(100);
    const result = extractDataUrls(`icon ${url}`, settings());
    expect(result.images).toHaveLength(0);
    expect(result.text).toBe(`icon ${url}`);
  });

  /*
   * The cap is per call on purpose: one tool result that pastes forty
   * screenshots must not add forty image parts to the next request. The ones
   * past the cap stay as text rather than being truncated — destroying the
   * data would be worse than leaving it in the wrong shape.
   */
  it("stops at the per-result cap and leaves the rest as text", () => {
    const urls = [dataUrl(2000), dataUrl(2000), dataUrl(2000)];
    const result = extractDataUrls(urls.join(" "), settings({ maxPerTurn: 2 }));
    expect(result.images).toHaveLength(2);
    expect(result.text.match(/base64,/g)).toHaveLength(1);
  });

  it("does nothing when the setting is off", () => {
    const url = dataUrl(2000);
    const result = extractDataUrls(url, settings({ enabled: false }));
    expect(result.images).toHaveLength(0);
    expect(result.text).toBe(url);
  });

  it("does nothing when the cap is zero", () => {
    const url = dataUrl(2000);
    expect(extractDataUrls(url, settings({ maxPerTurn: 0 })).images).toHaveLength(0);
  });

  it("ignores non-image data URLs", () => {
    const url = `data:text/plain;base64,${Buffer.alloc(2000, 9).toString("base64")}`;
    expect(extractDataUrls(url, settings()).images).toHaveLength(0);
  });

  it("ignores a data URL that is not base64", () => {
    const url = `data:image/svg+xml,${"x".repeat(2000)}`;
    expect(extractDataUrls(url, settings()).images).toHaveLength(0);
  });

  it("handles several URLs in one string", () => {
    const text = `a ${dataUrl(2000)} b ${dataUrl(2000, "image/jpeg")} c`;
    const result = extractDataUrls(text, settings());
    expect(result.images.map((image) => image.mimeType)).toEqual(["image/png", "image/jpeg"]);
    expect(result.text).not.toContain("base64,");
  });
});

describe("hasLargeDataUrl", () => {
  it("finds one when it is there", () => {
    expect(hasLargeDataUrl(`x ${dataUrl(2000)}`, settings())).toBe(true);
  });

  it("answers false for small ones", () => {
    expect(hasLargeDataUrl(`x ${dataUrl(100)}`, settings())).toBe(false);
  });

  /*
   * The regex is module-level and stateful (`g` flag), so a previous call that
   * stopped mid-match would make the next one skip a URL. This asserts the
   * reset, because the failure is invisible: it only shows up on the second
   * document in a session.
   */
  it("is not affected by a previous call's position", () => {
    const text = `x ${dataUrl(2000)}`;
    expect(hasLargeDataUrl(text, settings())).toBe(true);
    expect(hasLargeDataUrl(text, settings())).toBe(true);
    expect(hasLargeDataUrl(text, settings())).toBe(true);
  });

  it("answers false when disabled", () => {
    expect(hasLargeDataUrl(`x ${dataUrl(2000)}`, settings({ enabled: false }))).toBe(false);
  });
});
