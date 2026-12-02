/**
 * The main-menu backdrop: an interactive isometric voxel diorama behind the
 * menu screens.
 *
 * Two small armies of voxel soldiers (the battle's own baked sprites) march
 * toward each other across a hilly chunk of terrain, clash with sparks and
 * puffs, fall back and loop. The camera cuts through slow quarter-turns
 * (masked by a dip to night) while the grade drifts from day to dusk; the
 * player can drag to turn the view, wheel to zoom a little, click the ground
 * for a voxel burst, or hover a soldier to make him jump.
 *
 * Two halves: a pure deterministic march/clash state machine
 * (createMenuScene/stepMenuScene, seeded, tested headless) and
 * mountMenuScene, which owns a canvas, bakes the static terrain once per
 * camera turn, reuses the battle's soldier sprites, and stops its rAF loop
 * when the page hides or the host is disposed. If canvas/2d is unavailable
 * (a Node/headless context with no real canvas) it fails soft: the menu
 * works, there is just no diorama. That soft landing is an environment check
 * (typeof document / a missing 2d context), never error-swallowing around
 * the draw itself.
 */

import { cue } from "../audio/sound.ts";
import { onSettings, settings } from "../settings.ts";
import { unitModel, type Pose } from "../versus/voxel/units.ts";
import { drawModel, FRIEND, FOE, type Livery } from "../versus/voxel/raster.ts";
import { VoxelModel } from "../versus/voxel/model.ts";
import type { UnitTypeId } from "../content/unit-types.ts";

// -- pure march/clash state machine -------------------------------------------

/** One soldier on the diorama: which side, which rank file, how far along. */
export type MenuSoldier = {
  /** 0 = friend (marches +u), 1 = foe (marches −u). */
  readonly side: 0 | 1;
  /** Rank file across the field, 0..1. */
  readonly lane: number;
  /** Position along the march axis, 0 at the home edge, 1 at the far edge. */
  u: number;
  /** March speed in u per step. */
  readonly speed: number;
  /** Seconds of hop left (a hover greeting, or clash bounce). */
  hop: number;
  /** Per-soldier wobble seed so the line does not step as one. */
  readonly wobble: number;
};

export type MenuBurst = {
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
  maxLife: number;
  size: number;
  color: string;
  /**
   * When set, (x, y) are small offsets (in lift units) from this point on the
   * canvas, as fractions of its size: a click burst lands where it was made.
   * When absent, x is the rank file across the field (-1..1) and y is height
   * above the ground at the clash line.
   */
  anchor?: { readonly fx: number; readonly fy: number };
};

/** March Diagram: march -> clash -> rout -> march, the loser alternating. */
export type MenuPhase = "march" | "clash" | "rout";

export type MenuScene = {
  tick: number;
  phase: MenuPhase;
  phaseTick: number;
  /** Which side is currently winning the loop (alternates each cycle). */
  winner: 0 | 1;
  soldiers: MenuSoldier[];
  bursts: MenuBurst[];
};

/** How many steps each phase of the loop lasts. */
export const MENU_MARCH_TICKS = 320;
export const MENU_CLASH_TICKS = 130;
export const MENU_ROUT_TICKS = 210;
/** Cap: a backdrop, not the battle. */
export const MENU_SOLDIERS_PER_SIDE = 12;
export const MENU_MAX_BURSTS = 120;
/** How far upfield the lines start: on the grass, not past the edge. */
export const MENU_HOME_U_MIN = 0.16;
export const MENU_HOME_U_RANGE = 0.14;

/** A tiny local PRNG (mulberry32): the menu is not the sim, Math.random is
 * allowed there, but a seeded loop is testable. */
export function menuRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Build the opening tableau. Postcondition: two even lines, centre unmet. */
export function createMenuScene(seed = 1234): MenuScene {
  const rand = menuRandom(seed);
  const soldiers: MenuSoldier[] = [];
  for (let side = 0 as 0 | 1; side <= 1; side = (side + 1) as 0 | 1) {
    for (let i = 0; i < MENU_SOLDIERS_PER_SIDE; i++) {
      soldiers.push({
        side,
        lane: (i + 0.5) / MENU_SOLDIERS_PER_SIDE + (rand() - 0.5) * 0.02,
        u: MENU_HOME_U_MIN + rand() * MENU_HOME_U_RANGE,
        speed: 0.0011 + rand() * 0.0006,
        hop: 0,
        wobble: rand() * Math.PI * 2,
      });
    }
  }
  return { tick: 0, phase: "march", phaseTick: 0, winner: 0, soldiers, bursts: [] };
}

