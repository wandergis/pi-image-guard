/**
 * Pixel dimensions from an image header, without decoding the image.
 *
 * The point is not information, it is a limit: `photon` decodes whole images
 * into a WASM heap, so a 12000×12000 PNG costs 576 MB before anyone can ask
 * "was that reasonable?". Reading four numbers out of the header is cheap and
 * answers the question before the allocation happens.
 *
 * Unknown or unparsable input returns `undefined` — the caller then behaves as
 * it did before this file existed (decode and let the codec report failure)
 * rather than refusing an image it merely failed to recognise.
 */
export interface Dimensions {
  width: number;
  height: number;
  format: "png" | "jpeg" | "gif" | "webp";
}

const u16be = (b: Uint8Array, o: number): number => (b[o]! << 8) | b[o + 1]!;
const u16le = (b: Uint8Array, o: number): number => b[o]! | (b[o + 1]! << 8);
const u32be = (b: Uint8Array, o: number): number =>
  ((b[o]! << 24) | (b[o + 1]! << 16) | (b[o + 2]! << 8) | b[o + 3]!) >>> 0;

const ascii = (b: Uint8Array, o: number, n: number): string =>
  String.fromCharCode(...b.subarray(o, o + n));

export function readDimensions(bytes: Uint8Array): Dimensions | undefined {
  // PNG: 8-byte signature, then an IHDR chunk that must come first.
  if (
    bytes.length >= 24 &&
    bytes[0] === 0x89 &&
    ascii(bytes, 1, 3) === "PNG" &&
    ascii(bytes, 12, 4) === "IHDR"
  ) {
    return { width: u32be(bytes, 16), height: u32be(bytes, 20), format: "png" };
  }

  // GIF: logical screen descriptor sits right after the six-byte signature.
  if (bytes.length >= 10 && ascii(bytes, 0, 3) === "GIF") {
    return { width: u16le(bytes, 6), height: u16le(bytes, 8), format: "gif" };
  }

  // WebP: RIFF container, three possible bitstream headers.
  if (bytes.length >= 12 && ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WEBP") {
    const chunk = ascii(bytes, 12, 4);
    if (chunk === "VP8X" && bytes.length >= 30) {
      // 24-bit "minus one" fields, little endian.
      const w = (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16)) + 1;
      const h = (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16)) + 1;
      return { width: w, height: h, format: "webp" };
    }
    if (chunk === "VP8 " && bytes.length >= 30 && bytes[23] === 0x9d && bytes[24] === 0x01) {
      return {
        width: u16le(bytes, 26) & 0x3fff,
        height: u16le(bytes, 28) & 0x3fff,
        format: "webp",
      };
    }
    if (chunk === "VP8L" && bytes.length >= 25 && bytes[20] === 0x2f) {
      const b = bytes.subarray(21, 25);
      const bits = (b[0]! | (b[1]! << 8) | (b[2]! << 16) | (b[3]! << 24)) >>> 0;
      return {
        width: (bits & 0x3fff) + 1,
        height: ((bits >>> 14) & 0x3fff) + 1,
        format: "webp",
      };
    }
    return undefined;
  }

  // JPEG: walk the marker chain until a start-of-frame carries the size.
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2;
    // A frame header needs bytes up to offset+8 (the low byte of the width),
    // and a truncated file may stop exactly there — that size is still worth
    // knowing, because it is what the provider would have been sent.
    while (offset + 8 < bytes.length) {
      if (bytes[offset] !== 0xff) {
        offset += 1; // resynchronise on padding/!0xFF bytes
        continue;
      }
      const marker = bytes[offset + 1]!;
      if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
        offset += 2; // markers without a length field
        continue;
      }
      if (marker === 0xd9 || marker === 0xda) return undefined; // EOI / scan data
      const length = u16be(bytes, offset + 2);
      if (length < 2) return undefined;
      const isSof =
        marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isSof) {
        return { height: u16be(bytes, offset + 5), width: u16be(bytes, offset + 7), format: "jpeg" };
      }
      offset += 2 + length;
    }
  }

  return undefined;
}
