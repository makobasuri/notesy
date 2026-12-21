/**
 * Notesy PWA icon generator.
 *
 * Rasterizes scripts/logo.svg — the smiley-with-pen mark — into the PWA icons
 * in public/icons/. logo.svg is the icon variant: its face circle carries the
 * pen's #0d1017 outline so the mark stays legible on a transparent background.
 * The in-app logo in index.html is the same mark WITHOUT that circle outline —
 * the two intentionally differ. There is no background rectangle, so every
 * icon is exported with a transparent background.
 *
 * Requires `rsvg-convert` (librsvg) on PATH. The logo is framed in two square
 * viewBoxes, both centered on its content bounding box:
 *   - regular icons: viewBox "-2.6 -4.45 44 44" → ~83% fill
 *   - maskable icon: viewBox "-7.6 -9.45 54 54" → ~68% fill, the
 *     conservative adaptive-icon safe zone.
 *
 * Edit scripts/logo.svg and re-run (`node scripts/gen-icons.mjs`) to change the
 * icons. The generated PNGs are committed.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const logoPath = join(scriptDir, 'logo.svg');
const outDir = join(scriptDir, '..', 'public', 'icons');

/** Reframe the logo by swapping its single viewBox for the target framing. */
const reframe = (svg, viewBox) =>
  svg.replace(/viewBox="[^"]*"/, `viewBox="${viewBox}"`);

const TARGETS = [
  { name: 'icon-192', size: 192, viewBox: '-2.6 -4.45 44 44' },
  { name: 'icon-512', size: 512, viewBox: '-2.6 -4.45 44 44' },
  { name: 'maskable-512', size: 512, viewBox: '-7.6 -9.45 54 54' },
];

mkdirSync(outDir, { recursive: true });
const logo = readFileSync(logoPath, 'utf8');

for (const { name, size, viewBox } of TARGETS) {
  const tmpSvg = join(tmpdir(), `notesy-icon-${name}.svg`);
  writeFileSync(tmpSvg, reframe(logo, viewBox));
  let png;
  try {
    // No -o: rsvg-convert writes the PNG (default format) to stdout.
    png = execFileSync('rsvg-convert', ['-w', String(size), '-h', String(size), tmpSvg]);
  } finally {
    rmSync(tmpSvg, { force: true });
  }
  writeFileSync(join(outDir, `${name}.png`), png);
  console.log(`public/icons/${name}.png — ${size}x${size} (viewBox "${viewBox}")`);
}