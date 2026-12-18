import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

/**
 * Pure-Node (zero C++ addon) PNG generator for `public/pwa-monochrome-badge.png`.
 * Produces a 72x72 RGBA monochrome status-bar badge with a fully transparent
 * background (alpha = 0) and a crisp pure-white (#FFFFFF) sculpted Tanage "T"
 * monogram so Samsung One UI / Android Chrome never renders a solid white square.
 */

const WIDTH = 72;
const HEIGHT = 72;
const SUPERSAMPLE = 4; // 4x4 supersampling for clean anti-aliased edges

interface Point {
  readonly x: number;
  readonly y: number;
}

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

// Standard IEEE 802.3 CRC-32 lookup table for PNG chunks
const CRC32_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n += 1) {
  let c = n;
  for (let k = 0; k < 8; k += 1) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC32_TABLE[n] = c >>> 0;
}

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const typeBytes = Buffer.from(type, "ascii");
  const lengthBytes = Buffer.alloc(4);
  lengthBytes.writeUInt32BE(data.length, 0);

  const crcInput = Buffer.concat([typeBytes, data]);
  const crcBytes = Buffer.alloc(4);
  crcBytes.writeUInt32BE(crc32(crcInput), 0);

  return Buffer.concat([lengthBytes, typeBytes, data, crcBytes]);
}

function pointInPolygon(x: number, y: number, polygon: readonly Point[]): boolean {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const xi = polygon[i]!.x;
    const yi = polygon[i]!.y;
    const xj = polygon[j]!.x;
    const yj = polygon[j]!.y;

    const intersects =
      yi > y !== yj > y &&
      x < ((xj - xi) * (y - yi)) / (yj - yi + Number.EPSILON) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

/**
 * Brand-faithful stylized Tanage "T" monogram normalized to 72x72 canvas
 * with comfortable optical margin (~10px padding) so Android status bar masks
 * never clip the top crossbar or sculpted diagonal base of the stem.
 */
const TOP_CROSSBAR: readonly Point[] = [
  { x: 11, y: 12 },
  { x: 61, y: 12 },
  { x: 56.5, y: 24.5 },
  { x: 15.5, y: 24.5 },
];

const VERTICAL_STEM: readonly Point[] = [
  { x: 29.5, y: 23.5 },
  { x: 42.5, y: 23.5 },
  { x: 42.5, y: 58.0 },
  { x: 29.5, y: 62.0 },
];

// Subtle signature accent bar matching Tanage's sculpted horology brand mark
const ACCENT_TICK: readonly Point[] = [
  { x: 46.5, y: 29.5 },
  { x: 56.5, y: 29.5 },
  { x: 54.0, y: 36.5 },
  { x: 46.5, y: 36.5 },
];

function isInsideMonogram(x: number, y: number): boolean {
  return (
    pointInPolygon(x, y, TOP_CROSSBAR) ||
    pointInPolygon(x, y, VERTICAL_STEM) ||
    pointInPolygon(x, y, ACCENT_TICK)
  );
}

function buildRgbaPngBuffer(): Buffer {
  // Each scanline starts with filter byte 0 (None) + WIDTH * 4 RGBA bytes
  const stride = 1 + WIDTH * 4;
  const rawImage = Buffer.alloc(HEIGHT * stride, 0);
  const subStep = 1 / SUPERSAMPLE;
  const totalSamples = SUPERSAMPLE * SUPERSAMPLE;

  for (let y = 0; y < HEIGHT; y += 1) {
    const rowOffset = y * stride;
    rawImage[rowOffset] = 0; // Filter type 0 (None)

    for (let x = 0; x < WIDTH; x += 1) {
      let hits = 0;
      for (let sy = 0; sy < SUPERSAMPLE; sy += 1) {
        const py = y + (sy + 0.5) * subStep;
        for (let sx = 0; sx < SUPERSAMPLE; sx += 1) {
          const px = x + (sx + 0.5) * subStep;
          if (isInsideMonogram(px, py)) {
            hits += 1;
          }
        }
      }

      const pxOffset = rowOffset + 1 + x * 4;
      if (hits > 0) {
        const alpha = Math.round((hits / totalSamples) * 255);
        rawImage[pxOffset] = 255; // R (#FFFFFF)
        rawImage[pxOffset + 1] = 255; // G (#FFFFFF)
        rawImage[pxOffset + 2] = 255; // B (#FFFFFF)
        rawImage[pxOffset + 3] = alpha; // A (anti-aliased pure white)
      } else {
        // Fully transparent background (RGBA = 0,0,0,0)
        rawImage[pxOffset] = 0;
        rawImage[pxOffset + 1] = 0;
        rawImage[pxOffset + 2] = 0;
        rawImage[pxOffset + 3] = 0;
      }
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(WIDTH, 0);
  ihdr.writeUInt32BE(HEIGHT, 4);
  ihdr[8] = 8; // Bit depth: 8-bit per channel
  ihdr[9] = 6; // Color type: 6 (RGBA truecolor with alpha)
  ihdr[10] = 0; // Compression: deflate
  ihdr[11] = 0; // Filter: adaptive
  ihdr[12] = 0; // Interlace: none

  const compressedIdat = zlib.deflateSync(rawImage, { level: 9 });

  return Buffer.concat([
    PNG_SIGNATURE,
    makePngChunk("IHDR", ihdr),
    makePngChunk("IDAT", compressedIdat),
    makePngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function main(): void {
  const outPath = path.resolve(
    process.cwd(),
    "public",
    "pwa-monochrome-badge.png",
  );
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const pngBuffer = buildRgbaPngBuffer();
  fs.writeFileSync(outPath, pngBuffer);
  console.log(
    `[tanage-badge] Generated ${WIDTH}x${HEIGHT} transparent RGBA monochrome badge (${pngBuffer.byteLength} bytes) -> ${outPath}`,
  );
}

main();
