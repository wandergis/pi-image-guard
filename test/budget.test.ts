import { describe, expect, it } from "vitest";

import {
  imageSlots,
  overBudget,
  totalImages,
  trimToBudget,
  type BudgetMessage,
} from "../src/budget.js";
import { DEFAULT_CONFIG, type BudgetSettings } from "../src/config.js";

/**
 * `bytes` of decoded image data, encoded as base64.
 *
 * Real base64 rather than a placeholder so `base64ByteLength` is exercised on
 * the same shape the guard sees at runtime — a fake string with the right
 * length would test the arithmetic against itself.
 */
const imageOfBytes = (bytes: number): string =>
  Buffer.alloc(bytes, 7).toString("base64");

const imageBlock = (bytes: number) => ({
  type: "image",
  data: imageOfBytes(bytes),
  mimeType: "image/png",
});

const textBlock = (text: string) => ({ type: "text", text });

const settings = (patch: Partial<BudgetSettings> = {}): BudgetSettings => ({
  ...DEFAULT_CONFIG.budget,
  highBytes: 1000,
  highCount: 10,
  lowRatio: 0.5,
  ...patch,
});

const conversation = (counts: number[]): BudgetMessage[] =>
  counts.map((bytes, index) => ({
    role: index % 2 === 0 ? "user" : "tool",
    content: [textBlock(`step ${index}`), imageBlock(bytes)],
  }));

describe("image accounting", () => {
  it("counts decoded bytes, not base64 characters", () => {
    const messages = [{ role: "user", content: [imageBlock(300)] }];
    const { count, bytes } = totalImages(messages);
    expect(count).toBe(1);
    // base64 inflates by 4/3; a reader that reported the string length would
    // trim at the wrong point by a third.
    expect(bytes).toBe(300);
  });

  it("numbers an image by its message and its position in that message", () => {
    const slots = imageSlots([
      { role: "user", content: [textBlock("a"), imageBlock(10), imageBlock(20)] },
      { role: "user", content: [imageBlock(30)] },
    ]);
    expect(slots.map((slot) => [slot.message, slot.block, slot.bytes])).toEqual([
      [0, 1, 10],
      [0, 2, 20],
      [1, 0, 30],
    ]);
  });
});

describe("overBudget", () => {
  it("is false below both marks", () => {
    expect(overBudget(conversation([100, 100]), settings())).toBe(false);
  });

  it("trips on bytes alone", () => {
    expect(overBudget(conversation([600, 600]), settings())).toBe(true);
  });

  it("trips on count alone", () => {
    // Each image is tiny; only the number of them is over the line.
    expect(overBudget(conversation(Array.from({ length: 11 }, () => 1)), settings())).toBe(true);
  });

  it("respects the master switch", () => {
    expect(overBudget(conversation([600, 600]), settings({ enabled: false }))).toBe(false);
  });
});

describe("trimToBudget", () => {
  it("leaves an under-budget request completely alone", () => {
    const messages = conversation([100, 100]);
    const outcome = trimToBudget(messages, settings());
    expect(outcome.messages).toBeUndefined();
    expect(outcome.droppedImages).toBe(0);
  });

  /*
   * The whole point of the low-water mark: one trim should buy several turns
   * of headroom. Landing exactly on the high mark would mean the very next
   * message with an image triggers another trim and moves the boundary again.
   */
  it("trims below the low-water mark, not down to the high one", () => {
    const messages = conversation([250, 250, 250, 250, 250]);
    const outcome = trimToBudget(messages, settings({ highBytes: 1000, lowRatio: 0.5 }));
    expect(outcome.keptBytes).toBeLessThanOrEqual(500);
    expect(outcome.keptImages).toBeLessThanOrEqual(5);
  });

  it("keeps the newest images and drops the oldest", () => {
    const messages = conversation([250, 250, 250, 250, 250]);
    const outcome = trimToBudget(messages, settings({ highBytes: 1000, lowRatio: 0.5 }));
    const kept = imageSlots(outcome.messages ?? []).map((slot) => slot.message);
    expect(kept.length).toBeGreaterThan(0);
    // Only the tail survives.
    expect(Math.min(...kept)).toBeGreaterThan(0);
    expect(Math.max(...kept)).toBe(messages.length - 1);
  });

  it("keeps the text of a message whose image it drops", () => {
    const messages = conversation([600, 600]);
    const outcome = trimToBudget(messages, settings({ highBytes: 1000, lowRatio: 0.5 }));
    const first = outcome.messages?.[0];
    expect(first).toBeDefined();
    expect(Array.isArray(first!.content)).toBe(true);
    const blocks = first!.content as { type: string }[];
    expect(blocks.some((block) => block.type === "text")).toBe(true);
  });

  it("drops a message that was only an image", () => {
    const messages: BudgetMessage[] = [
      { role: "user", content: [imageBlock(600)] },
      { role: "user", content: [textBlock("keep"), imageBlock(600)] },
      { role: "user", content: [textBlock("tail"), imageBlock(100)] },
    ];
    const outcome = trimToBudget(messages, settings({ highBytes: 1000, lowRatio: 0.5 }));
    // An empty content array is rejected by some providers, so the whole
    // message has to go rather than be emptied.
    for (const message of outcome.messages ?? []) {
      expect(Array.isArray(message.content) && message.content.length > 0).toBe(true);
    }
  });

  /*
   * Acceptance criterion: "连续多轮裁剪结果前缀稳定、不逐轮移动".
   *
   * Feeding the output back in must not move the boundary backwards. If the
   * trim were a sliding window, this second pass would drop more even though
   * nothing was added — and the prompt cache would be invalidated every turn.
   */
  it("is stable when its own output is trimmed again", () => {
    const messages = conversation([250, 250, 250, 250, 250]);
    const config = settings({ highBytes: 1000, lowRatio: 0.5 });
    const first = trimToBudget(messages, config);
    expect(first.messages).toBeDefined();

    const second = trimToBudget(first.messages!, config);
    // Already under budget: the second pass changes nothing at all.
    expect(second.messages).toBeUndefined();
    expect(second.keptImages).toBe(first.keptImages);
  });

  it("only ever drops more when history grows", () => {
    const config = settings({ highBytes: 1000, lowRatio: 0.5 });
    const messages = conversation([250, 250, 250, 250, 250]);
    const first = trimToBudget(messages, config);

    // Two more screenshots arrive.
    const grown: BudgetMessage[] = [
      ...(first.messages ?? messages),
      { role: "user", content: [textBlock("more"), imageBlock(400)] },
      { role: "user", content: [textBlock("more"), imageBlock(400)] },
    ];
    const second = trimToBudget(grown, config);
    if (second.messages) {
      expect(second.keptImages).toBeLessThanOrEqual(first.keptImages + 2);
    }
  });

  it("does nothing at all when disabled", () => {
    const messages = conversation([600, 600]);
    const outcome = trimToBudget(messages, settings({ enabled: false }));
    expect(outcome.messages).toBeUndefined();
  });

  it("survives a transcript with no images", () => {
    const messages: BudgetMessage[] = [{ role: "user", content: [textBlock("hello")] }];
    expect(trimToBudget(messages, settings()).messages).toBeUndefined();
  });

  it("survives messages with string content", () => {
    const messages: BudgetMessage[] = [{ role: "user", content: "just text" }];
    expect(trimToBudget(messages, settings()).messages).toBeUndefined();
  });
});
