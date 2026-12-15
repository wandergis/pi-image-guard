import type { CompressSettings } from "./config.js";
import { readDimensions } from "./dimensions.js";

/**
 * One image's bytes, as a block the extension hands back to Pi.
 *
 * `data` stays base64 because that is what Pi's image blocks carry; converting
 * to a Buffer and back on every boundary would just copy the same megabytes
 * twice.
 */
export interface ImagePayload {
  data: string;
  mimeType: string;
}

export interface DecodedImage {
  width: number;
  height: number;
  /** Bytes of the encoded image, not of its pixels. */
  bytes: number;
  mimeType: string;
}

export interface VerifyResult {
  ok: boolean;
  /** Why it failed, phrased for a log line rather than a stack trace. */
  reason?: string;
  info?: DecodedImage;
}

export interface CompressResult {
  ok: boolean;
  image?: ImagePayload;
  reason?: string;
  before?: number;
  after?: number;
}

/**
 * The image library, resolved once.
 *
 * Photon is the engine Pi itself uses for `images.autoResize`, so an image
 * this extension re-encodes looks the way Pi's own pipeline would have left
 * it. It is a dependency rather than a peer: `await import()` succeeding is
 * not something a package can rely on for a module it does not declare.
 */
export type Codec = {
  name: "photon" | "none";
  verify: (bytes: Buffer) => Promise<VerifyResult>;
  compress: (bytes: Buffer, settings: CompressSettings) => Promise<CompressResult>;
};

/**
 * Images with more pixels than this are never decoded.
 *
 * Photon decodes into a WASM heap at 4 bytes per pixel, so 40 MP is already
 * 160 MB — an order of magnitude more than any provider will accept, and a
 * cost paid on every tool result if a tool hands back a giant render. The cap
 * has to sit above real screenshots (a 5K display is 15 MP) and below the
 * point where decoding is itself the problem.
 */
const MAX_PIXELS = 40_000_000;

const noCodec = (reason: string): Codec => ({
  name: "none",
  verify: async () => ({ ok: true }),
  compress: async () => ({ ok: false, reason }),
});

let codecPromise: Promise<Codec> | undefined;

type PhotonImageInstance = {
  get_width: () => number;
  get_height: () => number;
  /** Encodes as PNG. */
  get_bytes: () => Uint8Array;
  /** Encodes as JPEG at `quality`. */
  get_bytes_jpeg: (quality: number) => Uint8Array;
  /** Encodes as WebP. Lossless: there is no quality argument. */
  get_bytes_webp: () => Uint8Array;
  free: () => void;
};

type PhotonModule = {
  /** A class with a static decoder beside it, not a namespace of factories. */
  PhotonImage: (new (
    pixels: Uint8Array,
    width: number,
    height: number,
  ) => PhotonImageInstance) & {
    new_from_byteslice: (bytes: Uint8Array) => PhotonImageInstance;
  };
  resize: (img: PhotonImageInstance, width: number, height: number, filter: number) => PhotonImageInstance;
  SamplingFilter: { Lanczos3: number };
};

async function resolveCodec(): Promise<Codec> {
  try {
    const mod = (await import("@silvia-odwyer/photon-node")) as unknown as PhotonModule;
    // The import can resolve while the WASM binary is missing or unloadable, so
    // the module only counts as present after it answers one real question.
    // Note this is the constructor, not `PhotonImage.new()` — the CJS build
    // exports a class whose only static decoder is `new_from_byteslice`.
    new mod.PhotonImage(new Uint8Array(4), 1, 1).free();
    return {
      name: "photon",
      verify: (bytes) => verifyWithPhoton(mod, bytes),
      compress: (bytes, settings) => compressWithPhoton(mod, bytes, settings),
    };
  } catch {
    return noCodec("image library failed to load (@silvia-odwyer/photon-node)");
  }
}

export function codec(): Promise<Codec> {
  codecPromise ??= resolveCodec();
  return codecPromise;
}

/** Test-only: forget the probed codec so a stub can be installed. */
export function resetCodec(): void {
  codecPromise = undefined;
}

/**
 * Photon reports a corrupt file as a WASM trap whose message is the literal
 * string `unreachable`. That is a stack trace fragment, not an explanation,
 * and it is the single most common failure this extension sees, so it gets
 * translated before it reaches the placeholder text and the status line.
 */
function describeDecodeError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  if (/^unreachable$/i.test(raw.trim())) return "truncated or corrupt image data";
  if (/memory access out of bounds/i.test(raw)) return "truncated or corrupt image data";
  return raw.slice(0, 160) || "could not decode image";
}

/** Reads the header first so an oversized image is refused before it is decoded. */
function checkPixelBudget(bytes: Uint8Array): string | undefined {
  const dims = readDimensions(bytes);
  if (!dims) return undefined;
  const pixels = dims.width * dims.height;
  if (pixels <= MAX_PIXELS) return undefined;
  return (
    `${dims.width}×${dims.height} is ${Math.round(pixels / 1_000_000)} MP, ` +
    `over the ${MAX_PIXELS / 1_000_000} MP decode limit`
  );
}

