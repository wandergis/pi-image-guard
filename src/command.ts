import {
  configPath,
  DEFAULT_CONFIG,
  saveConfig,
  type ImageGuardConfig,
} from "./config.js";

/**
 * What the extension remembers between turns, for `/imageguard status`.
 *
 * Runtime counters, not persisted: they describe this process, and a number
 * restored from disk would claim work that this run did not do.
 */
export interface GuardStats {
  compressed: number;
  replaced: number;
  extracted: number;
  bytesSaved: number;
  trims: number;
  trimDroppedImages: number;
  lastTrimAt?: number;
  codec: "photon" | "none" | "probing";
}

export const emptyStats = (): GuardStats => ({
  compressed: 0,
  replaced: 0,
  extracted: 0,
  bytesSaved: 0,
  trims: 0,
  trimDroppedImages: 0,
  codec: "probing",
});

export interface CommandResult {
  text: string;
  tone?: "info" | "warning" | "error";
  /** Set when the config changed and must be persisted. */
  dirty?: boolean;
}

const USAGE = `usage: /imageguard <command>

  status              current settings, image library, and this run's counters
  on | off            master switch
  compress on | off   re-encode images over the size cap
  width <px>          longest edge after re-encoding (default 2000)
  quality <1-100>     jpeg quality (default 90; webp re-encodes losslessly)
  format <fmt>        webp | jpeg | png (default webp)
  bytes <size>        size cap per image, e.g. 300kb or 1mb (default 300kb)
  count <n>           image count that triggers a trim (default 24)
  repair              re-check the transcript on the next request
  reset               restore every default`;

/**
 * Parses `300kb`, `1.5mb`, `300000` into bytes.
 *
 * Tool output and chat both talk in KB and MB; making the user type bytes
 * would be the kind of interface that gets a "why is this 12582912" reply.
 */
export function parseSize(raw: string): number | undefined {
  const match = raw.trim().toLowerCase().match(/^(\d+(?:\.\d+)?)\s*(b|kb|mb)?$/);
  if (!match) return undefined;
  const value = Number.parseFloat(match[1]!);
  if (!Number.isFinite(value) || value <= 0) return undefined;
  const unit = match[2] ?? "b";
  const scale = unit === "mb" ? 1024 * 1024 : unit === "kb" ? 1024 : 1;
  return Math.round(value * scale);
}

const humanBytes = (bytes: number): string => {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
};

/**
 * Runs one `/imageguard` command against the config in place.
 *
 * Returns text instead of printing: the caller owns the UI, and a function
 * that writes to a terminal cannot be tested. `dirty` is the caller's signal
 * to persist — a failed parse changes nothing, so nothing is written.
 */
export function runImageGuardCommand(
  args: string,
  config: ImageGuardConfig,
  stats: GuardStats,
): CommandResult {
  const [verb, ...rest] = args.trim().split(/\s+/).filter(Boolean);
  const value = rest[0]?.toLowerCase();

  switch ((verb ?? "").toLowerCase()) {
    case "":
    case "status":
      return { text: statusText(config, stats) };

    case "on":
      config.enabled = true;
      return { text: "image-guard enabled.", dirty: true, tone: "info" };

    case "off":
      config.enabled = false;
      return { text: "image-guard disabled.", dirty: true, tone: "info" };

    case "compress":
      if (value !== "on" && value !== "off") {
        return { text: "usage: /imageguard compress on|off", tone: "warning" };
      }
      config.compress.enabled = value === "on";
      return {
        text: `compression ${value === "on" ? "enabled" : "disabled"}.`,
        dirty: true,
      };

    case "width": {
      const px = Number.parseInt(rest[0] ?? "", 10);
      if (!Number.isFinite(px) || px < 64 || px > 8192) {
        return { text: "width must be between 64 and 8192 pixels.", tone: "warning" };
      }
      config.compress.maxEdge = px;
      return { text: `max edge is now ${px}px.`, dirty: true };
    }

    case "quality": {
      const q = Number.parseInt(rest[0] ?? "", 10);
      if (!Number.isFinite(q) || q < 1 || q > 100) {
        return { text: "quality must be between 1 and 100.", tone: "warning" };
      }
      config.compress.quality = q;
      return { text: `quality is now ${q}.`, dirty: true };
    }

    case "format":
      if (value !== "webp" && value !== "jpeg" && value !== "png") {
        return { text: "format must be webp, jpeg or png.", tone: "warning" };
      }
      config.compress.format = value;
      return { text: `re-encode format is now ${value}.`, dirty: true };

    case "bytes": {
      const size = parseSize(rest[0] ?? "");
      if (!size) {
        return { text: "bytes needs a size, e.g. 300kb or 1mb.", tone: "warning" };
      }
      config.compress.maxBytes = size;
      return { text: `size cap is now ${humanBytes(size)}.`, dirty: true };
    }

    case "count": {
      const n = Number.parseInt(rest[0] ?? "", 10);
      if (!Number.isFinite(n) || n < 1 || n > 1000) {
        return { text: "count must be between 1 and 1000.", tone: "warning" };
      }
      config.budget.highCount = n;
      return { text: `trim threshold is now ${n} images.`, dirty: true };
    }

    case "repair":
      // The next request re-validates every image in the transcript, not just
      // new ones. Used after an older session was poisoned by a bad file that
      // this extension was not yet installed to catch.
      return { text: "the next request will re-check every image in the transcript." };

    case "reset":
      Object.assign(config, structuredClone(DEFAULT_CONFIG));
      return { text: "every setting restored to its default.", dirty: true };

    default:
      return { text: `${USAGE}`, tone: "warning" };
  }
}

/**
 * Says what the format actually does, because `q90` next to `webp` would be a
 * lie: Photon's WebP encoder is lossless and never reads the quality setting.
 */
function formatLabel(compress: ImageGuardConfig["compress"]): string {
  return compress.format === "jpeg" ? `jpeg q${compress.quality}` : compress.format;
}

export function statusText(config: ImageGuardConfig, stats: GuardStats): string {
  const lines = [
    `image-guard ${config.enabled ? "on" : "off"}  ·  image library: ${stats.codec}`,
    "",
    `compress   ${config.compress.enabled ? "on" : "off"}  ·  over ${humanBytes(config.compress.maxBytes)} → ` +
      `${config.compress.maxEdge}px ${formatLabel(config.compress)}`,
    `budget     ${config.budget.enabled ? "on" : "off"}  ·  trim past ` +
      `${humanBytes(config.budget.highBytes)} or ${config.budget.highCount} images`,
    `data urls  ${config.dataUrl.enabled ? "on" : "off"}  ·  over ${config.dataUrl.minChars} chars, ` +
      `${config.dataUrl.maxPerTurn} per result`,
    "",
    `this run   ${stats.compressed} compressed · ${stats.replaced} replaced · ` +
      `${stats.extracted} extracted · ${stats.trims} trims (${stats.trimDroppedImages} images)`,
  ];
  if (stats.bytesSaved > 0) lines.push(`saved      ${humanBytes(stats.bytesSaved)}`);
  lines.push("", `config     ${configPath()}`);
  return lines.join("\n");
}

/** Writes the config back when a command changed it. */
export function persistIfDirty(
  result: CommandResult,
  config: ImageGuardConfig,
  path?: string,
): void {
  if (!result.dirty) return;
  saveConfig(config, path);
}
