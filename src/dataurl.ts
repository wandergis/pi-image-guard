import type { DataUrlSettings } from "./config.js";

export interface ExtractedImage {
  mimeType: string;
  data: string;
  /** Characters the data URL occupied in the original text. */
  chars: number;
}

export interface ExtractOutcome {
  /** Rewritten text, with the extracted URLs replaced by a marker. */
  text: string;
  images: ExtractedImage[];
}

/**
 * `data:<mime>;base64,<payload>` with a bounded payload length.
 *
 * The `{1024,}` floor is the caller's `minChars` folded into the pattern: a
 * shorter match is not worth extracting, and leaving it in the text keeps the
 * regex from touching small inline icons. The greedy body is safe because the
 * base64 alphabet is exactly the character class — the match ends at the first
 * character that cannot be base64, not at a lookahead.
 */
const DATA_URL = /data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=]{1024,})/gi;

/**
 * Pulls large inline data URLs out of text and returns them as image parts.
 *
 * ## Why this exists
 *
 * A tool result that contains `data:image/png;base64,…` is, to the model, a
 * wall of text. Nothing tells it that the wall is an image, so when a later
 * step needs that image it copies the characters — and a 19 KB base64 string
 * copied by an LLM loses characters. The result is a corrupt image that the
 * provider rejects, and once it is in history every subsequent turn resends
 * it.
 *
 * Turning the URL into a real image block removes the opportunity: the model
 * sees an attachment it cannot retype, not text it can mistype.
 *
 * The cap is per call, not per session: one tool result that pastes forty
 * screenshots should not add forty image parts to the next request. The rest
 * stay as text, unmodified — a partial extraction is still better than none,
 * and truncating them would destroy the data.
 */
export function extractDataUrls(text: string, settings: DataUrlSettings): ExtractOutcome {
  if (!settings.enabled || settings.maxPerTurn <= 0) return { text, images: [] };

  const images: ExtractedImage[] = [];
  let budget = settings.maxPerTurn;

  const rewritten = text.replace(DATA_URL, (match, mimeType: string, data: string) => {
    if (budget <= 0) return match;
    if (data.length < settings.minChars) return match;
    budget -= 1;
    images.push({ mimeType, data, chars: match.length });
    return `[image-guard: ${mimeType} extracted as an attachment, ${data.length} base64 chars]`;
  });

  return { text: rewritten, images };
}

/** True when the text holds at least one data URL long enough to matter. */
export function hasLargeDataUrl(text: string, settings: DataUrlSettings): boolean {
  if (!settings.enabled || settings.maxPerTurn <= 0) return false;
  DATA_URL.lastIndex = 0;
  const match = DATA_URL.exec(text);
  return Boolean(match && match[2] && match[2].length >= settings.minChars);
}