/**
 * Advance the tableau one fixed step. Marches both lines to the middle,
 * throws sparks through the clash, routs the loser, then resets the lines.
 * Deterministic for a seed: same steps in, same field out.
 */
export function stepMenuScene(s: MenuScene, rand: () => number): void {
  s.tick++;
  s.phaseTick++;
  if (s.phase === "march") {
    for (const m of s.soldiers) m.u += m.speed;
    if (s.phaseTick >= MENU_MARCH_TICKS) {
      s.phase = "clash";
      s.phaseTick = 0;
      for (const m of s.soldiers) m.hop = 0.35;
    }
  } else if (s.phase === "clash") {
    // The lines grind: jitter in place, sparks off the front.
    for (const m of s.soldiers) {
      m.u += (rand() - 0.5) * 0.0008;
      if (rand() < 0.06 && s.bursts.length < MENU_MAX_BURSTS) {
        s.bursts.push({
          x: (m.lane - 0.5) * 2,
          y: 0,
          vx: (rand() - 0.5) * 0.09,
          vy: -rand() * 0.12,
          life: 0,
          maxLife: 22 + rand() * 18,
          size: 1.5 + rand() * 2.5,
          color: rand() < 0.5 ? "#e8a13c" : "#f4e3bb",
        });
      }
    }
    if (s.phaseTick >= MENU_CLASH_TICKS) {
      s.phase = "rout";
      s.phaseTick = 0;
    }
  } else {
    // The loser (not the winner) falls back; the winner presses a step.
    for (const m of s.soldiers) {
      if (m.side === s.winner) m.u += m.speed * 0.5;
      else m.u -= m.speed * 1.6;
    }
    if (s.phaseTick >= MENU_ROUT_TICKS) {
      s.phase = "march";
      s.phaseTick = 0;
      s.winner = (1 - s.winner) as 0 | 1;
      for (const m of s.soldiers) {
        m.u = MENU_HOME_U_MIN + rand() * MENU_HOME_U_RANGE;
        m.hop = 0;
      }
    }
  }
  // Bursts rise, slow and die; the dead leave the array (swap-remove).
  for (let i = s.bursts.length - 1; i >= 0; i--) {
    const b = s.bursts[i];
    b.life++;
    b.x += b.vx;
    b.y += b.vy;
    b.vy += 0.004;
    if (b.life >= b.maxLife) {
      s.bursts[i] = s.bursts[s.bursts.length - 1];
      s.bursts.pop();
    }
  }
  for (const m of s.soldiers) {
    if (m.hop > 0) m.hop = Math.max(0, m.hop - 1 / 60);
  }
}

// -- terrain: one baked offscreen per camera turn ------------------------------

/** Diorama tiles across. Small on purpose: it bakes in milliseconds. */
const TILES = 22;
/** Screen px of height per terrace level. Terrain is stepped, like the battle's. */
const LEVEL_PX = 8;

type Heights = number[][];

/** Hills from a seeded value-noise: deterministic per diorama seed. */
function buildHeights(rand: () => number): Heights {
  const coarse = 6;
  const grid: number[][] = [];
  for (let i = 0; i <= coarse; i++) {
    grid.push([]);
    for (let j = 0; j <= coarse; j++) grid[i].push(rand());
  }
  const h: Heights = [];
  for (let x = 0; x < TILES; x++) {
    h.push([]);
    for (let y = 0; y < TILES; y++) {
      const fx = (x / (TILES - 1)) * coarse;
      const fy = (y / (TILES - 1)) * coarse;
      const x0 = Math.floor(fx);
      const y0 = Math.floor(fy);
      const tx = fx - x0;
      const ty = fy - y0;
      const x1 = Math.min(coarse, x0 + 1);
      const y1 = Math.min(coarse, y0 + 1);
      const top = grid[x0][y0] * (1 - tx) + grid[x1][y0] * tx;
      const bot = grid[x0][y1] * (1 - tx) + grid[x1][y1] * tx;
      // Three terraces, not a smooth swell: crisp steps read as voxel ground.
      h[x].push(Math.min(2, Math.floor((top * (1 - ty) + bot * ty) * 3)));
    }
  }
  return h;
}

