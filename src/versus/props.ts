/**
 * Things that stand on the ground and are drawn in among the men: trees in a
 * wood, stumps in a clearing, stones on scree and rubble. Each is a small
 * voxel model, baked to a sprite per camera quarter and zoom step, in three
 * light levels so a wood under fog reads as remembered, not as seen.
 *
 * Placement is fixed per tile from a hash, never random, so the same wood
 * looks the same on both machines and after every redraw.
 */

import { Terrain, TILE_SIZE, type TerrainGrid, type TerrainType } from "../sim/terrain.ts";
import { VoxelModel } from "./voxel/model.ts";
import { bakeSprite, FRIEND, scaleBucket, type Sprite } from "./voxel/raster.ts";

export type PropKind = "pine" | "oak" | "bush" | "stump" | "rock" | "boulder";

/** One prop on the field: where it stands and what it is. */
export type Prop = { readonly x: number; readonly y: number; readonly kind: PropKind; readonly variant: number; readonly tile: number };

function hash(i: number, k: number): number {
  let h = (i * 374761393 + k * 668265263) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

const TRUNK = "#6b4426";
const TRUNK_DARK = "#4f311b";
const PINE = ["#2f6b3c", "#3a7d45", "#28593a"];
const OAK = ["#4e8a3a", "#5d9a42", "#447a33"];
const STONE = ["#8e8a82", "#a19c92", "#77736c"];

/** Models are built once per kind and variant. Props face +x like the men. */
const models = new Map<string, VoxelModel>();

function build(kind: PropKind, variant: number): VoxelModel {
  switch (kind) {
    case "pine": {
      const m = new VoxelModel(9, 9, 16);
      m.box(4, 4, 0, 4, 4, 3, TRUNK);
      const g = PINE[variant % PINE.length];
      const tiers = 3 + (variant % 2);
      let z = 3;
      for (let t = 0; t < tiers; t++) {
        const r = 4 - t;
        for (let dz = 0; dz < 3; dz++) {
          const rr = Math.max(0, r - Math.floor(dz / 2));
          m.box(4 - rr, 4 - rr, z + dz, 4 + rr, 4 + rr, z + dz, dz === 0 ? g : PINE[(variant + 1) % PINE.length]);
        }
        z += 3;
      }
      m.box(4, 4, z, 4, 4, z + 1, g);
      return m;
    }
    case "oak": {
      const m = new VoxelModel(11, 11, 13);
      m.box(5, 5, 0, 5, 5, 4, TRUNK);
      m.box(4, 5, 3, 4, 5, 4, TRUNK_DARK);
      const g = OAK[variant % OAK.length];
      const g2 = OAK[(variant + 1) % OAK.length];
      m.box(2, 2, 5, 8, 8, 9, g);
      m.box(1, 3, 6, 9, 7, 8, g);
      m.box(3, 1, 6, 7, 9, 8, g2);
      m.box(3, 3, 10, 7, 7, 11, g2);
      // Thin the corners so the crown reads round.
      for (const [x, y] of [[2, 2], [8, 2], [2, 8], [8, 8]]) { m.set(x, y, 5, 0); m.set(x, y, 9, 0); }
      return m;
    }
    case "bush": {
      const m = new VoxelModel(6, 6, 4);
      m.box(1, 1, 0, 4, 4, 2, OAK[variant % OAK.length]);
      m.box(2, 2, 3, 3, 3, 3, OAK[(variant + 2) % OAK.length]);
      return m;
    }
    case "stump": {
      const m = new VoxelModel(5, 5, 3);
      m.box(1, 1, 0, 3, 3, 1, TRUNK);
      m.box(2, 2, 2, 2, 2, 2, "#c9a36a");
      if (variant % 2 === 0) m.box(3, 1, 0, 4, 1, 0, TRUNK_DARK);
      return m;
    }
    case "rock": {
      const m = new VoxelModel(5, 5, 3);
      m.box(1, 1, 0, 3, 3, 0, STONE[variant % 3]);
      m.box(1, 2, 1, 2, 3, 1, STONE[(variant + 1) % 3]);
      if (variant % 2) m.set(2, 2, 2, STONE[(variant + 2) % 3]);
      return m;
    }
    case "boulder": {
      const m = new VoxelModel(8, 8, 6);
      m.box(1, 1, 0, 6, 6, 2, STONE[variant % 3]);
      m.box(2, 2, 3, 5, 5, 4, STONE[(variant + 1) % 3]);
      m.box(3, 2, 5, 4, 4, 5, STONE[(variant + 2) % 3]);
      return m;
    }
  }
}

function modelFor(kind: PropKind, variant: number): VoxelModel {
  const key = kind + variant;
  let m = models.get(key);
  if (!m) {
    m = build(kind, variant);
    models.set(key, m);
  }
  return m;
}

/** World units per voxel, per kind: trees are bigger than men, stones smaller. */
const CELL: Record<PropKind, number> = { pine: 2.6, oak: 2.6, bush: 2.2, stump: 2.0, rock: 2.0, boulder: 2.4 };

/** The props a tile of this ground carries. */
export function propsForTile(grid: TerrainGrid, tx: number, ty: number): Prop[] {
  const i = ty * grid.width + tx;
  const t = grid.type[i] as TerrainType;
  const out: Prop[] = [];
  const T = TILE_SIZE;
  const at = (k: number, kind: PropKind): void => {
    out.push({
      x: tx * T + 6 + hash(i, k) * (T - 12),
      y: ty * T + 6 + hash(i, k + 31) * (T - 12),
      kind, variant: Math.floor(hash(i, k + 57) * 6), tile: i,
    });
  };
  switch (t) {
    case Terrain.Forest: {
      at(1, hash(i, 90) < 0.55 ? "pine" : "oak");
      if (hash(i, 91) < 0.35) at(2, "bush");
      break;
    }
    case Terrain.Clearing: if (hash(i, 92) < 0.7) at(3, "stump"); break;
    case Terrain.Scree: if (hash(i, 93) < 0.6) at(4, "rock"); break;
    case Terrain.Rubble: at(5, hash(i, 94) < 0.5 ? "boulder" : "rock"); break;
    case Terrain.Hill: if (hash(i, 95) < 0.06) at(6, "rock"); break;
    case Terrain.Plain: if (hash(i, 96) < 0.025) at(7, "bush"); break;
    default: break;
  }
  return out;
}

/** Light levels a prop is baked at: seen now, remembered, never seen. */
export const LIT = 0;
export const DIM = 1;
export const DARK = 2;
const VEIL = ["", "rgba(48, 40, 30, 0.34)", "rgba(36, 30, 22, 0.74)"];

const sprites = new Map<string, Sprite>();
let spriteCount = 0;

/**
 * The sprite of a prop for the camera's quarter (props turn with the view)
 * at a zoom step, in a light level.
 */
export function propSprite(p: Prop, quarter: number, a: number, light: number): { sprite: Sprite; scale: number } {
  const bucket = scaleBucket(a);
  const key = p.kind + p.variant + "|" + quarter + "|" + bucket + "|" + light;
  let sp = sprites.get(key);
  if (!sp) {
    if (spriteCount > 4000) {
      sprites.clear();
      spriteCount = 0;
    }
    const model = modelFor(p.kind, p.variant);
    const yaw = (p.variant * Math.PI) / 2 - quarter * (Math.PI / 2);
    sp = bakeSprite(model, yaw, bucket, FRIEND, CELL[p.kind], { x: model.sx / 2, y: model.sy / 2 });
    if (light > 0) {
      const ctx = (sp.canvas as HTMLCanvasElement).getContext("2d") as CanvasRenderingContext2D | null;
      if (ctx) {
        ctx.globalCompositeOperation = "source-atop";
        ctx.fillStyle = VEIL[light];
        ctx.fillRect(0, 0, sp.canvas.width, sp.canvas.height);
        ctx.globalCompositeOperation = "source-over";
      }
    }
    sprites.set(key, sp);
    spriteCount++;
  }
  return { sprite: sp, scale: a / bucket };
}

/**
 * Every prop on the field, bucketed by tile so a felled wood can be re-read
 * tile by tile when the terrain changes.
 */
export class PropField {
  private readonly grid: TerrainGrid;
  private byTile: (Prop[] | null)[];
  private revision: number;

  constructor(grid: TerrainGrid) {
    this.grid = grid;
    this.byTile = new Array(grid.width * grid.height).fill(null);
    for (let ty = 0; ty < grid.height; ty++) {
      for (let tx = 0; tx < grid.width; tx++) {
        const p = propsForTile(grid, tx, ty);
        if (p.length > 0) this.byTile[ty * grid.width + tx] = p;
      }
    }
    this.revision = grid.revision;
  }

  /** Re-read tiles that changed since the last call. */
  sync(): void {
    const g = this.grid;
    if (g.revision === this.revision) return;
    const since = this.revision;
    this.revision = g.revision;
    for (let i = 0; i < g.width * g.height; i++) {
      if (g.tileRevision[i] <= since) continue;
      const p = propsForTile(g, i % g.width, Math.floor(i / g.width));
      this.byTile[i] = p.length > 0 ? p : null;
    }
  }

  /** Props on tiles inside a world-space box. */
  forEachIn(x0: number, y0: number, x1: number, y1: number, fn: (p: Prop) => void): void {
    const g = this.grid;
    const tx0 = Math.max(0, Math.floor(x0 / TILE_SIZE));
    const ty0 = Math.max(0, Math.floor(y0 / TILE_SIZE));
    const tx1 = Math.min(g.width - 1, Math.floor(x1 / TILE_SIZE));
    const ty1 = Math.min(g.height - 1, Math.floor(y1 / TILE_SIZE));
    for (let ty = ty0; ty <= ty1; ty++) {
      for (let tx = tx0; tx <= tx1; tx++) {
        const list = this.byTile[ty * g.width + tx];
        if (list) for (const p of list) fn(p);
      }
    }
  }
}