/**
 * Full decode, not a header read.
 *
 * The failure this exists for is a JPEG whose SOI marker and dimensions are
 * intact but whose scan data is truncated or corrupted. Header parsing happily
 * reports 4000×3000 for such a file; the provider then answers 502 and, worse,
 * every later turn resends it. Decoding every pixel is the only check that
 * agrees with what the provider will do.
 */
async function verifyWithPhoton(mod: PhotonModule, bytes: Buffer): Promise<VerifyResult> {
  const overBudget = checkPixelBudget(bytes);
  if (overBudget) return { ok: false, reason: overBudget };

  let image: PhotonImageInstance | undefined;
  try {
    image = mod.PhotonImage.new_from_byteslice(new Uint8Array(bytes));
    const dims = readDimensions(bytes);
    return {
      ok: true,
      info: {
        width: image.get_width(),
        height: image.get_height(),
        bytes: bytes.byteLength,
        mimeType: dims ? mimeForFormat(dims.format) : "application/octet-stream",
      },
    };
  } catch (error) {
    return { ok: false, reason: describeDecodeError(error) };
  } finally {
    image?.free();
  }
}

/**
 * Re-encodes to the configured cap.
 *
 * Two things here are not obvious:
 *
 * - `scale` is capped at 1, so a 400×300 screenshot is never upscaled to a
 *   2000-pixel edge. That would produce a bigger file than the one being
 *   replaced — the opposite of the point.
 * - Matched against the original, a re-encode that came out larger is thrown
 *   away. WebP from Photon is lossless, so photographic content can genuinely
 *   grow; keeping the smaller file is the only defensible answer when there is
 *   no quality dial to turn down.
 */
async function compressWithPhoton(
  mod: PhotonModule,
  bytes: Buffer,
  settings: CompressSettings,
): Promise<CompressResult> {
  const overBudget = checkPixelBudget(bytes);
  if (overBudget) return { ok: false, reason: overBudget };

  let decoded: PhotonImageInstance | undefined;
  let resized: PhotonImageInstance | undefined;
  try {
    decoded = mod.PhotonImage.new_from_byteslice(new Uint8Array(bytes));
    const width = decoded.get_width();
    const height = decoded.get_height();
    const scale = Math.min(1, settings.maxEdge / Math.max(width, height));

    const target =
      scale < 1
        ? (resized = mod.resize(
            decoded,
            Math.max(1, Math.round(width * scale)),
            Math.max(1, Math.round(height * scale)),
            mod.SamplingFilter.Lanczos3,
          ))
        : decoded;

    const encoded = encode(mod, target, settings);
    if (encoded.byteLength >= bytes.byteLength) {
      return {
        ok: false,
        reason: "re-encode was not smaller",
        before: bytes.byteLength,
        after: encoded.byteLength,
      };
    }
    return {
      ok: true,
      image: {
        data: Buffer.from(encoded).toString("base64"),
        mimeType: mimeForSettings(settings.format),
      },
      before: bytes.byteLength,
      after: encoded.byteLength,
    };
  } catch (error) {
    return { ok: false, reason: describeDecodeError(error) };
  } finally {
    resized?.free();
    decoded?.free();
  }
}

function encode(
  mod: PhotonModule,
  image: PhotonImageInstance,
  settings: CompressSettings,
): Uint8Array {
  switch (settings.format) {
    case "jpeg":
      return image.get_bytes_jpeg(settings.quality);
    case "png":
      return image.get_bytes();
    default:
      // Photon's WebP encoder is lossless and takes no quality argument, so
      // `quality` is only meaningful for `format jpeg`.
      return image.get_bytes_webp();
  }
}

function mimeForFormat(format: string | undefined): string {
  switch (format) {
    case "jpeg":
    case "jpg":
      return "image/jpeg";
    case "png":
      return "image/png";
    case "webp":
      return "image/webp";
    case "gif":
      return "image/gif";
    case "avif":
      return "image/avif";
    default:
      return "application/octet-stream";
  }
}

function mimeForSettings(format: CompressSettings["format"]): string {
  return format === "webp" ? "image/webp" : format === "jpeg" ? "image/jpeg" : "image/png";
}

/**
 * Decoded size of a base64 payload, without decoding it.
 *
 * Used to sum a transcript's image weight on every request. Allocating 12 MB
 * of Buffers to learn that the request is 12 MB would be a strange way to save
 * memory.
 */
export function base64ByteLength(data: string): number {
  const comma = data.startsWith("data:") ? data.indexOf(",") : -1;
  const body = comma >= 0 ? data.slice(comma + 1) : data;
  if (!body) return 0;
  let padding = 0;
  if (body.endsWith("==")) padding = 2;
  else if (body.endsWith("=")) padding = 1;
  return Math.max(0, Math.floor((body.length * 3) / 4) - padding);
}

/** Splits a `data:` URL into its declared type and its base64 body. */
export function parseDataUrl(value: string): { mimeType: string; data: string } | undefined {
  if (!value.startsWith("data:")) return undefined;
  const comma = value.indexOf(",");
  if (comma < 0) return undefined;
  const header = value.slice(5, comma);
  if (!header.includes("base64")) return undefined;
  const mimeType = header.split(";")[0]?.trim() || "application/octet-stream";
  const data = value.slice(comma + 1);
  if (!data) return undefined;
  return { mimeType, data };
}
