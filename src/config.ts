import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

/**
 * Where the settings live.
 *
 * `~/.pi/agent` is Pi's own profile directory — the same place `settings.json`
 * and `extensions/` live. Putting the file there means one pi installation
 * keeps one set of image rules, whichever project it is pointed at, and it
 * survives the project directory being deleted.
 *
 * `PI_CODING_AGENT_DIR` is how Pi itself moves that directory (`--agent-dir`
 * sets it at startup), so it has to win here too — otherwise an extension
 * loaded from a moved profile would read its settings from a directory the
 * host never looks at. The name is Pi's own: `ENV_AGENT_DIR` in its config
 * module, templated from the app name.
 */
export function configPath(env: NodeJS.ProcessEnv = process.env): string {
  const agentDir =
    env.PI_CODING_AGENT_DIR?.trim() ||
    env.PI_AGENT_DIR?.trim() ||
    join(homedir(), ".pi", "agent");
  return join(resolve(agentDir), "image-guard.json");
}

export interface CompressSettings {
  enabled: boolean;
  /** Images above this size are re-encoded. */
  maxBytes: number;
  /** Longest edge after re-encoding. */
  maxEdge: number;
  quality: number;
  format: "webp" | "jpeg" | "png";
}

export interface BudgetSettings {
  enabled: boolean;
  /** Trim once image bytes in the request exceed this. */
  highBytes: number;
  /** Or once the image count exceeds this. */
  highCount: number;
  /** Where a trim lands, as a fraction of the high-water mark. */
  lowRatio: number;
}

export interface DataUrlSettings {
  enabled: boolean;
  /** Extract base64 data URLs longer than this into image parts. */
  minChars: number;
  /** At most this many per tool result. */
  maxPerTurn: number;
}

export interface ImageGuardConfig {
  enabled: boolean;
  compress: CompressSettings;
  budget: BudgetSettings;
  dataUrl: DataUrlSettings;
}

/**
 * 300 KB is where a tool result stops being a thumbnail and starts being a
 * screenshot. Below it the re-encode costs more (a decode, a resize, an
 * encode) than it saves in tokens, so the default leaves small images alone.
 */
export const DEFAULT_CONFIG: ImageGuardConfig = {
  enabled: true,
  compress: {
    enabled: true,
    maxBytes: 300 * 1024,
    maxEdge: 2000,
    quality: 90,
    format: "webp",
  },
  budget: {
    enabled: true,
    // 12 MB is roughly the point where a single request starts being refused
    // outright by the larger providers; staying under it keeps the failure
    // mode "a trim happened" instead of "the turn failed".
    highBytes: 12 * 1024 * 1024,
    highCount: 24,
    lowRatio: 0.5,
  },
  dataUrl: {
    enabled: true,
    minChars: 1024,
    maxPerTurn: 2,
  },
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const num = (value: unknown, fallback: number, min: number, max: number): number => {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
};

const bool = (value: unknown, fallback: boolean): boolean =>
  typeof value === "boolean" ? value : fallback;

/**
 * Merges a parsed file over the defaults.
 *
 * Written as a field-by-field merge rather than a spread because a config file
 * is hand-edited: one wrong type in `budget.highBytes` must not silently turn
 * the whole budget off, and an unknown key must not survive into a later save.
 * Every field is validated, and the default answers for anything missing.
 */
export function normalizeConfig(raw: unknown): ImageGuardConfig {
  if (!isRecord(raw)) return { ...DEFAULT_CONFIG };
  const compress = isRecord(raw.compress) ? raw.compress : {};
  const budget = isRecord(raw.budget) ? raw.budget : {};
  const dataUrl = isRecord(raw.dataUrl) ? raw.dataUrl : {};
  const format = compress.format;
  return {
    enabled: bool(raw.enabled, DEFAULT_CONFIG.enabled),
    compress: {
      enabled: bool(compress.enabled, DEFAULT_CONFIG.compress.enabled),
      maxBytes: num(compress.maxBytes, DEFAULT_CONFIG.compress.maxBytes, 1024, 64 * 1024 * 1024),
      maxEdge: num(compress.maxEdge, DEFAULT_CONFIG.compress.maxEdge, 64, 8192),
      quality: num(compress.quality, DEFAULT_CONFIG.compress.quality, 1, 100),
      format:
        format === "webp" || format === "jpeg" || format === "png"
          ? format
          : DEFAULT_CONFIG.compress.format,
    },
    budget: {
      enabled: bool(budget.enabled, DEFAULT_CONFIG.budget.enabled),
      highBytes: num(budget.highBytes, DEFAULT_CONFIG.budget.highBytes, 256 * 1024, 512 * 1024 * 1024),
      highCount: num(budget.highCount, DEFAULT_CONFIG.budget.highCount, 1, 1000),
      lowRatio: num(budget.lowRatio, DEFAULT_CONFIG.budget.lowRatio, 0.1, 0.9),
    },
    dataUrl: {
      enabled: bool(dataUrl.enabled, DEFAULT_CONFIG.dataUrl.enabled),
      minChars: num(dataUrl.minChars, DEFAULT_CONFIG.dataUrl.minChars, 64, 10 * 1024 * 1024),
      maxPerTurn: num(dataUrl.maxPerTurn, DEFAULT_CONFIG.dataUrl.maxPerTurn, 0, 20),
    },
  };
}

/**
 * Reads the config, falling back to defaults on anything unreadable.
 *
 * A broken config file must not take the session down: the extension exists to
 * keep a session alive, so "I cannot read my own settings" degrades to the
 * defaults rather than to an error the user has to debug mid-conversation.
 */
export function loadConfig(path = configPath()): ImageGuardConfig {
  try {
    return normalizeConfig(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

export function saveConfig(config: ImageGuardConfig, path = configPath()): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`, "utf8");
}
