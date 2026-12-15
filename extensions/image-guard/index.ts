import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { loadConfig, configPath, type ImageGuardConfig } from "../../src/config.js";
import { codec } from "../../src/image.js";
import { guardToolResult, placeholderText, type Block } from "../../src/guard.js";
import { imageSlots, trimToBudget, totalImages } from "../../src/budget.js";
import {
  emptyStats,
  persistIfDirty,
  runImageGuardCommand,
  type GuardStats,
} from "../../src/command.js";

/**
 * image-guard: keeps images from eating the context window.
 *
 * Four failure modes, three hooks:
 *
 *   tool_result   an external tool returned a 3 MB PNG, or an undecodable one
 *   message_end   the user pasted an image that cannot be decoded
 *   context       history has accumulated more image bytes than the provider accepts
 *
 * The budget hook is the only one that fires on every request, so it is the
 * one that must not do real work when nothing is over budget — see `budget.ts`
 * for why its answer has to be a suffix rather than a window.
 *
 * Nothing here throws out of a handler. A guard that can itself fail a turn is
 * worse than no guard: the failure it exists to prevent is a session that
 * cannot continue.
 */
export default async function imageGuard(pi: ExtensionAPI): Promise<void> {
  const config: ImageGuardConfig = loadConfig();
  const stats: GuardStats = emptyStats();

  // Resolve the image library now rather than in the first `tool_result`, where
  // the decode would land between the tool finishing and the model continuing.
  void codec().then((resolved) => {
    stats.codec = resolved.name;
  });

  /**
   * Re-checks the whole transcript on the next request.
   *
   * Set by `/imageguard repair`, and harmless to leave off: the same work
   * happens for new results either way. This exists for a session that was
   * already carrying a corrupt image when the extension was installed — the
   * damage predates the guard, so no amount of watching new results fixes it.
   */
  let repairRequested = false;

  pi.on("session_start", async (event) => {
    if (event.reason === "reload") return;
    // Warm the codec so the first real image does not pay for the dynamic
    // import and the native binding's first-call initialisation.
    void codec().then((resolved) => {
      stats.codec = resolved.name;
    });
  });

  pi.on("tool_result", async (event) => {
    try {
      const outcome = await guardToolResult(
        event.toolName,
        event.content as Block[],
        config,
      );
      if (!outcome) return;
      stats.compressed += outcome.compressed;
      stats.replaced += outcome.replaced;
      stats.extracted += outcome.extracted;
      stats.bytesSaved += Math.max(0, outcome.bytesBefore - outcome.bytesAfter);
      // `Block` is structural so the pure code can be tested without Pi's
      // types; the cast is the boundary where that shape becomes Pi's.
      return { content: outcome.content as typeof event.content };
    } catch (error) {
      // Leaving the result untouched is the correct failure: the model gets an
      // oversized image, which the budget hook can still trim later, instead
      // of a tool result that vanished.
      console.warn("[image-guard] tool_result handler failed", error);
      return;
    }
  });

  /**
   * Validates images the user attached.
   *
   * Only `user` messages: assistant output contains no images, and tool
   * results were already handled at `tool_result` — re-checking them here
   * would decode the same bytes twice per turn.
   *
   * No compression: Pi's own `images.autoResize` already caps pasted images,
   * and re-encoding them again would be a second pass over the same pixels.
   * A corrupt paste, though, has to go: it poisons every later request.
   */
  pi.on("message_end", async (event) => {
    try {
      const message = event.message as { role?: string; content?: unknown };
      if (message.role !== "user" || !Array.isArray(message.content)) return;

      const blocks = message.content as Block[];
      const images = blocks.filter(
        (block) => block.type === "image" && typeof (block as { data?: unknown }).data === "string",
      );
      if (images.length === 0) return;

      const resolved = await codec();
      if (resolved.name === "none") return;

      const kept: Block[] = [];
      let replaced = 0;
      for (const block of blocks) {
        if (block.type !== "image" || typeof (block as { data?: unknown }).data !== "string") {
          kept.push(block);
          continue;
        }
        const image = block as { data: string; mimeType?: string };
        const bytes = Buffer.from(image.data, "base64");
        const verified = await resolved.verify(bytes);
        if (verified.ok) {
          kept.push(block);
          continue;
        }
        replaced += 1;
        kept.push({
          type: "text",
          text: placeholderText(image.mimeType ?? "unknown", bytes.byteLength, verified.reason),
        });
      }

      if (replaced === 0) return;
      stats.replaced += replaced;
      return { message: { ...(event.message as object), content: kept } as typeof event.message };
    } catch (error) {
      console.warn("[image-guard] message_end handler failed", error);
      return;
    }
  });

  /**
   * Trims history against the image budget.
   *
   * `trimToBudget` returns replacement messages or nothing; returning nothing
   * is what tells Pi to leave the request alone, so an under-budget request
   * costs one pass over the block lengths and no allocation.
   */
  pi.on("context", async (event) => {
    try {
      // Same structural boundary as `tool_result`: these helpers move messages,
      // they do not own Pi's message type.
      type Messages = typeof event.messages;
      const messages = event.messages as unknown as Parameters<typeof trimToBudget>[0];

      if (repairRequested) {
        repairRequested = false;
        const repaired = await repairTranscript(messages, stats);
        if (repaired) return { messages: repaired as unknown as Messages };
      }

      const outcome = trimToBudget(messages, config.budget);
      if (!outcome.messages) return;
      stats.trims += 1;
      stats.trimDroppedImages += outcome.droppedImages;
      stats.lastTrimAt = Date.now();
      return { messages: outcome.messages as unknown as Messages };
    } catch (error) {
      console.warn("[image-guard] context handler failed", error);
      return;
    }
  });

  pi.registerCommand("imageguard", {
    description: "Inspect and tune image compression and the context image budget.",
    handler: async (args, ctx) => {
      if (args.trim().toLowerCase() === "repair") repairRequested = true;
      const result = runImageGuardCommand(args, config, stats);
      persistIfDirty(result, config);
      ctx.ui.notify(result.text, result.tone ?? "info");
    },
  });

  // A config file edited by hand while the session runs should take effect
  // without a restart; `configPath()` is only read here so a missing file
  // directory is reported once, in the status line, instead of throwing.
  void configPath();
}

