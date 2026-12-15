import { describe, expect, it } from "vitest";

import {
  emptyStats,
  parseSize,
  runImageGuardCommand,
  statusText,
} from "../src/command.js";
import { DEFAULT_CONFIG, type ImageGuardConfig } from "../src/config.js";

const config = (): ImageGuardConfig => structuredClone(DEFAULT_CONFIG);
const stats = () => ({ ...emptyStats(), codec: "photon" as const });

describe("parseSize", () => {
  it("reads the units people actually type", () => {
    expect(parseSize("300kb")).toBe(300 * 1024);
    expect(parseSize("300 KB")).toBe(300 * 1024);
    expect(parseSize("1.5mb")).toBe(1.5 * 1024 * 1024);
    expect(parseSize("2048")).toBe(2048);
  });

  it("rejects nonsense rather than guessing", () => {
    expect(parseSize("big")).toBeUndefined();
    expect(parseSize("0")).toBeUndefined();
    expect(parseSize("-5kb")).toBeUndefined();
    expect(parseSize("")).toBeUndefined();
  });
});

describe("runImageGuardCommand", () => {
  it("prints the status for no arguments", () => {
    const result = runImageGuardCommand("", config(), stats());
    expect(result.text).toContain("image-guard on");
    expect(result.dirty).toBeFalsy();
  });

  it("switches the master flag and asks for a save", () => {
    const c = config();
    const result = runImageGuardCommand("off", c, stats());
    expect(c.enabled).toBe(false);
    expect(result.dirty).toBe(true);
  });

  it("changes a numeric setting", () => {
    const c = config();
    const result = runImageGuardCommand("width 1200", c, stats());
    expect(c.compress.maxEdge).toBe(1200);
    expect(result.dirty).toBe(true);
    expect(result.text).toContain("1200");
  });

  /*
   * A failed parse has to leave the config untouched. Writing a half-applied
   * change would be worse than rejecting the command: the user would not know
   * which half took effect.
   */
  it("changes nothing when the value is invalid", () => {
    const c = config();
    const before = structuredClone(c);
    const result = runImageGuardCommand("quality 900", c, stats());
    expect(c).toEqual(before);
    expect(result.dirty).toBeFalsy();
    expect(result.tone).toBe("warning");
  });

  it("accepts a size with a unit", () => {
    const c = config();
    runImageGuardCommand("bytes 1mb", c, stats());
    expect(c.compress.maxBytes).toBe(1024 * 1024);
  });

  it("rejects an unknown format", () => {
    const c = config();
    const before = c.compress.format;
    const result = runImageGuardCommand("format avif", c, stats());
    expect(c.compress.format).toBe(before);
    expect(result.tone).toBe("warning");
  });

  it("restores every default on reset", () => {
    const c = config();
    runImageGuardCommand("width 500", c, stats());
    runImageGuardCommand("bytes 2mb", c, stats());
    const result = runImageGuardCommand("reset", c, stats());
    expect(c).toEqual(DEFAULT_CONFIG);
    expect(result.dirty).toBe(true);
  });

  it("explains itself for an unknown verb", () => {
    const result = runImageGuardCommand("frobnicate", config(), stats());
    expect(result.tone).toBe("warning");
    expect(result.text).toContain("usage:");
  });

  it("toggles compression on its own axis", () => {
    const c = config();
    runImageGuardCommand("compress off", c, stats());
    expect(c.compress.enabled).toBe(false);
    // The master switch is a different flag; turning compression off must not
    // also turn the guard off.
    expect(c.enabled).toBe(true);
  });
});

describe("statusText", () => {
  it("shows the codec so a missing image library is visible", () => {
    expect(statusText(DEFAULT_CONFIG, { ...emptyStats(), codec: "none" })).toContain("none");
  });

  it("reports an active session's counters", () => {
    const text = statusText(DEFAULT_CONFIG, {
      ...emptyStats(),
      codec: "photon",
      compressed: 3,
      replaced: 1,
      trims: 2,
      trimDroppedImages: 5,
    });
    expect(text).toContain("3 compressed");
    expect(text).toContain("1 replaced");
    expect(text).toContain("2 trims");
  });
});