/** A river runs down one diagonal: tiles near it are water, not grass. */
function isRiver(x: number, y: number): boolean {
  return Math.abs(x - y * 0.9 - 3) < 1.1;
}

/** A voxel tree: trunk plus two greens. Faces +x like every model. */
function treeModel(): VoxelModel {
  const m = new VoxelModel(7, 7, 10);
  m.box(3, 3, 0, 3, 3, 3, "#5e3b1f");
  m.box(1, 1, 3, 5, 5, 5, "#4e7d3a");
  m.box(2, 2, 6, 4, 4, 8, "#5f9b47");
  return m;
}

/** A grey rock: three stacked shrinking boxes. */
function rockModel(): VoxelModel {
  const m = new VoxelModel(6, 6, 5);
  m.box(1, 1, 0, 4, 4, 1, "#8d8d94");
  m.box(1, 2, 2, 4, 3, 3, "#a5a5ab");
  m.box(2, 2, 4, 3, 3, 4, "#c2c2c7");
  return m;
}

/** A watch tower: stone base, timber top, gold roof. */
function towerModel(): VoxelModel {
  const m = new VoxelModel(9, 9, 16);
  m.box(2, 2, 0, 6, 6, 8, "#9a938a");
  m.box(1, 1, 9, 7, 7, 12, "#7b4e2b");
  m.box(2, 2, 13, 6, 6, 15, "#e3b23c");
  return m;
}

/** A wall stub: coursed stone with a capped top. */
function wallModel(): VoxelModel {
  const m = new VoxelModel(12, 4, 6);
  m.box(0, 0, 0, 11, 3, 4, "#9a938a");
  m.box(0, 0, 5, 11, 3, 5, "#b5aea3");
  return m;
}

// -- the mount ------------------------------------------------------------------

export type MenuSceneOptions = {
  /** False while the battle owns the screen: the loop stops drawing. */
  readonly visible?: () => boolean;
  /** Tableau seed (a fixed default: the menu is the same field each visit). */
  readonly seed?: number;
};

/**
 * Mount the diorama behind the menu in `host`. Returns a dispose that stops
 * the loop, drops listeners and removes the canvas. Never throws when the
 * environment has no canvas: it leaves the host alone and returns a no-op.
 */
export function mountMenuScene(host: HTMLElement, opts: MenuSceneOptions = {}): () => void {
  const noop = (): void => {};
  try {
    if (typeof document === "undefined") return noop;
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d");
    if (!ctx) return noop;
    return runScene(host, canvas, ctx, opts);
  } catch {
    return noop;
  }
}

type Baked = {
  canvas: HTMLCanvasElement;
  /** Sheet size in px at bake time. */
  w: number;
  h: number;
  /** Where ground (0, 0) lands inside the sheet: soldiers register against it. */
  ox: number;
  oy: number;
};

/** Where a baked sheet sits on the canvas this frame. */
type Layout = { scale: number; left: number; top: number; ox: number; oy: number };

