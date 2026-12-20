/**
 * Notesy PWA icon generator (PLAN §8, batch B5).
 *
 * Dependency-free, deterministic PNG writer: zlib deflate + hand-rolled CRC32
 * chunks. Draws a "note with checkmark" glyph in the logo palette (#7c9cff on
 * #0d1017) and writes public/icons/{icon-192,icon-512,maskable-512}.png.
 *
 * Deterministic: no timestamps, no randomness, fixed chunk order — running
 * twice produces byte-identical files (verify: sha256sum after two runs).
 * The generated files are committed; the user can swap them freely (P8).
 */
import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// --- PNG encoding -----------------------------------------------------------

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

/** PNG chunk: length + type + data + CRC32(type+data). */
const chunk = (type, data) => {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
};

/** 8-bit RGBA PNG (filter 0 per row — the raw buffer is pre-filtered). */
const encodePng = (size, rgba) => {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type: RGBA
  const stride = size * 4;
  const raw = Buffer.alloc((stride + 1) * size);
  for (let y = 0; y < size; y++) {
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  return Buffer.concat([
    PNG_SIG,
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
};

// --- glyph ------------------------------------------------------------------

const BG = [0x0d, 0x10, 0x17]; // --bg / manifest theme color
const INK = [0x7c, 0x9c, 0xff]; // logo accent (#7c9cff)

const SS = 4; // supersampling factor for smooth edges
const MASKABLE_SCALE = 0.66; // conservative safe zone (fits 66% and 80% circle interpretations)

/** Signed distance to a rounded-box outline (Inigo Quilez sdRoundBox). */
const sdRoundBox = (px, py, cx, cy, hw, hh, r) => {
  const dx = Math.abs(px - cx) - (hw - r);
  const dy = Math.abs(py - cy) - (hh - r);
  return (
    Math.min(Math.max(dx, dy), 0) + Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) - r
  );
};

/** Distance from a point to a segment (round caps fall out for free). */
const distToSegment = (px, py, ax, ay, bx, by) => {
  const dx = bx - ax;
  const dy = by - ay;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
};

// Note frame + checkmark, in unit space (y down), sized for a comfortable margin.
const NOTE = { cx: 0.5, cy: 0.5, hw: 0.31, hh: 0.37, r: 0.09, half: 0.0275 };
const CHECK = {
  a: [0.34, 0.52],
  b: [0.46, 0.64],
  c: [0.68, 0.38],
  half: 0.035,
};

const glyphInk = (u, v) => {
  const frame = Math.abs(sdRoundBox(u, v, NOTE.cx, NOTE.cy, NOTE.hw, NOTE.hh, NOTE.r));
  if (frame <= NOTE.half) return true;
  const d1 = distToSegment(u, v, CHECK.a[0], CHECK.a[1], CHECK.b[0], CHECK.b[1]);
  const d2 = distToSegment(u, v, CHECK.b[0], CHECK.b[1], CHECK.c[0], CHECK.c[1]);
  return Math.min(d1, d2) <= CHECK.half;
};

/** RGBA buffer, size×size, supersampled glyph over a full-bleed background. */
const drawIcon = (size, maskable) => {
  const scale = maskable ? MASKABLE_SCALE : 1;
  // canvas -> glyph sampling map; dividing by scale shrinks the glyph toward
  // the center (inverse of the forward scale transform).
  const toGlyph = (u) => 0.5 + (u - 0.5) / scale;
  const rgba = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let ink = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const u = toGlyph((x + (sx + 0.5) / SS) / size);
          const v = toGlyph((y + (sy + 0.5) / SS) / size);
          if (glyphInk(u, v)) ink++;
        }
      }
      const coverage = ink / (SS * SS);
      const i = (y * size + x) * 4;
      for (let ch = 0; ch < 3; ch++) {
        rgba[i + ch] = Math.round(BG[ch] + (INK[ch] - BG[ch]) * coverage);
      }
      rgba[i + 3] = 255;
    }
  }
  return rgba;
};

// --- output -------------------------------------------------------------------

const outDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'icons');
mkdirSync(outDir, { recursive: true });

const TARGETS = [
  ['icon-192', 192, false],
  ['icon-512', 512, false],
  ['maskable-512', 512, true],
];

for (const [name, size, maskable] of TARGETS) {
  const png = encodePng(size, drawIcon(size, maskable));
  writeFileSync(join(outDir, `${name}.png`), png);
  console.log(
    `public/icons/${name}.png — ${size}x${size}${maskable ? ' (maskable)' : ''}, ${png.length} bytes`,
  );
}