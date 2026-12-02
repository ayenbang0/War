/**
 * The battlefield as voxel columns.
 *
 * Every tile is a column of earth whose top is the tile's height, coloured by
 * what the ground is, split 2x2 so the surface reads as blocks rather than
 * flat paint. Water sits a step below the bank, mountains stand as tall rock
 * stacks, walls and palisades rise from the ground. Trees and rocks are not
 * columns: they are props (props.ts), sorted in with the men so a company can
 * march through a wood.
 *
 * Columns are baked into chunk canvases per camera quarter and zoom step and
 * re-baked only when a tile in the chunk changes (a bridge burns, a wood is
 * felled). Drawing the field is then a handful of drawImage calls.
 */

import { Terrain, TILE_SIZE, type TerrainGrid, type TerrainType } from "../sim/terrain.ts";
import type { IsoCamera } from "./iso-camera.ts";

/** World units per height step. Four steps make a tile's width. */
export const STEP = 4;

type Rgb = [number, number, number];

const TOP: Record<number, Rgb> = {
  [Terrain.Plain]: [126, 170, 88],
  [Terrain.Forest]: [92, 138, 70],
  [Terrain.Hill]: [146, 160, 92],
  [Terrain.Water]: [70, 130, 176],
  [Terrain.Bridge]: [150, 108, 64],
  [Terrain.Fortification]: [140, 132, 120],
  [Terrain.Mountain]: [128, 122, 116],
  [Terrain.Marsh]: [104, 128, 86],
  [Terrain.Road]: [196, 170, 120],
  [Terrain.Scree]: [160, 150, 134],
  [Terrain.Wall]: [150, 144, 134],
  [Terrain.Gate]: [126, 92, 60],
  [Terrain.Palisade]: [140, 104, 64],
  [Terrain.Rubble]: [164, 154, 136],
  [Terrain.Clearing]: [150, 154, 96],
  [Terrain.GateOpen]: [180, 160, 120],
};

/** Side faces are earth, except where the column is built (stone, timber) or rock. */
function sideColour(t: TerrainType): Rgb {
  switch (t) {
    case Terrain.Mountain: case Terrain.Scree: return [112, 106, 100];
    case Terrain.Wall: case Terrain.Fortification: case Terrain.Rubble: return [128, 122, 112];
    case Terrain.Gate: case Terrain.GateOpen: case Terrain.Palisade: case Terrain.Bridge: return [112, 80, 50];
    case Terrain.Water: return [60, 104, 140];
    default: return [128, 96, 64];
  }
}

