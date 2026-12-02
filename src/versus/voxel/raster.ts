/**
 * Voxel models to pixels: every filled cell drawn as a little isometric cube,
 * back to front, three faces each (top lit, the two sides shaded).
 *
 * Used two ways:
 *  - drawModel(): straight onto a canvas, every frame, for the big turning
 *    model on the army screen;
 *  - spriteFor(): baked once into an offscreen canvas per unit type, pose,
 *    facing, side and zoom step, then blitted for each of a thousand men.
 *
 * The projection matches IsoCamera: screen x = (u - v) a, screen y =
 * ((u + v) / 2 - z) a, where a is pixels per world unit and (u, v) the
 * view-relative plan position. Rotations other than quarter turns move the
 * cube centres but keep the cubes upright; at sprite sizes that reads as a
 * clean voxel figure turned to face its way.
 */

import { EMPTY, TEAM, TEAM_DARK, type Rgb, type VoxelModel } from "./model.ts";
import { unitModel, UNIT_ANCHOR, type Pose } from "./units.ts";
import type { UnitTypeId } from "../../content/unit-types.ts";

/** Coat and trim for each side, as the viewer sees it. */
export type Livery = { readonly coat: Rgb; readonly trim: Rgb };

export const FRIEND: Livery = { coat: [62, 110, 184], trim: [34, 58, 104] };
export const FOE: Livery = { coat: [196, 72, 52], trim: [116, 38, 30] };

/** World units per model cell. A man (about 15 cells high) stands about as tall as the ranks are apart. */
export const VOXEL_WORLD = 1.05;

/** Face brightness: lit top, the right-hand side, the left-hand side. */
const SHADE_TOP = 1.0;
const SHADE_U = 0.78;
const SHADE_V = 0.6;

type Face = { depth: number; pts: number[]; rgb: Rgb; k: number };

/**
 * The polygons that draw `model`, facing `yaw` radians (view-relative), at
 * `a` pixels per world unit, with the model anchor at (0, 0) on the ground.
 * Pure: no canvas needed (the tests call it under Node).
 */
export function modelFaces(model: VoxelModel, yaw: number, a: number, livery: Livery, cellWorld = VOXEL_WORLD, anchor = UNIT_ANCHOR): Face[] {
  const c = Math.cos(yaw);
  const s = Math.sin(yaw);
  // Off a quarter turn the cubes sit a little apart; swell them to close the gaps.
  const offAxis = Math.abs(Math.sin(2 * yaw)) > 1e-6;
  const h = 0.5 * (offAxis ? 1.18 : 1.0) * cellWorld;
  const faces: Face[] = [];
  const { sx, sy, sz } = model;
  for (let z = 0; z < sz; z++) {
    for (let y = 0; y < sy; y++) {
      for (let x = 0; x < sx; x++) {
        const cell = model.cells[x + y * sx + z * sx * sy];
        if (cell === EMPTY) continue;
        const up = model.get(x, y, z + 1) !== EMPTY;
        // Fully buried cells are never seen.
        if (up && z > 0 && model.get(x, y, z - 1) !== EMPTY && model.get(x + 1, y, z) !== EMPTY &&
          model.get(x - 1, y, z) !== EMPTY && model.get(x, y + 1, z) !== EMPTY && model.get(x, y - 1, z) !== EMPTY) continue;
        const lx = (x + 0.5 - anchor.x) * cellWorld;
        const ly = (y + 0.5 - anchor.y) * cellWorld;
        const u = lx * c - ly * s;
        const v = lx * s + ly * c;
        const zc = (z + 0.5) * cellWorld;
        const rgb = cell === TEAM ? livery.coat : cell === TEAM_DARK ? livery.trim : model.palette[cell];
        const glow = model.glow.has(x + y * sx + z * sx * sy);
        const P = (du: number, dv: number, dz: number): [number, number] => {
          const uu = u + du;
          const vv = v + dv;
          return [(uu - vv) * a, ((uu + vv) / 2 - (zc + dz)) * a];
        };
        const depth = u + v + zc * 0.001;
        const t0 = P(-h, -h, h), t1 = P(h, -h, h), t2 = P(h, h, h), t3 = P(-h, h, h);
        const b1 = P(h, -h, -h), b2 = P(h, h, -h), b3 = P(-h, h, -h);
        // A slight darkening under an overhang gives the figure its shape.
        const ao = up ? 0.9 : 1;
        faces.push({ depth, pts: [t1[0], t1[1], t2[0], t2[1], b2[0], b2[1], b1[0], b1[1]], rgb, k: glow ? 1.15 : SHADE_U * ao });
        faces.push({ depth, pts: [t3[0], t3[1], t2[0], t2[1], b2[0], b2[1], b3[0], b3[1]], rgb, k: glow ? 1.1 : SHADE_V * ao });
        if (!up) faces.push({ depth, pts: [t0[0], t0[1], t1[0], t1[1], t2[0], t2[1], t3[0], t3[1]], rgb, k: glow ? 1.3 : SHADE_TOP });
      }
    }
  }
  // Painter's order: far cubes first. Stable within a cube (sides, then top).
  faces.sort((p, q) => p.depth - q.depth);
  return faces;
}

function css(rgb: Rgb, k: number): string {
  return "rgb(" + Math.min(255, Math.round(rgb[0] * k)) + "," + Math.min(255, Math.round(rgb[1] * k)) + "," +
    Math.min(255, Math.round(rgb[2] * k)) + ")";
}

