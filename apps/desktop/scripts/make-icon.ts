/**
 * Draws the app icon (build/icon.png, 256×256) from the design's mark: a
 * teal rounded square with three white bars. No image library: shapes are
 * sampled 4×4 per pixel for smooth edges and written as a PNG with zlib.
 *
 *   node apps/desktop/scripts/make-icon.ts
 */
import { writeFileSync } from "node:fs";
import { deflateSync } from "node:zlib";

const SIZE = 256;
const SS = 4;
/** The design's mark is drawn on a 20×20 grid. */
const UNIT = SIZE / 20;
const TEAL = [0x0b, 0x6b, 0x66] as const;

/** Inside the rounded square (corner radius 5 units). */
function inSquare(x: number, y: number): boolean {
  const r = 5;
  const cx = Math.min(Math.max(x, r), 20 - r);
  const cy = Math.min(Math.max(y, r), 20 - r);
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
}

/** Bars from the design: stroke width 2, round caps. */
const BARS: [number, number, number][] = [
  [6, 8, 12],
  [10, 5, 15],
  [14, 7.5, 12.5],
];
function inBar(x: number, y: number): boolean {
  return BARS.some(([bx, y0, y1]) => {
    const cy = Math.min(Math.max(y, y0), y1);
    return (x - bx) ** 2 + (y - cy) ** 2 <= 1;
  });
}

const raw = Buffer.alloc(SIZE * (SIZE * 4 + 1));
for (let py = 0; py < SIZE; py++) {
  raw[py * (SIZE * 4 + 1)] = 0; // filter: none
  for (let px = 0; px < SIZE; px++) {
    let square = 0;
    let bar = 0;
    for (let sy = 0; sy < SS; sy++) {
      for (let sx = 0; sx < SS; sx++) {
        const x = (px + (sx + 0.5) / SS) / UNIT;
        const y = (py + (sy + 0.5) / SS) / UNIT;
        if (inSquare(x, y)) {
          square++;
          if (inBar(x, y)) bar++;
        }
      }
    }
    const coverage = square / (SS * SS);
    const white = square === 0 ? 0 : bar / square;
    const o = py * (SIZE * 4 + 1) + 1 + px * 4;
    for (let c = 0; c < 3; c++) raw[o + c] = Math.round(TEAL[c]! * (1 - white) + 255 * white);
    raw[o + 3] = Math.round(coverage * 255);
  }
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

const header = Buffer.alloc(13);
header.writeUInt32BE(SIZE, 0);
header.writeUInt32BE(SIZE, 4);
header[8] = 8; // bit depth
header[9] = 6; // RGBA
const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk("IHDR", header),
  chunk("IDAT", deflateSync(raw, { level: 9 })),
  chunk("IEND", Buffer.alloc(0)),
]);
writeFileSync(new URL("../build/icon.png", import.meta.url), png);
console.log(`build/icon.png: ${SIZE}×${SIZE}, ${png.length} bytes`);
