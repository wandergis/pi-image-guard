import type { ImageGuardConfig } from "./config.js";
import { extractDataUrls } from "./dataurl.js";
import { codec as defaultCodec, type Codec, type ImagePayload } from "./image.js";

export type Block =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | { type: string; [key: string]: unknown };

export interface GuardOutcome {
  content: Block[];
  /** How many images were re-encoded. */
  compressed: number;
  /** How many images could not be decoded and were replaced by text. */
  replaced: number;
  /** How many data URLs became attachments. */
  extracted: number;
  bytesBefore: number;
  bytesAfter: number;
}

/** Tools whose images the guard must not touch, and why. */
const SKIP_TOOLS = new Set(["read"]);

/**
 * Rewrites one tool result so the next request is not carrying a bomb.
 *
 * Three separate repairs, in an order that matters:
 *
 * 1. **Data URLs first.** They are text now, and the replacement adds an image
 *    block — which the later steps then size-check like any other image. The
 *    other order would leave the extracted image unchecked.
 * 2. **Decode every image.** Not just the big ones: a 4 KB truncated JPEG is
 *    exactly the kind of file that gets a 502 and then poisons every later
 *    turn. Size is not a proxy for validity.
 * 3. **Re-encode the ones over the cap.** A valid image that is merely large
 *    is a size problem, not a correctness problem — it gets shrunk rather than
 *    thrown away.
 *
 * A `read` result is returned untouched: Pi's own `images.autoResize` already
 * owns it, and two resize passes would re-encode the same bytes twice.
 */
export async function guardToolResult(
  toolName: string,
  content: Block[],
  config: ImageGuardConfig,
  options: { codec?: Codec } = {},
): Promise<GuardOutcome | undefined> {
  if (!config.enabled) return undefined;
  if (SKIP_TOOLS.has(toolName)) return undefined;

  const codec = options.codec ?? (await defaultCodec());
  const out: Block[] = [];
  let compressed = 0;
  let replaced = 0;
  let extracted = 0;
  let bytesBefore = 0;
  let bytesAfter = 0;
  let changed = false;

  const accept = (settled: Settled) => {
    out.push(settled.block);
    bytesBefore += settled.before;
    bytesAfter += settled.after;
    if (settled.compressed) compressed += 1;
    if (settled.replaced) replaced += 1;
    if (settled.compressed || settled.replaced) changed = true;
  };

  for (const block of content) {
    if (block.type === "text" && typeof block.text === "string") {
      const result = extractDataUrls(block.text, config.dataUrl);
      if (result.images.length === 0) {
        out.push(block);
        continue;
      }
      changed = true;
      extracted += result.images.length;
      out.push({ type: "text", text: result.text });
      // The extracted payloads go through the same pipeline as images that
      // arrived as blocks — they are the same risk in a different wrapper.
      for (const image of result.images) {
        accept(await settleImage({ data: image.data, mimeType: image.mimeType }, codec, config));
      }
      continue;
    }

    if (block.type === "image" && typeof block.data === "string") {
      // The catch-all member of `Block` types every field as `unknown`, so the
      // mimeType has to be narrowed before it can become a string again.
      const mimeType =
        typeof (block as { mimeType?: unknown }).mimeType === "string"
          ? (block as { mimeType: string }).mimeType
          : "application/octet-stream";
      accept(await settleImage({ data: block.data, mimeType }, codec, config));
      continue;
    }

    out.push(block);
  }

  if (!changed) return undefined;
  return { content: out, compressed, replaced, extracted, bytesBefore, bytesAfter };
}

type Settled = {
  block: Block;
  /** Bytes the original image occupied. */
  before: number;
  /** Bytes the replacement occupies — the same number when it was kept. */
  after: number;
  compressed: boolean;
  replaced: boolean;
};

/**
 * Decides what a single image should become.
 *
 * Returns the original block when nothing is wrong with it — a value, not a
 * flag, so the caller cannot accidentally drop an image it decided to keep.
 * The byte count comes back alongside so the caller totals what actually
 * survived rather than reconciling deltas.
 */
async function settleImage(
  image: ImagePayload,
  codec: Codec,
  config: ImageGuardConfig,
): Promise<Settled> {
  const bytes = Buffer.from(image.data, "base64");
  const before = bytes.byteLength;
  const keep = (): Settled => ({
    block: { type: "image", data: image.data, mimeType: image.mimeType },
    before,
    after: before,
    compressed: false,
    replaced: false,
  });

  if (!config.compress.enabled) return keep();

  const verified = await codec.verify(bytes);
  if (!verified.ok) {
    // Undecodable. Replacing it with a line of text is the only way to keep
    // the session usable: leaving it means every later request resends a file
    // the provider will reject, and the conversation never recovers.
    const text = placeholderText(image.mimeType, before, verified.reason);
    return {
      block: { type: "text", text },
      before,
      after: Buffer.byteLength(text, "utf8"),
      compressed: false,
      replaced: true,
    };
  }

  if (before <= config.compress.maxBytes) return keep();

  const result = await codec.compress(bytes, config.compress);
  if (!result.ok || !result.image) {
    // Compression is an optimisation; failing it must not cost the image. A
    // valid-but-large image is still readable, and the budget trim is the
    // layer that handles total size.
    return keep();
  }

  const after = Buffer.from(result.image.data, "base64").byteLength;
  return {
    block: { type: "image", data: result.image.data, mimeType: result.image.mimeType },
    before,
    after,
    compressed: true,
    replaced: false,
  };
}

/**
 * The text that takes an unreadable image's place.
 *
 * It says what was there and why it is gone, because the model has to decide
 * whether to re-fetch it. A bare "[image removed]" leaves it guessing whether
 * the picture was never produced or merely dropped.
 */
export function placeholderText(mimeType: string, bytes: number, reason?: string): string {
  // Rounding to KB first turns a 200-byte remnant into "0 KB", which reads
  // like a bug in the guard rather than a fact about the file.
  const size =
    bytes >= 1024 * 1024
      ? `${(bytes / 1024 / 1024).toFixed(1)} MB`
      : bytes >= 1024
        ? `${Math.round(bytes / 1024)} KB`
        : `${bytes} B`;
  const why = reason ? `: ${reason.slice(0, 160)}` : "";
  return `[image removed by image-guard — could not decode ${mimeType}, ${size}${why}. Ask the tool to produce it again if you need it.]`;
}
