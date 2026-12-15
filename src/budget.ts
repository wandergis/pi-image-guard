import type { BudgetSettings } from "./config.js";
import { base64ByteLength } from "./image.js";

/**
 * The slice of a message this module needs.
 *
 * Deliberately structural: the trimming rule is about blocks and sizes, and
 * binding it to Pi's own message types would mean every unit test constructs a
 * full `AgentMessage` to ask one question about arithmetic.
 */
export interface BudgetBlock {
  type: string;
  data?: string;
  mimeType?: string;
  text?: string;
}

export interface BudgetMessage {
  role?: string;
  content?: unknown;
}

export interface TrimOutcome {
  /** Replacement messages, or `undefined` when nothing was removed. */
  messages?: BudgetMessage[];
  droppedImages: number;
  droppedBytes: number;
  /** Images left after the trim. */
  keptImages: number;
  keptBytes: number;
}

export interface ImageSlot {
  message: number;
  block: number;
  bytes: number;
}

const isBlockArray = (content: unknown): content is BudgetBlock[] => Array.isArray(content);

/** Every image in the transcript, in reading order. */
export function imageSlots(messages: readonly BudgetMessage[]): ImageSlot[] {
  const slots: ImageSlot[] = [];
  messages.forEach((message, messageIndex) => {
    if (!isBlockArray(message.content)) return;
    message.content.forEach((block, blockIndex) => {
      if (!block || block.type !== "image" || typeof block.data !== "string") return;
      slots.push({ message: messageIndex, block: blockIndex, bytes: base64ByteLength(block.data) });
    });
  });
  return slots;
}

export function totalImages(messages: readonly BudgetMessage[]): { count: number; bytes: number } {
  let count = 0;
  let bytes = 0;
  for (const slot of imageSlots(messages)) {
    count += 1;
    bytes += slot.bytes;
  }
  return { count, bytes };
}

/**
 * Whether the request is over budget at all.
 *
 * Both axes, because they fail differently: a hundred thumbnails blow the
 * provider's per-request image count, while ten 3 MB screenshots blow its body
 * size limit. Either one alone leaves a way to still fail.
 */
export function overBudget(messages: readonly BudgetMessage[], settings: BudgetSettings): boolean {
  if (!settings.enabled) return false;
  const { count, bytes } = totalImages(messages);
  return bytes > settings.highBytes || count > settings.highCount;
}

/**
 * Drops images until both totals are under the low-water mark.
 *
 * ## Why this is a suffix, not a sliding window
 *
 * Prompt caching keys on a prefix: whatever the provider has already seen and
 * charged for stays cheap as long as the tokens before the change point are
 * identical. A sliding window ("keep the newest N images") moves that change
 * point every single turn — one image in, one image out, and the cached prefix
 * shrinks to nothing.
 *
 * So the rule here is positional: walk from the newest message backwards, keep
 * images while the running totals fit, and drop **every** image older than
 * that boundary — not just enough to get under the high mark. Dropping down to
 * the low mark in one pass is what makes the next few turns free of trimming;
 * stopping at the high mark would trim again next turn and move the boundary
 * again.
 *
 * The boundary therefore only ever moves forward (towards newer messages) as
 * history grows, which is what keeps the prefix stable across turns.
 *
 * Images inside a message are dropped individually; the message's text stays.
 * A tool result that said "rendered map.png" is still worth its tokens after
 * the picture is gone.
 */
export function trimToBudget(
  messages: readonly BudgetMessage[],
  settings: BudgetSettings,
): TrimOutcome {
  const slots = imageSlots(messages);
  const totalBytes = slots.reduce((sum, slot) => sum + slot.bytes, 0);
  const totalCount = slots.length;
  if (!settings.enabled || !overBudget(messages, settings)) {
    return { droppedImages: 0, droppedBytes: 0, keptImages: totalCount, keptBytes: totalBytes };
  }

  // Land under the low-water mark, not just the high one.
  const targetBytes = Math.floor(settings.highBytes * settings.lowRatio);
  const targetCount = Math.max(0, Math.floor(settings.highCount * settings.lowRatio));

  // Everything after `cut` is kept; at and before it, images go.
  let runningBytes = 0;
  let runningCount = 0;
  let cut = 0;
  for (let index = slots.length - 1; index >= 0; index -= 1) {
    const slot = slots[index]!;
    const nextBytes = runningBytes + slot.bytes;
    const nextCount = runningCount + 1;
    if (nextBytes > targetBytes || nextCount > targetCount) {
      cut = index + 1;
      break;
    }
    runningBytes = nextBytes;
    runningCount = nextCount;
    cut = index;
  }

  const drop = new Set(slots.slice(0, cut).map((slot) => `${slot.message}:${slot.block}`));
  if (drop.size === 0) {
    return { droppedImages: 0, droppedBytes: 0, keptImages: totalCount, keptBytes: totalBytes };
  }

  const droppedBytes = slots.slice(0, cut).reduce((sum, slot) => sum + slot.bytes, 0);
  const next: BudgetMessage[] = [];
  messages.forEach((message, messageIndex) => {
    if (!isBlockArray(message.content)) {
      next.push(message);
      return;
    }
    const kept = message.content.filter(
      (block, blockIndex) => !drop.has(`${messageIndex}:${blockIndex}`),
    );
    // A message whose only content was the image it just lost is an empty
    // shell — and some providers reject an empty content array outright.
    if (kept.length === 0) return;
    next.push({ ...message, content: kept });
  });

  return {
    messages: next,
    droppedImages: drop.size,
    droppedBytes,
    keptImages: totalCount - drop.size,
    keptBytes: totalBytes - droppedBytes,
  };
}
