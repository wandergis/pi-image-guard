import type { CompressSettings } from "./config.js";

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
 * Everything here is a dynamic import behind a lazy promise: `sharp` is a
 * native module, and a Pi install that never compiled it should still get the
 * extension's budget trimming. Resolving at module load would turn a missing
 * optional dependency into a failed extension.
 */
export type Codec = {
  name: "sharp" | "photon" | "none";
  verify: (bytes: Buffer) => Promise<VerifyResult>;
  compress: (bytes: Buffer, settings: CompressSettings) => Promise<CompressResult>;
};

const noCodec = (reason: string): Codec => ({
  name: "none",
  verify: async () => ({ ok: true }),
  compress: async () => ({ ok: false, reason }),
});

let codecPromise: Promise<Codec> | undefined;

/**
 * Probe order: `sharp` first because it is the only one that re-encodes
 * reliably; `photon` second because it can still decode, which is all
 * validation needs.
 */
async function resolveCodec(): Promise<Codec> {
  try {
    const mod = (await import("sharp")) as unknown as { default: SharpFactory };
    const sharp = mod.default;
    // A bare import can resolve while the native binary is missing, so the
    // module is only trusted after it answers one real question.
    await sharp({ create: { width: 1, height: 1, channels: 3, background: "#000" } })
      .png()
      .toBuffer();
    return {
      name: "sharp",
      verify: (bytes) => verifyWithSharp(sharp, bytes),
      compress: (bytes, settings) => compressWithSharp(sharp, bytes, settings),
    };
  } catch {
    // fall through
  }

  try {
    const mod = (await import("@silvia-odwyer/photon-node")) as unknown as {
      PhotonImage: PhotonImageClass;
    };
    const { PhotonImage } = mod;
    new PhotonImage(new Uint8Array(1)).free();
    return {
      name: "photon",
      verify: (bytes) => verifyWithPhoton(PhotonImage, bytes),
      // Photon can decode but its re-encode path needs a pixel pipeline of its
      // own; faking one here would be a second implementation to keep correct.
      // Validation still runs, which is the half that keeps a session alive.
      compress: async () => ({
        ok: false,
        reason: "photon cannot re-encode; install sharp to compress",
      }),
    };
  } catch {
    // fall through
  }

  return noCodec("no image library available (install sharp)");
}

export function codec(): Promise<Codec> {
  codecPromise ??= resolveCodec();
  return codecPromise;
}

/** Test-only: forget the probed codec so a stub can be installed. */
export function resetCodec(): void {
  codecPromise = undefined;
}

type SharpFactory = (input?: unknown, options?: unknown) => SharpInstance;
interface SharpInstance {
  metadata: () => Promise<{ width?: number; height?: number; format?: string }>;
  raw: () => SharpInstance;
  resize: (options: unknown) => SharpInstance;
  webp: (options?: unknown) => SharpInstance;
  jpeg: (options?: unknown) => SharpInstance;
  png: (options?: unknown) => SharpInstance;
  toBuffer: (options?: { resolveWithObject?: boolean }) => Promise<Buffer>;
  toFormat: (format: string) => SharpInstance;
}
interface PhotonImageClass {
  new (bytes: Uint8Array): { get_width: () => number; get_height: () => number; free: () => void };
  new_from_byteslice: (bytes: Uint8Array) => {
    get_width: () => number;
    get_height: () => number;
    free: () => void;
  };
}

/**
 * Full decode, not a header read.
 *
 * The failure this exists for is a JPEG whose SOI marker and dimensions are
 * intact but whose scan data is truncated or corrupted. `metadata()` happily
 * reports 4000×3000 for such a file; the provider then answers 502 and, worse,
 * every later turn resends it. Decoding every pixel is the only check that
 * agrees with what the provider will do.
 */
async function verifyWithSharp(sharp: SharpFactory, bytes: Buffer): Promise<VerifyResult> {
  try {
    const meta = await sharp(bytes).metadata();
    await sharp(bytes).raw().toBuffer();
    return {
      ok: true,
      info: {
        width: meta.width ?? 0,
        height: meta.height ?? 0,
        bytes: bytes.byteLength,
        mimeType: mimeForFormat(meta.format),
      },
    };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

async function verifyWithPhoton(
  PhotonImage: PhotonImageClass,
  bytes: Buffer,
): Promise<VerifyResult> {
  let image: { get_width: () => number; get_height: () => number; free: () => void } | undefined;
  try {
    image = PhotonImage.new_from_byteslice(new Uint8Array(bytes));
    return {
      ok: true,
      info: {
        width: image.get_width(),
        height: image.get_height(),
        bytes: bytes.byteLength,
        mimeType: "application/octet-stream",
      },
    };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  } finally {
    image?.free();
  }
}

/**
 * Re-encodes to the configured cap.
 *
 * `withoutEnlargement` matters: a 400×300 screenshot is already small, and
 * upscaling it to a 2000-pixel edge would produce a bigger file than the one
 * being replaced — the opposite of the point.
 */
async function compressWithSharp(
  sharp: SharpFactory,
  bytes: Buffer,
  settings: CompressSettings,
): Promise<CompressResult> {
  try {
    const verified = await verifyWithSharp(sharp, bytes);
    if (!verified.ok || !verified.info) {
      return { ok: false, reason: verified.reason ?? "undecodable" };
    }
    let pipeline = sharp(bytes).resize({
      width: settings.maxEdge,
      height: settings.maxEdge,
      fit: "inside",
      withoutEnlargement: true,
    });
    pipeline =
      settings.format === "webp"
        ? pipeline.webp({ quality: settings.quality })
        : settings.format === "jpeg"
          ? pipeline.jpeg({ quality: settings.quality })
          : pipeline.png();
    const out = await pipeline.toBuffer();
    // A re-encode that came out larger is a loss on both axes. Keep the
    // original and say so, rather than trading quality for tokens.
    if (out.byteLength >= bytes.byteLength) {
      return {
        ok: false,
        reason: "re-encode was not smaller",
        before: bytes.byteLength,
        after: out.byteLength,
      };
    }
    return {
      ok: true,
      image: { data: out.toString("base64"), mimeType: mimeForSettings(settings.format) },
      before: bytes.byteLength,
      after: out.byteLength,
    };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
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