/** Integer hash for stable per-tile jitter. */
function hash(i: number, k: number): number {
  let h = (i * 374761393 + k * 668265263) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/**
 * Height of a tile's column top, in world units. Water sits a step below
 * the lowest bank; built and rocky tiles stand above the ground they are on.
 */
export function tileHeight(grid: TerrainGrid, tx: number, ty: number): number {
  if (!grid.inBounds(tx, ty)) return 0;
  const i = ty * grid.width + tx;
  const t = grid.type[i] as TerrainType;
  const base = Math.round((grid.elevation[i] / 255) * 9) * STEP;
  switch (t) {
    case Terrain.Water: return Math.max(0, base - STEP * 2);
    case Terrain.Bridge: return base + STEP;
    case Terrain.Mountain: return base + STEP * (6 + Math.floor(hash(i, 3) * 4));
    case Terrain.Wall: return base + STEP * 6;
    case Terrain.Gate: return base + STEP * 5;
    case Terrain.Palisade: return base + STEP * 4;
    case Terrain.Fortification: return base + STEP * 2;
    case Terrain.Scree: return base + STEP * Math.floor(hash(i, 5) * 2);
    case Terrain.Marsh: return Math.max(0, base - STEP);
    default: return base;
  }
}

/** Height men stand at on a world point: the ground, not the top of an impassable wall. */
export function groundHeight(grid: TerrainGrid, x: number, y: number): number {
  return tileHeight(grid, Math.floor(x / TILE_SIZE), Math.floor(y / TILE_SIZE));
}

function css(c: Rgb, k: number): string {
  return "rgb(" + Math.max(0, Math.min(255, Math.round(c[0] * k))) + "," + Math.max(0, Math.min(255, Math.round(c[1] * k))) + "," +
    Math.max(0, Math.min(255, Math.round(c[2] * k))) + ")";
}

export const CHUNK_TILES = 16;

type Baked = { canvas: HTMLCanvasElement | OffscreenCanvas; ox: number; oy: number; revision: number; scale: number };

/** Pixel-per-world-unit steps chunks are baked at; the nearest step at or above the view is used. */
const SCALES = [0.3, 0.45, 0.7, 1.0, 1.5, 2.2];
const MAX_CHUNKS = 64;
/**
 * A chunk canvas is width x height x 4 bytes, and at the closest zoom step one
 * is ~10 MB, so the count alone would let the cache grow past half a gigabyte.
 */
const MAX_CHUNK_BYTES = 160 * 1024 * 1024;

/** A DOM canvas wherever there is a document (OffscreenCanvas sources are ~200x slower to drawImage from); Offscreen only headless. */
export function newCanvas(w: number, h: number): { canvas: HTMLCanvasElement | OffscreenCanvas; ctx: CanvasRenderingContext2D } {
  if (typeof document !== "undefined") {
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    return { canvas, ctx: canvas.getContext("2d") as CanvasRenderingContext2D };
  }
  const canvas = new OffscreenCanvas(w, h);
  return { canvas, ctx: canvas.getContext("2d") as unknown as CanvasRenderingContext2D };
}

/** Quarter-turn rotation of tile offsets about the origin, matching IsoCamera. */
function rot(q: number, x: number, y: number): [number, number] {
  switch (q & 3) {
    case 0: return [x, y];
    case 1: return [y, -x];
    case 2: return [-x, -y];
    default: return [-y, x];
  }
}

export class TerrainVoxels {
  private readonly grid: TerrainGrid;
  private readonly heights: Int16Array;
  private readonly baked = new Map<string, Baked>();
  private readonly chunkRev: Uint32Array;
  private readonly cw: number;
  private readonly ch: number;
  private lastRevision = -1;
  private chunkBytes = 0;

  constructor(grid: TerrainGrid) {
    this.grid = grid;
    this.heights = new Int16Array(grid.width * grid.height);
    this.cw = Math.ceil(grid.width / CHUNK_TILES);
    this.ch = Math.ceil(grid.height / CHUNK_TILES);
    this.chunkRev = new Uint32Array(this.cw * this.ch);
    this.refreshHeights();
  }

  /** Column top of a tile (cached). */
  height(tx: number, ty: number): number {
    if (tx < 0 || ty < 0 || tx >= this.grid.width || ty >= this.grid.height) return 0;
    return this.heights[ty * this.grid.width + tx];
  }

  /** Ground height at a world point. */
  heightAtWorld(x: number, y: number): number {
    const t = this.grid.type[Math.floor(y / TILE_SIZE) * this.grid.width + Math.floor(x / TILE_SIZE)] as TerrainType;
    const h = this.height(Math.floor(x / TILE_SIZE), Math.floor(y / TILE_SIZE));
    // Nobody stands on top of a wall or a mountain; draw the men at the foot.
    if (t === Terrain.Mountain || t === Terrain.Wall || t === Terrain.Gate || t === Terrain.Palisade) {
      return Math.round((this.grid.elevation[Math.floor(y / TILE_SIZE) * this.grid.width + Math.floor(x / TILE_SIZE)] / 255) * 9) * STEP;
    }
    return h;
  }

  private refreshHeights(): void {
    const g = this.grid;
    for (let ty = 0; ty < g.height; ty++) {
      for (let tx = 0; tx < g.width; tx++) this.heights[ty * g.width + tx] = tileHeight(g, tx, ty);
    }
    this.lastRevision = g.revision;
  }

  /** Re-read changed tiles and mark their chunks (and the neighbours whose sides they show) dirty. */
  sync(): void {
    const g = this.grid;
    if (g.revision === this.lastRevision) return;
    const since = this.lastRevision;
    this.lastRevision = g.revision;
    for (let i = 0; i < g.width * g.height; i++) {
      if (g.tileRevision[i] <= since) continue;
      const tx = i % g.width;
      const ty = (i - tx) / g.width;
      this.heights[i] = tileHeight(g, tx, ty);
      for (const [dx, dy] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const cx = Math.floor((tx + dx) / CHUNK_TILES);
        const cy = Math.floor((ty + dy) / CHUNK_TILES);
        if (cx >= 0 && cy >= 0 && cx < this.cw && cy < this.ch) this.chunkRev[cy * this.cw + cx] = g.revision;
      }
    }
  }

  /** Draw every chunk on screen, back to front. */
  draw(ctx: CanvasRenderingContext2D, cam: IsoCamera): void {
    this.sync();
    const a = cam.zoom * 0.75;
    const scale = SCALES.find((s) => s >= a * 0.98) ?? SCALES[SCALES.length - 1];
    const k = a / scale;
    const b = cam.bounds(CHUNK_TILES * TILE_SIZE * 0.5);
    const list: { cx: number; cy: number; d: number }[] = [];
    for (let cy = 0; cy < this.ch; cy++) {
      for (let cx = 0; cx < this.cw; cx++) {
        const x0 = cx * CHUNK_TILES * TILE_SIZE;
        const y0 = cy * CHUNK_TILES * TILE_SIZE;
        const x1 = x0 + CHUNK_TILES * TILE_SIZE;
        const y1 = y0 + CHUNK_TILES * TILE_SIZE;
        if (x1 < b.x0 || x0 > b.x1 || y1 < b.y0 || y0 > b.y1) continue;
        list.push({ cx, cy, d: cam.depth(x0 + (x1 - x0) / 2, y0 + (y1 - y0) / 2) });
      }
    }
    list.sort((p, q) => p.d - q.d);
    const smooth = ctx.imageSmoothingEnabled;
    ctx.imageSmoothingEnabled = k < 0.999;
    for (const c of list) {
      const baked = this.chunk(c.cx, c.cy, cam.quarter, scale);
      // The chunk's origin tile corner (its local 0,0,0) lands here on screen.
      const o = cam.project(c.cx * CHUNK_TILES * TILE_SIZE, c.cy * CHUNK_TILES * TILE_SIZE, 0);
      ctx.drawImage(
        baked.canvas as CanvasImageSource,
        o.sx - baked.ox * k, o.sy - baked.oy * k, baked.canvas.width * k, baked.canvas.height * k,
      );
    }
    ctx.imageSmoothingEnabled = smooth;
  }

  private chunk(cx: number, cy: number, quarter: number, scale: number): Baked {
    const key = cx + "," + cy + "," + quarter + "," + scale;
    const rev = this.chunkRev[cy * this.cw + cx];
    let b = this.baked.get(key);
    if (b && b.revision === rev) {
      // Refresh LRU position.
      this.baked.delete(key);
      this.baked.set(key, b);
      return b;
    }
    if (b) this.chunkBytes -= b.canvas.width * b.canvas.height * 4;
    b = this.bake(cx, cy, quarter, scale, rev);
    this.baked.delete(key);
    this.baked.set(key, b);
    this.chunkBytes += b.canvas.width * b.canvas.height * 4;
    // Evict least-recently-used, never the chunk just baked.
    while ((this.baked.size > MAX_CHUNKS || this.chunkBytes > MAX_CHUNK_BYTES) && this.baked.size > 1) {
      const oldest = this.baked.keys().next().value as string;
      const gone = this.baked.get(oldest) as Baked;
      this.chunkBytes -= gone.canvas.width * gone.canvas.height * 4;
      this.baked.delete(oldest);
    }
    return b;
  }

  /**
   * Bake one chunk: every column, back to front in the rotated view, each
   * as a top (2x2 checker) and the two sides it shows down to its neighbours.
   */
  private bake(cx: number, cy: number, quarter: number, a: number, revision: number): Baked {
    const g = this.grid;
    const T = TILE_SIZE;
    const tx0 = cx * CHUNK_TILES;
    const ty0 = cy * CHUNK_TILES;
    const tx1 = Math.min(g.width, tx0 + CHUNK_TILES);
    const ty1 = Math.min(g.height, ty0 + CHUNK_TILES);
    // Local projection: chunk corner at the origin, quarter-turned like the camera.
    const P = (wx: number, wy: number, z: number): [number, number] => {
      const [u, v] = rot(quarter, wx - tx0 * T, wy - ty0 * T);
      return [(u - v) * a, ((u + v) / 2 - z) * a];
    };
    // Bounds.
    let maxH = 0;
    for (let ty = ty0; ty < ty1; ty++) for (let tx = tx0; tx < tx1; tx++) maxH = Math.max(maxH, this.height(tx, ty));
    const corners = [P(tx0 * T, ty0 * T, 0), P(tx1 * T, ty0 * T, 0), P(tx0 * T, ty1 * T, 0), P(tx1 * T, ty1 * T, 0)];
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (const [px, py] of corners) {
      x0 = Math.min(x0, px); x1 = Math.max(x1, px);
      y0 = Math.min(y0, py - (maxH + 2) * a); y1 = Math.max(y1, py + 2 * STEP * a);
    }
    const ox = Math.ceil(-x0) + 2;
    const oy = Math.ceil(-y0) + 2;
    const w = Math.ceil(x1 - x0) + 4;
    const h = Math.ceil(y1 - y0) + 4;
    const { canvas, ctx } = newCanvas(Math.max(1, w), Math.max(1, h));
    // Tiles in painter's order for this quarter.
    const tiles: { tx: number; ty: number; d: number }[] = [];
    for (let ty = ty0; ty < ty1; ty++) {
      for (let tx = tx0; tx < tx1; tx++) {
        const [u, v] = rot(quarter, tx, ty);
        tiles.push({ tx, ty, d: u + v });
      }
    }
    tiles.sort((p, q) => p.d - q.d);
    // The two neighbours whose sides face the viewer: +u and +v in view space.
    const inv = (du: number, dv: number): [number, number] => rot((4 - quarter) & 3, du, dv);
    const [ux, uy] = inv(1, 0);
    const [vx, vy] = inv(0, 1);
    const poly = (pts: [number, number][], fill: string): void => {
      ctx.beginPath();
      ctx.moveTo(ox + pts[0][0], oy + pts[0][1]);
      for (let i = 1; i < pts.length; i++) ctx.lineTo(ox + pts[i][0], oy + pts[i][1]);
      ctx.closePath();
      ctx.fillStyle = fill;
      ctx.fill();
      ctx.strokeStyle = fill;
      ctx.lineWidth = 0.6;
      ctx.stroke();
    };
    for (const { tx, ty } of tiles) {
      const i = ty * g.width + tx;
      const t = g.type[i] as TerrainType;
      const z = this.height(tx, ty);
      const top = TOP[t] ?? TOP[Terrain.Plain];
      const side = sideColour(t);
      const j = 0.94 + hash(i, 1) * 0.1;
      // Sides: drop from this top to each front neighbour's top (or to a floor below the map edge).
      const floor = -STEP * 2;
      for (const [nx, ny, shade] of [[tx + ux, ty + uy, 0.74], [tx + vx, ty + vy, 0.58]] as const) {
        const nz = g.inBounds(nx, ny) ? this.height(nx, ny) : floor;
        if (nz >= z) continue;
        // The shared edge between this tile and the neighbour.
        let ax: number, ay: number, bx: number, by: number;
        if (nx !== tx) {
          ax = bx = (nx > tx ? tx + 1 : tx) * T;
          ay = ty * T; by = (ty + 1) * T;
        } else {
          ay = by = (ny > ty ? ty + 1 : ty) * T;
          ax = tx * T; bx = (tx + 1) * T;
        }
        const p0 = P(ax, ay, z), p1 = P(bx, by, z), p2 = P(bx, by, nz), p3 = P(ax, ay, nz);
        poly([p0, p1, p2, p3], css(side, shade * j));
        // Earth strata: a darker band every two steps, so tall faces read as stacked blocks.
        if (z - nz > STEP * 2) {
          ctx.strokeStyle = css(side, shade * j * 0.86);
          ctx.lineWidth = Math.max(0.5, a * 0.5);
          for (let s = z - STEP * 2; s > nz; s -= STEP * 2) {
            const q0 = P(ax, ay, s), q1 = P(bx, by, s);
            ctx.beginPath();
            ctx.moveTo(ox + q0[0], oy + q0[1]);
            ctx.lineTo(ox + q1[0], oy + q1[1]);
            ctx.stroke();
          }
        }
      }
      // Top: four sub-blocks with a little checker and per-block jitter.
      const half = T / 2;
      for (let sy = 0; sy < 2; sy++) {
        for (let sx = 0; sx < 2; sx++) {
          const k = j * ((sx + sy) % 2 === 0 ? 1.0 : 0.955) * (0.97 + hash(i, 10 + sx + sy * 2) * 0.06);
          const bx = tx * T + sx * half;
          const by = ty * T + sy * half;
          poly([P(bx, by, z), P(bx + half, by, z), P(bx + half, by + half, z), P(bx, by + half, z)], css(top, k));
        }
      }
      if (t === Terrain.Water) {
        // A glint on the water, fixed per tile.
        if (hash(i, 7) < 0.25) {
          const gx = tx * T + 6 + hash(i, 8) * 18;
          const gy = ty * T + 6 + hash(i, 9) * 18;
          poly([P(gx, gy, z), P(gx + 6, gy, z), P(gx + 6, gy + 2, z), P(gx, gy + 2, z)], "rgba(220,240,255,0.55)");
        }
      } else if (t === Terrain.Wall || t === Terrain.Fortification) {
        // Crenellations along the top.
        for (let s = 0; s < 4; s += 2) {
          const bx = tx * T + s * (T / 4);
          poly([P(bx, ty * T, z + STEP), P(bx + T / 4, ty * T, z + STEP), P(bx + T / 4, ty * T + T / 4, z + STEP), P(bx, ty * T + T / 4, z + STEP)], css(top, 1.05));
        }
      }
    }
    return { canvas, ox, oy, revision, scale: a };
  }
}