/** Draw a model straight onto a canvas with its anchor at (ox, oy). */
export function drawModel(
  ctx: CanvasRenderingContext2D, model: VoxelModel, yaw: number, a: number, ox: number, oy: number,
  livery: Livery, cellWorld = VOXEL_WORLD, anchor = UNIT_ANCHOR,
): void {
  const faces = modelFaces(model, yaw, a, livery, cellWorld, anchor);
  // Hairline seams between same-coloured faces vanish if each face is also stroked.
  const seam = a * cellWorld < 3 ? 0.6 : 0;
  ctx.lineJoin = "round";
  for (const f of faces) {
    const p = f.pts;
    ctx.beginPath();
    ctx.moveTo(ox + p[0], oy + p[1]);
    ctx.lineTo(ox + p[2], oy + p[3]);
    ctx.lineTo(ox + p[4], oy + p[5]);
    ctx.lineTo(ox + p[6], oy + p[7]);
    ctx.closePath();
    const fill = css(f.rgb, f.k);
    ctx.fillStyle = fill;
    ctx.fill();
    if (seam > 0) {
      ctx.strokeStyle = fill;
      ctx.lineWidth = seam;
      ctx.stroke();
    }
  }
}

/** Pixel bounds of a model drawn at the origin. */
export function modelBounds(model: VoxelModel, yaw: number, a: number, cellWorld = VOXEL_WORLD, anchor = UNIT_ANCHOR): { x0: number; y0: number; x1: number; y1: number } {
  const faces = modelFaces(model, yaw, a, FRIEND, cellWorld, anchor);
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const f of faces) {
    for (let i = 0; i < 8; i += 2) {
      x0 = Math.min(x0, f.pts[i]); x1 = Math.max(x1, f.pts[i]);
      y0 = Math.min(y0, f.pts[i + 1]); y1 = Math.max(y1, f.pts[i + 1]);
    }
  }
  return { x0, y0, x1, y1 };
}

/** A baked sprite and where the soldier's foot point sits in it. */
export type Sprite = { readonly canvas: HTMLCanvasElement | OffscreenCanvas; readonly ox: number; readonly oy: number };

/** Facings a sprite is baked at. Eight reads as smooth at battle sizes. */
export const SPRITE_DIRS = 8;

/** Zoom steps sprites are baked at, in pixels per world unit. */
export function scaleBucket(a: number): number {
  return Math.max(0.5, Math.round(a * 4) / 4);
}

type Canvas2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

/**
 * A canvas to bake into. A DOM canvas wherever there is a document: drawing
 * from an OffscreenCanvas costs ~0.25 ms per drawImage in Chromium (measured:
 * 1200 draws, 3170 ms vs 16 ms from an element canvas). OffscreenCanvas only
 * where there is no DOM (the headless render check).
 */
function makeCanvas(w: number, h: number): { canvas: HTMLCanvasElement | OffscreenCanvas; ctx: Canvas2D } {
  if (typeof document !== "undefined") {
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("voxel: no 2d context");
    return { canvas, ctx };
  }
  const canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("voxel: no 2d context");
  return { canvas, ctx };
}

/** Bake any model (a tree, a flag) to a sprite. */
export function bakeSprite(model: VoxelModel, yaw: number, a: number, livery: Livery, cellWorld = VOXEL_WORLD, anchor = UNIT_ANCHOR): Sprite {
  const b = modelBounds(model, yaw, a, cellWorld, anchor);
  const pad = 2;
  const w = Math.max(1, Math.ceil(b.x1 - b.x0) + pad * 2);
  const h = Math.max(1, Math.ceil(b.y1 - b.y0) + pad * 2);
  const { canvas, ctx } = makeCanvas(w, h);
  const ox = pad - b.x0;
  const oy = pad - b.y0;
  drawModel(ctx as CanvasRenderingContext2D, model, yaw, a, ox, oy, livery, cellWorld, anchor);
  return { canvas, ox, oy };
}

const sprites = new Map<string, Sprite>();
let spriteBytes = 0;
const SPRITE_BUDGET = 96 * 1024 * 1024;

/**
 * The sprite for a man of `type` in `pose`, facing `dir` (0..SPRITE_DIRS-1,
 * view-relative), for a side, at scale bucket `a`. Baked on first use.
 */
export function spriteFor(type: UnitTypeId, pose: Pose, dir: number, friend: boolean, a: number): Sprite {
  const key = type + "|" + pose + "|" + dir + "|" + (friend ? 1 : 0) + "|" + a;
  let sp = sprites.get(key);
  if (!sp) {
    if (spriteBytes > SPRITE_BUDGET) {
      // A long session zoomed in and out through every step: start again rather than grow forever.
      sprites.clear();
      spriteBytes = 0;
    }
    sp = bakeSprite(unitModel(type, pose), (dir / SPRITE_DIRS) * Math.PI * 2, a, friend ? FRIEND : FOE);
    spriteBytes += sp.canvas.width * sp.canvas.height * 4;
    sprites.set(key, sp);
  }
  return sp;
}

/** Nearest baked facing for a view-relative yaw. */
export function dirFor(yaw: number): number {
  const t = yaw / (Math.PI * 2);
  return ((Math.round(t * SPRITE_DIRS) % SPRITE_DIRS) + SPRITE_DIRS) % SPRITE_DIRS;
}
