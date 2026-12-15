import { describe, expect, it } from "vitest";

import { readDimensions } from "../src/dimensions.js";

/** A PNG header: signature plus an IHDR chunk that declares a size. */
function pngHeader(width: number, height: number): Buffer {
  const buf = Buffer.alloc(32);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8); // IHDR length
  buf.write("IHDR", 12, "latin1");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8; // bit depth
  buf[25] = 6; // truecolour with alpha
  return buf;
}

function gifHeader(width: number, height: number): Buffer {
  const buf = Buffer.alloc(13);
  buf.write("GIF89a", 0, "latin1");
  buf.writeUInt16LE(width, 6);
  buf.writeUInt16LE(height, 8);
  return buf;
}

/** SOI, one APP0 segment, then a baseline SOF0 carrying the frame size. */
function jpegHeader(width: number, height: number): Buffer {
  // Marker + 2-byte length covers 16 bytes of segment, so the payload is 14:
  // "JFIF\0", version 1.1, units, x/y density, thumbnail size.
  const app0 = Buffer.from([
    0xff, 0xe0, 0x00, 0x10,
    0x4a, 0x46, 0x49, 0x46, 0x00,
    0x01, 0x01,
    0x00,
    0x00, 0x01, 0x00, 0x01,
    0x00, 0x00,
  ]);
  const sof = Buffer.from([
    0xff, 0xc0, 0x00, 0x11, 0x08, // SOF0, length, precision
    0, 0, // height (filled below)
    0, 0, // width (filled below)
    0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
  ]);
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof, Buffer.from([0xff, 0xd9])]);
}

describe("readDimensions", () => {
  it("reads a PNG IHDR", () => {
    expect(readDimensions(pngHeader(1600, 900))).toEqual({
      width: 1600,
      height: 900,
      format: "png",
    });
  });

  it("reads a GIF logical screen descriptor", () => {
    expect(readDimensions(gifHeader(640, 480))).toEqual({
      width: 640,
      height: 480,
      format: "gif",
    });
  });

  it("walks JPEG segments to the start of frame", () => {
    expect(readDimensions(jpegHeader(4032, 3024))).toEqual({
      width: 4032,
      height: 3024,
      format: "jpeg",
    });
  });

  it("reads a lossless WebP size", () => {
    // VP8L stores width-1 and height-1 as two 14-bit fields.
    const words = ((1200 - 1) & 0x3fff) | ((((800 - 1) & 0x3fff) << 14) >>> 0);
    const buf = Buffer.alloc(30);
    buf.write("RIFF", 0, "latin1");
    buf.write("WEBP", 8, "latin1");
    buf.write("VP8L", 12, "latin1");
    buf[20] = 0x2f;
    buf.writeUInt32LE(words >>> 0, 21);
    expect(readDimensions(buf)).toEqual({ width: 1200, height: 800, format: "webp" });
  });

  it("returns nothing for bytes it does not recognise", () => {
    expect(readDimensions(Buffer.from("not an image at all"))).toBeUndefined();
    expect(readDimensions(Buffer.alloc(0))).toBeUndefined();
  });

  /*
   * The caller uses this number to decide whether decoding is affordable, so a
   * header-only read must never report the maximum instead of the truth.
   */
  it("reports the size a truncated file claims, not a parsed default", () => {
    const truncated = jpegHeader(8000, 6000).subarray(0, 29);
    const dims = readDimensions(truncated);
    expect(dims?.width).toBe(8000);
    expect(dims?.height).toBe(6000);
  });
});
