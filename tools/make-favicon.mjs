/**
 * Draws the voxel logo, a block-letter W (public/favicon.svg, favicon-32.png,
 * apple-touch-icon.png). One description of the letter's cubes -- blue and red
 * strokes, the two sides, meeting in a gold centre -- rendered twice:
 * as SVG, and rasterised here (4x supersampled) into PNGs for browsers
 * that ignore SVG favicons. Run: node tools/make-favicon.mjs
 */
import { writeFileSync, mkdirSync } from "node:fs";
import { deflateSync } from "node:zlib";

const SIZE = 64;
const W = 8; // half a cube's width (true isometric cubes: side height H = W)
const H = 8;
const BG = [28, 38, 48];
const INK = [26, 18, 10];
/** Shades match the game's voxel renderer: lit top, right 0.78, left 0.6. */
const shade = (c, k) => c.map((v) => Math.min(255, Math.round(v * k)));
const BLUE = [74, 126, 204], RED = [214, 82, 58], GOLD = [240, 192, 70];
/**
 * A stepped fortress of voxels: a 3x3 base rising to a keep, so the isometric view
 * shows three big planes. The side facing the left is blue, the side facing the
 * right red, and the front spine where they meet is gold: two sides, one hill.
 */
const HEIGHT = [[1, 2, 1], [2, 3, 2], [1, 2, 1]];
const CUBES = [];
for (let i = 0; i < 3; i++)
  for (let j = 0; j < 3; j++)
    for (let k = 0; k < HEIGHT[i][j]; k++) CUBES.push({ i, j, k, c: j > i ? BLUE : i > j ? RED : GOLD });
// Painter's order: far (small i, j, k) first.
CUBES.sort((p, q) => p.i + p.j + p.k - (q.i + q.j + q.k));
const sxOf = (i, j) => (i - j) * W;
const syOf = (i, j, k) => ((i + j) * W) / 2 - k * H;
// Centre the drawing from its true screen bounds.
const xs = CUBES.flatMap((q) => [sxOf(q.i, q.j) - W, sxOf(q.i, q.j) + W]);
const ys = CUBES.flatMap((q) => [syOf(q.i, q.j, q.k), syOf(q.i, q.j, q.k) + W + H]);
const OX = SIZE / 2 - (Math.min(...xs) + Math.max(...xs)) / 2;
const OY = SIZE / 2 - (Math.min(...ys) + Math.max(...ys)) / 2;
/** The three faces of one cube as polygons, in drawing order. */
function faces({ i, j, k, c }) {
  const cx = OX + sxOf(i, j);
  const y = OY + syOf(i, j, k);
  const top = [[cx, y], [cx + W, y + W / 2], [cx, y + W], [cx - W, y + W / 2]];
  const left = [[cx - W, y + W / 2], [cx, y + W], [cx, y + W + H], [cx - W, y + W / 2 + H]];
  const right = [[cx, y + W], [cx + W, y + W / 2], [cx + W, y + W / 2 + H], [cx, y + W + H]];
  return [
    { pts: left, rgb: shade(c, 0.6) },
    { pts: right, rgb: shade(c, 0.78) },
    { pts: top, rgb: c },
  ];
}
const polys = CUBES.flatMap(faces);

// -- SVG ----------------------------------------------------------------------
const hex = (c) => "#" + c.map((v) => v.toString(16).padStart(2, "0")).join("");
const pts = (p) => p.map(([x, y]) => x.toFixed(2) + "," + y.toFixed(2)).join(" ");
const svg =
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${SIZE} ${SIZE}">\n` +
  `<rect width="${SIZE}" height="${SIZE}" rx="12" fill="${hex(BG)}"/>\n` +
  polys.map((f) => `<polygon points="${pts(f.pts)}" fill="${hex(f.rgb)}" stroke="${hex(INK)}" stroke-width="0.6" stroke-linejoin="round"/>`).join("\n") +
  `\n</svg>\n`;
mkdirSync("public", { recursive: true });
writeFileSync("public/favicon.svg", svg);

// -- PNG ----------------------------------------------------------------------
const SS = 4;
function inside(p, x, y) {
  let c = false;
  for (let a = 0, b = p.length - 1; a < p.length; b = a++) {
    const [xa, ya] = p[a], [xb, yb] = p[b];
    if (ya > y !== yb > y && x < ((xb - xa) * (y - ya)) / (yb - ya) + xa) c = !c;
  }
  return c;
}
function inRoundRect(x, y, r) {
  const dx = Math.max(r - x, 0, x - (SIZE - r)), dy = Math.max(r - y, 0, y - (SIZE - r));
  return dx * dx + dy * dy <= r * r;
}
function renderPx(px) {
  const scale = px / SIZE;
  const buf = Buffer.alloc(px * px * 4);
  for (let py = 0; py < px; py++) {
    for (let pxx = 0; pxx < px; pxx++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const x = (pxx + (sx + 0.5) / SS) / scale, y = (py + (sy + 0.5) / SS) / scale;
          if (!inRoundRect(x, y, 12)) continue;
          let col = BG;
          // Back to front: each polygon paints its fill, then its own ink edge, so
          // a later (nearer) polygon hides the edges of the ones behind it.
          for (const f of polys) {
            if (!inside(f.pts, x, y)) continue;
            col = f.rgb;
            const p = f.pts;
            for (let q = 0; q < p.length; q++) {
              const [x1, y1] = p[q], [x2, y2] = p[(q + 1) % p.length];
              const dx = x2 - x1, dy = y2 - y1, t = Math.max(0, Math.min(1, ((x - x1) * dx + (y - y1) * dy) / (dx * dx + dy * dy)));
              if (Math.hypot(x - (x1 + t * dx), y - (y1 + t * dy)) < 0.3) col = INK;
            }
          }
          r += col[0]; g += col[1]; b += col[2]; a++;
        }
      }
      const o = (py * px + pxx) * 4;
      if (a > 0) { buf[o] = r / a; buf[o + 1] = g / a; buf[o + 2] = b / a; }
      buf[o + 3] = Math.round((a / (SS * SS)) * 255);
    }
  }
  return buf;
}
const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc = (b) => { let c = 0xffffffff; for (const v of b) c = crcTable[(c ^ v) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const c = Buffer.alloc(4); c.writeUInt32BE(crc(td));
  return Buffer.concat([len, td, c]);
}
function png(px) {
  const rgba = renderPx(px);
  const raw = Buffer.alloc((px * 4 + 1) * px);
  for (let y = 0; y < px; y++) { raw[y * (px * 4 + 1)] = 0; rgba.copy(raw, y * (px * 4 + 1) + 1, y * px * 4, (y + 1) * px * 4); }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(px, 0); ihdr.writeUInt32BE(px, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw, { level: 9 })), chunk("IEND", Buffer.alloc(0))]);
}
writeFileSync("public/favicon-32.png", png(32));
writeFileSync("public/apple-touch-icon.png", png(180));
console.log("wrote public/favicon.svg, favicon-32.png, apple-touch-icon.png");