function runScene(
  host: HTMLElement,
  canvas: HTMLCanvasElement,
  ctx: CanvasRenderingContext2D,
  opts: MenuSceneOptions,
): () => void {
  const visible = opts.visible ?? ((): boolean => true);
  const scene = createMenuScene(opts.seed ?? 20260);
  const stepRand = menuRandom((opts.seed ?? 20260) ^ 0x9e3779b9);
  const heights = buildHeights(menuRandom((opts.seed ?? 20260) ^ 0x51ab));
  const treeSpots: { x: number; y: number; kind: number }[] = [];
  {
    const r = menuRandom(77);
    for (let i = 0; i < 14; i++) {
      const x = Math.floor(r() * TILES);
      const y = Math.floor(r() * TILES);
      if (isRiver(x, y)) continue;
      if (Math.abs(x / TILES - 0.5) < 0.16) continue; // keep the field clear
      treeSpots.push({ x, y, kind: r() });
    }
  }

  canvas.className = "menu-diorama";
  host.appendChild(canvas);

  let dead = false;
  let raf = 0;
  let last = 0;
  // Camera: a quarter-turn cut every ~26s, masked by a quick dip to night
  // (a glide would shear the baked sheet against the live soldiers), plus
  // a drag offset, plus pointer parallax. Zoom from the wheel, clamped tight.
  let turn = 0;
  let shownTurn = 0;
  let dip = 0;
  let dragYaw = 0;
  let dragTarget = 0;
  let zoom = 1;
  let zoomTarget = 1;
  let parX = 0;
  let parY = 0;
  let parTX = 0;
  let parTY = 0;
  let hoverBurstAt = 0;
  let reduceMotion = false;
  try {
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    reduceMotion = mq.matches;
  } catch {
    reduceMotion = false;
  }

  // The day grade, precomputed: one fill per frame, no string building.
  const GRADES = [
    "rgba(38,52,86,0.00)",
    "rgba(38,52,86,0.04)",
    "rgba(52,44,80,0.08)",
    "rgba(70,44,66,0.12)",
    "rgba(88,52,52,0.14)",
    "rgba(70,44,66,0.12)",
    "rgba(52,44,80,0.08)",
    "rgba(38,52,86,0.04)",
  ];

  const baked = new Map<number, Baked>();
  const soldierModels: Record<string, VoxelModel> = {};
  const TYPE_OF: Record<string, UnitTypeId> = { friend: "line", foe: "pike" };
  const POSE_OF: Record<MenuPhase, Pose> = { march: "stepA", clash: "strike", rout: "stepB" };

  /** Terrace level under a ground tile (the river bed is always level 0). */
  function levelAt(gx: number, gy: number): number {
    const x = Math.max(0, Math.min(TILES - 1, Math.round(gx)));
    const y = Math.max(0, Math.min(TILES - 1, Math.round(gy)));
    return isRiver(x, y) ? 0 : heights[x][y];
  }

  /** Pixels per ground tile at scale 1. */
  const TILE_PX = 26;

  function groundXY(gx: number, gy: number, yaw: number): { x: number; y: number } {
    // Rotate the ground under the camera, then project 2:1 isometric.
    const c = Math.cos(yaw);
    const s = Math.sin(yaw);
    const rx = gx * c - gy * s;
    const ry = gx * s + gy * c;
    return { x: (rx - ry) * TILE_PX * 0.866, y: (rx + ry) * TILE_PX * 0.5 };
  }

  /** Bake the whole static field for one quarter-turn. Slow (~ms), runs once per turn. */
  function bake(turnIndex: number): Baked {
    const yaw = (turnIndex / 4) * Math.PI * 2;
    // Bounds: project the corners to size the sheet.
    const pts = [
      groundXY(-1, -1, yaw),
      groundXY(TILES, -1, yaw),
      groundXY(-1, TILES, yaw),
      groundXY(TILES, TILES, yaw),
    ];
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    for (const p of pts) {
      x0 = Math.min(x0, p.x);
      y0 = Math.min(y0, p.y - TILES * 2);
      x1 = Math.max(x1, p.x);
      y1 = Math.max(y1, p.y + 40);
    }
    const w = Math.ceil(x1 - x0) + 80;
    const h = Math.ceil(y1 - y0) + 200;
    const sheet = document.createElement("canvas");
    sheet.width = Math.max(1, w);
    sheet.height = Math.max(1, h);
    const g = sheet.getContext("2d");
    if (!g) throw new Error("menu: no 2d context for bake");
    const ox = -x0 + 40;
    const oy = -y0 + 120;
    // Painter order: far to near along the view depth.
    const order: { x: number; y: number }[] = [];
    for (let x = 0; x < TILES; x++) for (let y = 0; y < TILES; y++) order.push({ x, y });
    const c = Math.cos(yaw);
    const s = Math.sin(yaw);
    order.sort((a, b) => (a.x * s + a.y * c) - (b.x * s + b.y * c));
    for (const t of order) {
      const hgt = levelAt(t.x, t.y);
      const river = isRiver(t.x, t.y);
      const p = groundXY(t.x, t.y, yaw);
      const px = p.x + ox;
      const py = p.y + oy - hgt * LEVEL_PX;
      const hw = TILE_PX * 0.866;
      const hh = TILE_PX * 0.5;
      // Sides (dirt under the grass) then the top diamond.
      g.fillStyle = river ? "#3d5a66" : "#6b543a";
      g.beginPath();
      g.moveTo(px - hw, py);
      g.lineTo(px, py + hh);
      g.lineTo(px, py + hh + 8 + hgt * LEVEL_PX);
      g.lineTo(px - hw, py + 8 + hgt * LEVEL_PX);
      g.closePath();
      g.fill();
      g.fillStyle = river ? "#33484f" : "#5d4932";
      g.beginPath();
      g.moveTo(px + hw, py);
      g.lineTo(px, py + hh);
      g.lineTo(px, py + hh + 8 + hgt * LEVEL_PX);
      g.lineTo(px + hw, py + 8 + hgt * LEVEL_PX);
      g.closePath();
      g.fill();
      const shade = 0.86 + hgt * 0.09 + ((t.x + t.y) & 1) * 0.025;
      const base: [number, number, number] = river ? [74, 139, 160] : [126, 170, 88];
      g.fillStyle =
        "rgb(" + Math.round(base[0] * shade) + "," + Math.round(base[1] * shade) + "," + Math.round(base[2] * shade) + ")";
      g.beginPath();
      g.moveTo(px, py - hh);
      g.lineTo(px + hw, py);
      g.lineTo(px, py + hh);
      g.lineTo(px - hw, py);
      g.closePath();
      g.fill();
    }
    // Props stand on the baked ground: trees, rocks, a tower and a wall stub.
    const propYaw = yaw + Math.PI / 4;
    const put = (model: VoxelModel, gx: number, gy: number, livery: Livery): void => {
      const hgt = levelAt(gx, gy);
      const p = groundXY(gx, gy, yaw);
      drawModel(g, model, propYaw, 1.6, p.x + ox, p.y + oy - hgt * LEVEL_PX, livery);
    };
    const tree = treeModel();
    const rock = rockModel();
    for (const t of treeSpots) {
      put(t.kind < 0.75 ? tree : rock, t.x, t.y, FRIEND);
    }
    put(towerModel(), TILES - 3.5, 2.5, FOE);
    put(wallModel(), 2.5, TILES - 4, FRIEND);
    return { canvas: sheet, w, h, ox, oy };
  }

  function soldierModel(key: string, type: UnitTypeId, pose: Pose): VoxelModel {
    let m = soldierModels[key];
    if (!m) {
      m = unitModel(type, pose);
      soldierModels[key] = m;
    }
    return m;
  }

  function resize(): void {
    const rect = host.getBoundingClientRect();
    const s = settings();
    const dpr = Math.min(1.5, window.devicePixelRatio || 1) * s.renderScale;
    canvas.width = Math.max(1, Math.round(rect.width * dpr));
    canvas.height = Math.max(1, Math.round(rect.height * dpr));
    bgGrad = ctx.createLinearGradient(0, 0, 0, canvas.height);
    bgGrad.addColorStop(0, "#24323e");
    bgGrad.addColorStop(1, "#1c2630");
    const wide = canvas.width / canvas.height > 1.25;
    sideShade = wide ? ctx.createLinearGradient(0, 0, canvas.width, 0) : ctx.createLinearGradient(0, 0, 0, canvas.height);
    sideShade.addColorStop(0, "rgba(12,16,22,0.66)");
    sideShade.addColorStop(wide ? 0.4 : 0.5, "rgba(12,16,22,0.22)");
    sideShade.addColorStop(wide ? 0.68 : 1, "rgba(12,16,22,0)");
  }
  /** Night wash rebuilt on resize only: no per-frame gradient allocation. */
  let bgGrad: CanvasGradient | null = null;
  let sideShade: CanvasGradient | null = null;


  function frame(now: number): void {
    if (dead) return;
    raf = requestAnimationFrame(frame);
    const s = settings();
    if (s.backdrop !== "live" || reduceMotion) return; // still/off: hold the last frame
    if (!visible()) return;
    if (document.hidden) return;
    if (!host.isConnected) return;
    const fps = s.maxFps;
    if (fps !== 0 && now - last < 1000 / fps - 1) return;
    last = now;

    // Camera: a quarter-turn cut every ~26s, masked by a dip to night so the
    // swap reads as intentional; drag eases back toward the turn.
    const cur = Math.floor(now / 26000) % 4;
    if (cur !== shownTurn) {
      shownTurn = ((cur % 4) + 4) % 4;
      dip = 1;
    }
    turn = (shownTurn / 4) * Math.PI * 2;
    dragYaw += (dragTarget - dragYaw) * 0.06;
    zoom += (zoomTarget - zoom) * 0.12;
    parX += (parTX - parX) * 0.05;
    parY += (parTY - parY) * 0.05;
    const yaw = turn + dragYaw;

    stepMenuScene(scene, stepRand);

    const w = canvas.width;
    const h = canvas.height;
    if (w <= 1 || h <= 1) return;
    let sheet = baked.get(shownTurn);
    if (!sheet) {
      try {
        sheet = bake(shownTurn);
      } catch {
        return;
      }
      // One sheet per turn: a small fixed cache, never trimmed per frame.
      if (baked.size < 4) baked.set(shownTurn, sheet);
    }
    paintScene(w, h, yaw, sheet);
    // Day/dusk drift: a slow cycle through precomputed grades.
    const grade = GRADES[Math.floor(now / 4000) % GRADES.length];
    ctx.fillStyle = grade;
    ctx.fillRect(0, 0, w, h);
    if (dip > 0) {
      dip = Math.max(0, dip - 1 / 18);
      ctx.globalAlpha = Math.min(1, dip) * 0.85;
      ctx.fillStyle = "#10151c";
      ctx.fillRect(0, 0, w, h);
      ctx.globalAlpha = 1;
    }
  }

  // Soldier + burst draws, kept out of frame() so it stays small. The draw
  // loop allocates nothing: one reused order array, projection inline.
  const order: MenuSoldier[] = scene.soldiers.slice();

  /**
   * Where the sheet sits: fitted so the whole field is on screen, pushed to
   * the right on a wide window (the menu panel owns the left) or down on a
   * narrow one (the panel owns the top). Soldiers and bursts project from the
   * sheet's own ground origin, so they stand on the tiles they are drawn over.
   */
  function layout(w: number, h: number, sheet: Baked, zoomK: number): Layout {
    const wide = w / h > 1.25;
    const fit = Math.min(((wide ? 0.62 : 1.0) * w) / sheet.w, ((wide ? 1.0 : 0.62) * h) / sheet.h);
    const scale = fit * zoomK;
    const cx = (wide ? 0.66 : 0.5) * w + parX * 14;
    const cy = (wide ? 0.54 : 0.66) * h + parY * 10;
    const left = cx - (sheet.w * scale) / 2;
    const top = cy - (sheet.h * scale) / 2;
    return { scale, left, top, ox: left + sheet.ox * scale, oy: top + sheet.oy * scale };
  }

  /** One whole frame of backdrop, minus the day grade and the turn dip. */
  function paintScene(w: number, h: number, yaw: number, sheet: Baked): void {
    ctx.clearRect(0, 0, w, h);
    if (bgGrad) {
      ctx.fillStyle = bgGrad;
      ctx.fillRect(0, 0, w, h);
    }
    const L = layout(w, h, sheet, zoom);
    ctx.drawImage(sheet.canvas, L.left, L.top, sheet.w * L.scale, sheet.h * L.scale);
    drawSoldiers(yaw, L);
    drawBursts(yaw, L, w, h);
    // Keep the text side calm: the field fades under the panel.
    if (sideShade) {
      ctx.fillStyle = sideShade;
      ctx.fillRect(0, 0, w, h);
    }
  }

  function groundPos(m: MenuSoldier): { gx: number; gy: number } {
    const along = (m.u - 0.5) * (TILES - 4) * (m.side === 0 ? 1 : -1);
    return { gx: TILES / 2 + (m.side === 0 ? -3 : 3) + along, gy: 2 + m.lane * (TILES - 4) };
  }

  function drawSoldiers(yaw: number, L: Layout): void {
    const scale = L.scale;
    const a = Math.max(0.75, 3 * scale);
    const c = Math.cos(yaw);
    const s = Math.sin(yaw);
    // Far to near so the near ranks overlap the far ones (sort in place).
    order.sort((p, q) => groundDepth(q, s, c) - groundDepth(p, s, c));
    for (const m of order) {
      const pose: Pose = m.hop > 0 ? "idle" : POSE_OF[scene.phase];
      const friend = m.side === 0;
      const model = soldierModel(m.side + pose, friend ? TYPE_OF.friend : TYPE_OF.foe, pose);
      const { gx, gy } = groundPos(m);
      const rx = gx * c - gy * s;
      const ry = gx * s + gy * c;
      const hopPx = m.hop > 0 ? Math.sin(Math.min(1, m.hop / 0.35) * Math.PI) * 14 * scale : 0;
      const bob = Math.abs(Math.sin((scene.tick / 14 + m.wobble) * Math.PI)) * 3 * scale;
      // Stand on the terrace the baked tile under him is drawn at.
      const lift = levelAt(gx, gy) * LEVEL_PX * scale;
      drawModel(
        ctx, model, (friend ? yaw : yaw + Math.PI) + Math.PI / 4, a,
        L.ox + (rx - ry) * TILE_PX * 0.866 * scale, L.oy + (rx + ry) * TILE_PX * 0.5 * scale - hopPx - bob - lift,
        friend ? FRIEND : FOE,
      );
    }
  }

  /** View depth of a soldier for painter order: larger draws later (nearer). */
  function groundDepth(m: MenuSoldier, s: number, c: number): number {
    const { gx, gy } = groundPos(m);
    return gx * s + gy * c;
  }

  function drawBursts(yaw: number, L: Layout, w: number, h: number): void {
    const scale = L.scale;
    const c = Math.cos(yaw);
    const s = Math.sin(yaw);
    for (const b of scene.bursts) {
      const k = 1 - b.life / b.maxLife;
      ctx.globalAlpha = Math.max(0, k);
      ctx.fillStyle = b.color;
      let bx: number;
      let by: number;
      if (b.anchor) {
        bx = b.anchor.fx * w + b.x * 14 * scale;
        by = b.anchor.fy * h + b.y * 14 * scale;
      } else {
        // Sparks fly off the clash line (the field's middle), at chest height.
        const gx = TILES / 2;
        const gy = 2 + (b.x / 2 + 0.5) * (TILES - 4);
        const rx = gx * c - gy * s;
        const ry = gx * s + gy * c;
        bx = L.ox + (rx - ry) * TILE_PX * 0.866 * scale;
        by = L.oy + (rx + ry) * TILE_PX * 0.5 * scale - (levelAt(gx, gy) * LEVEL_PX + 14) * scale + b.y * 14 * scale;
      }
      const r = Math.max(1.5, b.size * scale * (0.5 + k));
      ctx.fillRect(bx - r / 2, by - r / 2, r, r);
    }
    ctx.globalAlpha = 1;
  }

  let dragStartX = 0;
  let dragging = false;
  function onPointerDown(e: PointerEvent): void {
    dragStartX = e.clientX;
    dragging = true;
    try {
      canvas.setPointerCapture(e.pointerId);
    } catch {
      /* touch may refuse: drag still tracks */
    }
  }
  function onPointerMove(e: PointerEvent): void {
    const rect = canvas.getBoundingClientRect();
    parTX = ((e.clientX - rect.left) / Math.max(1, rect.width) - 0.5) * 2;
    parTY = ((e.clientY - rect.top) / Math.max(1, rect.height) - 0.5) * 2;
    if (dragging) {
      dragTarget += ((e.clientX - dragStartX) / 240) * 0.12;
      dragTarget = Math.max(-0.6, Math.min(0.6, dragTarget));
      dragStartX = e.clientX;
    }
    // Hover greeting: the nearest soldier to the pointer jumps.
    const px = e.clientX - rect.left;
    const nowMs = clock();
    if (nowMs - hoverBurstAt > 700) {
      const m = nearestSoldier(px, rect);
      if (m && m.hop <= 0) {
        m.hop = 0.35;
        hoverBurstAt = nowMs;
      }
    }
  }
  function nearestSoldier(px: number, rect: DOMRect): MenuSoldier | null {
    // Cheap proximity: compare along the horizontal march band only.
    const fx = (px / Math.max(1, rect.width) - 0.5) * 2;
    let best: MenuSoldier | null = null;
    let bestD = 0.09;
    for (const m of scene.soldiers) {
      const mx = (m.u - 0.5) * 2 * (m.side === 0 ? 1 : -1) * 0.8;
      const d = Math.abs(mx - fx * 0.8);
      if (d < bestD) {
        bestD = d;
        best = m;
      }
    }
    return best;
  }
  function onPointerUp(): void {
    dragging = false;
    dragTarget *= 0.9;
  }
  function onClick(e: MouseEvent): void {
    const rect = canvas.getBoundingClientRect();
    const fx = ((e.clientX - rect.left) / Math.max(1, rect.width) - 0.5) * 2;
    const fy = ((e.clientY - rect.top) / Math.max(1, rect.height) - 0.5) * 2;
    for (let i = 0; i < 14 && scene.bursts.length < MENU_MAX_BURSTS; i++) {
      scene.bursts.push({
        x: (stepRand() - 0.5) * 0.6,
        y: (stepRand() - 0.5) * 0.6,
        anchor: { fx: (fx + 1) / 2, fy: (fy + 1) / 2 },
        vx: (stepRand() - 0.5) * 0.14,
        vy: -stepRand() * 0.16,
        life: 0,
        maxLife: 26 + stepRand() * 22,
        size: 2 + stepRand() * 3,
        color: stepRand() < 0.4 ? "#e8a13c" : stepRand() < 0.7 ? "#f4e3bb" : "#7eaa58",
      });
    }
    cue("clash");
  }
  function onWheel(e: WheelEvent): void {
    e.preventDefault();
    zoomTarget = Math.max(0.8, Math.min(1.3, zoomTarget - Math.sign(e.deltaY) * 0.06));
    if (settings().backdrop !== "live" || reduceMotion) paintOnce();
  }

  /** Wall clock for hover cooldowns (the menu is not the sim). */
  function clock(): number {
    try {
      return performance.now();
    } catch {
      return 0;
    }
  }

  canvas.addEventListener("pointerdown", onPointerDown);
  canvas.addEventListener("pointermove", onPointerMove);
  canvas.addEventListener("pointerup", onPointerUp);
  canvas.addEventListener("click", onClick);
  canvas.addEventListener("wheel", onWheel, { passive: false });
  window.addEventListener("resize", resize);
  const unSettings = onSettings((s) => {
    // Live changes without a reload: off hides the canvas, anything else
    // repaints at least one frame; the loop self-skips unless live.
    canvas.style.display = s.backdrop === "off" ? "none" : "";
    if (s.backdrop !== "off") {
      resize();
      paintOnce();
    }
  });
  resize();
  // Still mode: paint one frame now (and repaint on resize/interaction).
  // Off mode: leave the host empty; the CSS backdrop shows through.
  if (settings().backdrop === "off") {
    canvas.style.display = "none";
  } else {
    paintOnce();
  }
  raf = requestAnimationFrame(frame);

  function paintOnce(): void {
    const w = canvas.width;
    const h = canvas.height;
    if (w <= 1 || h <= 1) return;
    let sheet = baked.get(0);
    if (!sheet) {
      try {
        sheet = bake(0);
      } catch {
        return;
      }
      baked.set(0, sheet);
    }
    paintScene(w, h, 0, sheet);
  }

  return () => {
    dead = true;
    cancelAnimationFrame(raf);
    unSettings();
    canvas.removeEventListener("pointerdown", onPointerDown);
    canvas.removeEventListener("pointermove", onPointerMove);
    canvas.removeEventListener("pointerup", onPointerUp);
    canvas.removeEventListener("click", onClick);
    canvas.removeEventListener("wheel", onWheel);
    window.removeEventListener("resize", resize);
    canvas.remove();
    baked.clear();
  };
}