/**
 * Re-validates every image in the transcript and replaces the undecodable ones.
 *
 * Walks from the oldest message forward and keeps going on the first failure:
 * a transcript may hold several bad files, and stopping at one would leave the
 * rest to poison the request again.
 */
async function repairTranscript(
  messages: Parameters<typeof trimToBudget>[0],
  stats: GuardStats,
): Promise<Parameters<typeof trimToBudget>[0] | undefined> {
  const resolved = await codec();
  if (resolved.name === "none") return undefined;

  const slots = imageSlots(messages);
  if (slots.length === 0) return undefined;

  /*
   * Copy the outer array and each message whose image gets replaced, so the
   * caller's transcript is never mutated in place. Pi compares the returned
   * array against the one it passed in; an in-place edit would look like "no
   * change" and the repair would be silently dropped.
   */
  const next = [...messages];
  const cloned = new Set<number>();
  let replaced = 0;

  // Sequential on purpose: decoding a dozen images in parallel would allocate
  // their pixel buffers at once, which is the memory spike this extension
  // exists to avoid.
  for (const slot of slots) {
    if (!cloned.has(slot.message)) {
      const source = next[slot.message] as { content?: unknown };
      if (!Array.isArray(source.content)) continue;
      next[slot.message] = { ...source, content: [...source.content] } as (typeof next)[number];
      cloned.add(slot.message);
    }
    const message = next[slot.message] as { content: unknown[] };
    const block = message.content[slot.block] as { type?: string; data?: string; mimeType?: string };
    if (!block || block.type !== "image" || typeof block.data !== "string") continue;

    const bytes = Buffer.from(block.data, "base64");
    const verified = await resolved.verify(bytes);
    if (verified.ok) continue;
    message.content[slot.block] = {
      type: "text",
      text: placeholderText(block.mimeType ?? "unknown", bytes.byteLength, verified.reason),
    };
    replaced += 1;
  }

  if (replaced === 0) return undefined;
  stats.replaced += replaced;
  return next;
}
