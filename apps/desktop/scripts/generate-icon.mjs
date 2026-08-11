// generate-icon.mjs
//
// Writes a placeholder 1024x1024 RGBA PNG (a simple "bridge" motif) to
// `src-tauri/icons/source.png`. Run `pnpm generate:icon` to produce the full
// platform icon set via `tauri icon`. Placeholder only — real branding lands
// in a later phase.
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";

const SIZE = 1024;
const __dirname = dirname(fileURLToPath(import.meta.url));
const outFile = join(__dirname, "..", "src-tauri", "icons", "source.png");

function px(img, x, y, [r, g, b, a]) {
  const i = (y * SIZE + x) * 4;
  img[i] = r;
  img[i + 1] = g;
  img[i + 2] = b;
  img[i + 3] = a;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

const img = Buffer.alloc(SIZE * SIZE * 4);
const raw = Buffer.alloc(SIZE * (SIZE * 4 + 1));

// Background: subtle vertical gradient, dark slate.
for (let y = 0; y < SIZE; y++) {
  const t = y / SIZE;
  const r = Math.round(15 + t * 20);
  const g = Math.round(23 + t * 25);
  const b = Math.round(42 + t * 45);
  for (let x = 0; x < SIZE; x++) px(img, x, y, [r, g, b, 255]);
}

// "Bridge" motif in indigo: two pillars joined by a deck.
const indigo = [99, 102, 241, 255]; // indigo-500
const deckTop = 250;
const deckBottom = 340;
const pillarTop = deckBottom;
const pillarBottom = 700;
const pillarW = 150;
const leftPillar = { x0: 250, x1: 250 + pillarW };
const rightPillar = { x0: SIZE - 250 - pillarW, x1: SIZE - 250 };

for (let y = deckTop; y < deckBottom; y++) {
  for (let x = 200; x < SIZE - 200; x++) px(img, x, y, indigo);
}
for (let y = pillarTop; y < pillarBottom; y++) {
  for (let x = leftPillar.x0; x < leftPillar.x1; x++) px(img, x, y, indigo);
  for (let x = rightPillar.x0; x < rightPillar.x1; x++) px(img, x, y, indigo);
}

// Encode scanlines (each prefixed with filter byte 0 = None).
for (let y = 0; y < SIZE; y++) {
  raw[y * (SIZE * 4 + 1)] = 0;
  img.copy(raw, y * (SIZE * 4 + 1) + 1, y * SIZE * 4, (y + 1) * SIZE * 4);
}

const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(SIZE, 0);
ihdr.writeUInt32BE(SIZE, 4);
ihdr[8] = 8; // bit depth
ihdr[9] = 6; // color type: RGBA
// compression / filter / interlace methods default to 0

mkdirSync(dirname(outFile), { recursive: true });
writeFileSync(
  outFile,
  Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]),
);
console.log(`[generate-icon] wrote placeholder icon → ${outFile}`);
