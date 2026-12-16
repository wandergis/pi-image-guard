import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  configPath,
  DEFAULT_CONFIG,
  loadConfig,
  normalizeConfig,
  saveConfig,
} from "../src/config.js";

describe("normalizeConfig", () => {
  it("returns the defaults for anything that is not an object", () => {
    expect(normalizeConfig(null)).toEqual(DEFAULT_CONFIG);
    expect(normalizeConfig("nope")).toEqual(DEFAULT_CONFIG);
    expect(normalizeConfig([])).toEqual(DEFAULT_CONFIG);
  });

  it("keeps the defaults for fields the file omits", () => {
    const result = normalizeConfig({ compress: { maxEdge: 1200 } });
    expect(result.compress.maxEdge).toBe(1200);
    expect(result.compress.quality).toBe(DEFAULT_CONFIG.compress.quality);
    expect(result.budget.highBytes).toBe(DEFAULT_CONFIG.budget.highBytes);
  });

  /*
   * A hand-edited file is the normal case here, so one wrong type must not
   * take out the neighbouring settings. That is why this is a field-by-field
   * merge rather than an object spread.
   */
  it("falls back per field when a value has the wrong type", () => {
    const result = normalizeConfig({
      enabled: "yes",
      compress: { maxBytes: "big", quality: 120 },
    });
    expect(result.enabled).toBe(DEFAULT_CONFIG.enabled);
    expect(result.compress.maxBytes).toBe(DEFAULT_CONFIG.compress.maxBytes);
    // Out of range, clamped rather than rejected.
    expect(result.compress.quality).toBe(100);
  });

  it("rejects an unknown format instead of trusting it", () => {
    expect(normalizeConfig({ compress: { format: "avif" } }).compress.format).toBe("webp");
    expect(normalizeConfig({ compress: { format: "jpeg" } }).compress.format).toBe("jpeg");
  });

  it("clamps the low-water ratio into a usable band", () => {
    expect(normalizeConfig({ budget: { lowRatio: 0.99 } }).budget.lowRatio).toBe(0.9);
    expect(normalizeConfig({ budget: { lowRatio: 0 } }).budget.lowRatio).toBe(0.1);
  });

  it("drops unknown keys rather than carrying them forward", () => {
    const result = normalizeConfig({ leftover: "x", compress: { mystery: 1 } });
    expect(Object.keys(result)).not.toContain("leftover");
    expect(Object.keys(result.compress)).not.toContain("mystery");
  });
});

describe("config file", () => {
  it("still honours the private override when Pi's variable is absent", () => {
    expect(configPath({ PI_AGENT_DIR: "/tmp/agent" } as NodeJS.ProcessEnv)).toBe(
      "/tmp/agent/image-guard.json",
    );
  });

  /*
   * Pi's own variable is the one the host actually sets (`--agent-dir` writes
   * it at startup). Reading only our private one meant a moved profile loaded
   * the extension but left its settings in ~/.pi/agent, where nothing looks.
   */
  it("prefers Pi's own agent-dir variable", () => {
    expect(
      configPath({ PI_CODING_AGENT_DIR: "/tmp/pi", PI_AGENT_DIR: "/tmp/mine" } as NodeJS.ProcessEnv),
    ).toBe("/tmp/pi/image-guard.json");
  });

  it("falls back to ~/.pi/agent", () => {
    expect(configPath({} as NodeJS.ProcessEnv)).toContain(join(".pi", "agent", "image-guard.json"));
  });

  it("round-trips through save and load", () => {
    const dir = mkdtempSync(join(tmpdir(), "image-guard-"));
    const path = join(dir, "image-guard.json");
    const config = { ...structuredClone(DEFAULT_CONFIG), enabled: false };
    saveConfig(config, path);
    expect(loadConfig(path)).toEqual(config);
  });

  /*
   * The extension exists to keep a session alive. A config it cannot parse must
   * degrade to defaults, not to an error the user has to debug mid-conversation.
   */
  it("returns defaults for a corrupt file", () => {
    const dir = mkdtempSync(join(tmpdir(), "image-guard-"));
    const path = join(dir, "image-guard.json");
    writeFileSync(path, "{ not json");
    expect(loadConfig(path)).toEqual(DEFAULT_CONFIG);
  });

  it("returns defaults for a missing file", () => {
    expect(loadConfig(join(tmpdir(), "does-not-exist", "image-guard.json"))).toEqual(DEFAULT_CONFIG);
  });
});
