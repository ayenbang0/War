/**
 * The versus battle, drawn isometric and in voxels.
 *
 *   1. the sky and the terrain columns (baked chunks, terrain-voxels.ts);
 *   2. fog over the ground the viewer cannot see now;
 *   3. things lying on the ground: control points, the fallen, shadows,
 *      orders, selection rings, last-seen marks;
 *   4. everything standing up -- men and trees and stones -- in one
 *      back-to-front pass, so a company marches through a wood properly;
 *   5. flying things: arrows on their arcs, sparks, dust, flashes;
 *   6. the ability overlays the story renderer already draws, laid on the
 *      ground plane through an affine transform.
 *
 * What the viewer may see is the story's Perception, unchanged: an enemy is
 * drawn only while someone of yours has eyes on him.
 */

import { TICK_RATE, type CombatEvent, type World } from "../sim/world.ts";
import type { Group } from "../sim/entities.ts";
import { TILE_SIZE } from "../sim/terrain.ts";
import { FOG_CELL } from "../sim/vision.ts";
import { UNIT_TYPE_IDS, type UnitTypeId } from "../content/unit-types.ts";
import { Renderer, type Snapshot } from "../render/renderer.ts";
import type { Camera } from "../render/camera.ts";
import { SEEN_BEFORE, SEEN_NOW, SEEN_OBSCURED, soldierSeen, type Perception } from "../render/perception.ts";
import { presenceOf } from "../render/presence.ts";
import { colorFor } from "../render/palette.ts";
import { motion } from "../render/motion.ts";
import { ISO_K, type IsoCamera } from "./iso-camera.ts";
import { GroundProj } from "./ground-proj.ts";
import { newCanvas, TerrainVoxels } from "./terrain-voxels.ts";
import { PropField, propSprite, LIT, DIM, DARK } from "./props.ts";
import { dirFor, FOE, FRIEND, scaleBucket, spriteFor } from "./voxel/raster.ts";
import type { Pose } from "./voxel/units.ts";

const SKY_TOP = "#9fc4d8";
const SKY_BOTTOM = "#dfe8dc";

/** Below this zoom each company also gets a soft halo, because single men get small. */
const HALO_ZOOM = 0.75;
/** Screen pixels of fog baked beyond each edge of the view, so a pan does not force a re-bake. */
const FOG_PAD = 192;
/** How long an enemy company's last-seen mark lasts, and how long it holds full strength. */
const MEMORY_TICKS = 14 * TICK_RATE;
const MEMORY_HOLD_TICKS = TICK_RATE;
const EMPTY_GROUND_TICKS = 3 * TICK_RATE;
/** Seconds a man shows his strike pose after a blow. */
const STRIKE_S = 0.28;
const MAX_FX = 1400;
/** Bodies: full strength, then a fade, in sim seconds. */
const LIE = 20;
const FADE = 40;
const MAX_BODIES = 900;

type Sighting = { x: number; y: number; tick: number; n: number; radius: number; player: number; emptySince: number };
type Shot = { x0: number; y0: number; z0: number; x1: number; y1: number; z1: number; born: number; flight: number; type: UnitTypeId; player: number };
type Bit = { x: number; y: number; z: number; vx: number; vy: number; vz: number; born: number; life: number; colour: string; size: number };
type Puff = { x: number; y: number; born: number; r: number; group: number };
type Flash = { x: number; y: number; born: number; kind: string; player: number };
type Body = { x: number; y: number; a: number; player: number; born: number; mounted: boolean };

/** Anything drawn in the standing pass. */
type Stand = { d: number; sx: number; sy: number; img: CanvasImageSource; w: number; h: number; ox: number; oy: number; s: number; alpha: number };

/** The fog, baked once into an offscreen canvas, and what it was baked for. */
type FogBake = {
  canvas: HTMLCanvasElement | OffscreenCanvas; ctx: CanvasRenderingContext2D;
  scale: number; cx: number; cy: number; fz: number; zoom: number; quarter: number; viewW: number; viewH: number;
  revision: number; hash: number; any: boolean; c0x: number; c0y: number; c1x: number; c1y: number;
};

const MOUNTED: ReadonlySet<UnitTypeId> = new Set<UnitTypeId>(["horse", "scout", "lancer", "wagon", "siege"] as UnitTypeId[]);

/** Extra things the view draws on the ground before the standing pass (deployment ghosts). */
export type OverlayHook = (ctx: CanvasRenderingContext2D, view: VoxelRenderer) => void;

export class VoxelRenderer {
  readonly perception: Perception;
  readonly terrain: TerrainVoxels;
  readonly props: PropField;
  readonly viewer: number;
  /** Presentation switches from src/settings.ts. The sim still steps the
  effects underneath; false just does not draw them. */
  effects = true;
  /** Soft ground shadows under men and props. False skips the shadow pass. */
  shadows = true;
  private readonly ctx: CanvasRenderingContext2D;
  /** The story renderer, kept for its perception and its ability overlays. */
  private readonly legacy: Renderer;
  private proj: GroundProj | null = null;
  private strikeUntil: Float64Array;
  private readonly lastSeen = new Map<number, Sighting>();
  private shots: Shot[] = [];
  private bits: Bit[] = [];
  private puffs: Puff[] = [];
  private flashes: Flash[] = [];
  private bodies: Body[] = [];
  private seed = 0x2545f491;
  private stands: Stand[] = [];
  private fogBake: FogBake | null = null;

  constructor(ctx: CanvasRenderingContext2D, world: World, viewer: number) {
    this.ctx = ctx;
    this.viewer = viewer;
    this.legacy = new Renderer(ctx, world.terrain, viewer);
    this.perception = this.legacy.perception;
    this.terrain = new TerrainVoxels(world.terrain);
    this.props = new PropField(world.terrain);
    this.strikeUntil = new Float64Array(world.soldiers.capacity);
  }

  /** Ground height under a world point (men stand on it; the camera lands on it). */
  heightAt = (x: number, y: number): number => this.terrain.heightAtWorld(x, y);

  /** The projector for the current frame. */
  ground(cam: IsoCamera): GroundProj {
    if (!this.proj || this.proj.cam !== cam) this.proj = new GroundProj(cam, this.heightAt);
    return this.proj;
  }

  private rand(): number {
    this.seed = (this.seed * 1664525 + 1013904223) >>> 0;
    return this.seed / 4294967296;
  }

  // -- per tick ---------------------------------------------------------------

  /** Take one tick's events. Call after every world step, with the render clock in seconds. */
  ingest(world: World, now: number): void {
    const s = world.soldiers;
    if (this.strikeUntil.length < s.capacity) {
      const grown = new Float64Array(s.capacity);
      grown.set(this.strikeUntil);
      this.strikeUntil = grown;
    }
    const sees = this.perception;
    for (const e of world.events) {
      const seen = sees.event(world, e);
      if (!seen.attacker && !seen.victim) continue;
      if (e.attacker >= 0 && e.attacker < this.strikeUntil.length) this.strikeUntil[e.attacker] = now + STRIKE_S;
      this.ingestBlow(e, seen.attacker, now);
    }
    // The fallen, on the sim clock so they age with the battle, not the wall.
    const simNow = world.tick / TICK_RATE;
    for (const e of world.events) {
      if (!e.lethal || e.victim < 0 || s.alive[e.victim] === 1) continue;
      if (!soldierSeen(world, this.viewer, e.victim)) continue;
      const id = e.victim;
      this.bodies.push({
        x: Number.isFinite(s.x[id]) ? s.x[id] : e.x1,
        y: Number.isFinite(s.y[id]) ? s.y[id] : e.y1,
        a: s.facing[id] + Math.PI / 2 + ((id * 0.618) % 1 - 0.5) * 0.9,
        player: s.player[id], born: simNow, mounted: MOUNTED.has(world.typeOf(id)),
      });
    }
    if (this.bodies.length > MAX_BODIES) this.bodies.splice(0, this.bodies.length - MAX_BODIES);
    for (const m of world.specialEvents) {
      if (m.player !== this.viewer && !sees.ground(m.x, m.y)) continue;
      this.flash(m.x, m.y, now, m.kind, m.player);
      this.burst(m.x, m.y, now, m.kind === "blink" ? "#cfe8ff" : "#ffd27a", 12, 70);
    }
    for (const id of world.disbanded) {
      if (this.puffs.length > 0) this.puffs = this.puffs.filter((p) => p.group !== id);
    }
  }

  private ingestBlow(e: CombatEvent, attackerSeen: boolean, now: number): void {
    if (this.shots.length + this.bits.length > MAX_FX) return;
    if (e.kind === "shot" && attackerSeen) {
      const d = Math.hypot(e.x1 - e.x0, e.y1 - e.y0);
      this.shots.push({
        x0: e.x0, y0: e.y0, z0: this.heightAt(e.x0, e.y0) + 9,
        x1: e.x1, y1: e.y1, z1: this.heightAt(e.x1, e.y1) + 5,
        born: now, flight: Math.min(0.75, 0.16 + d / 900), type: e.type, player: e.player,
      });
    }
    const delay = e.kind === "shot" ? Math.min(0.75, 0.16 + Math.hypot(e.x1 - e.x0, e.y1 - e.y0) / 900) : 0;
    this.burst(e.x1, e.y1, now + delay, e.lethal ? "#b8322a" : "#e9dcc0", e.lethal ? 7 : 4, e.lethal ? 55 : 35);
    if (e.lethal) this.flash(e.x1, e.y1, now + delay, "kill", e.player);
  }

  private burst(x: number, y: number, born: number, colour: string, n: number, speed: number): void {
    for (let k = 0; k < n && this.bits.length < MAX_FX; k++) {
      const a = this.rand() * Math.PI * 2;
      const sp = speed * (0.4 + this.rand());
      this.bits.push({
        x, y, z: this.heightAt(x, y) + 6, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp, vz: 40 + this.rand() * 70,
        born, life: 0.45 + this.rand() * 0.4, colour, size: 1.1 + this.rand() * 0.8,
      });
    }
  }

  private flash(x: number, y: number, born: number, kind: string, player: number): void {
    if (this.flashes.length < MAX_FX) this.flashes.push({ x, y, born, kind, player });
  }

  /** A company broke where the viewer could see it. */
  ingestBreak(x: number, y: number, player: number, now: number): void {
    this.flash(x, y, now, "break", player);
  }

  /** Feet scuffing the ground under a company on the move. */
  kickDust(x: number, y: number, now: number, radius: number, group: number): void {
    if (this.puffs.length > MAX_FX) return;
    this.puffs.push({
      x: x + (this.rand() - 0.5) * radius, y: y + (this.rand() - 0.5) * radius,
      born: now, r: radius * (0.12 + this.rand() * 0.14), group,
    });
  }

  // -- the frame --------------------------------------------------------------

  draw(
    world: World, cam: IsoCamera, prev: Snapshot, alpha: number, selected: readonly number[],
    clock: number, overlay?: OverlayHook,
  ): void {
    const ctx = this.ctx;
    const viewer = this.viewer;
    const proj = this.ground(cam);
    this.perception.refresh(world, clock * 1000);
    const sky = ctx.createLinearGradient(0, 0, 0, cam.viewH);
    sky.addColorStop(0, SKY_TOP);
    sky.addColorStop(1, SKY_BOTTOM);
    ctx.fillStyle = sky;
    ctx.fillRect(0, 0, cam.viewW, cam.viewH);
    this.terrain.draw(ctx, cam);
    this.drawFog(world, cam);
    this.drawControlPoints(world, proj);
    this.drawBodies(world, proj);
    for (const g of world.groups) if (g.player === viewer) this.drawOrder(g, proj, ctx);
    for (const g of world.groups) if (selected.includes(g.id)) this.drawSelection(world, g, proj);
    this.rememberSightings(world);
    this.drawLastSeen(world, proj);
    if (cam.zoom < HALO_ZOOM) this.drawHalos(world, proj, cam.zoom);
    if (overlay) overlay(ctx, this);
    this.drawStanding(world, cam, prev, alpha, clock);
    this.drawFlying(cam, proj, clock);
    this.drawLegacyOverlays(world, cam, prev, clock);
  }

  // -- fog --------------------------------------------------------------------

  /**
   * Fog is baked into one offscreen canvas and blitted: thousands of little
   * tile quads per frame was the most expensive thing on screen. A bake is
   * reused while the shading of the fog cells it covers, the zoom, the turn,
   * the viewport and the terrain are unchanged and the camera has panned
   * less than three quarters of FOG_PAD pixels from where it was baked.
   */
  private drawFog(world: World, cam: IsoCamera): void {
    const ctx = this.ctx;
    const scale = ctx.getTransform().a;
    let bake = this.fogBake;
    let shift = bake ? cam.project(bake.cx, bake.cy, bake.fz) : null;
    const reusable = bake !== null && shift !== null && bake.scale === scale && bake.zoom === cam.zoom &&
      bake.quarter === cam.quarter && bake.viewW === cam.viewW && bake.viewH === cam.viewH &&
      bake.revision === world.terrain.revision &&
      Math.abs(shift.sx - cam.viewW / 2) < FOG_PAD * 0.75 && Math.abs(shift.sy - cam.viewH / 2) < FOG_PAD * 0.75 &&
      bake.hash === this.fogHash(world, bake);
    if (!reusable) {
      bake = this.bakeFog(world, cam, scale);
      shift = cam.project(bake.cx, bake.cy, bake.fz);
    }
    if (!bake || !shift || !bake.any) return;
    // The bake's centre sits where the camera was; it lands (shift) from the view centre now.
    ctx.drawImage(
      bake.canvas as CanvasImageSource,
      Math.round(shift.sx - cam.viewW / 2 - FOG_PAD), Math.round(shift.sy - cam.viewH / 2 - FOG_PAD),
      cam.viewW + FOG_PAD * 2, cam.viewH + FOG_PAD * 2,
    );
  }

  /** The shading state of every fog cell a bake covers, folded into one number. */
  private fogHash(world: World, bake: FogBake): number {
    let h = 2166136261;
    for (let cy = bake.c0y; cy <= bake.c1y; cy++) {
      for (let cx = bake.c0x; cx <= bake.c1x; cx++) {
        h = Math.imul(h ^ this.perception.shade(world, cx * FOG_CELL + 1, cy * FOG_CELL + 1), 16777619);
      }
    }
    return h >>> 0;
  }

  private bakeFog(world: World, cam: IsoCamera, scale: number): FogBake {
    const grid = world.terrain;
    const T = TILE_SIZE;
    const w = cam.viewW + FOG_PAD * 2;
    const h = cam.viewH + FOG_PAD * 2;
    const pw = Math.ceil(w * scale);
    const ph = Math.ceil(h * scale);
    let bake = this.fogBake;
    if (!bake || bake.canvas.width !== pw || bake.canvas.height !== ph) {
      const { canvas, ctx } = newCanvas(pw, ph);
      bake = { canvas, ctx, scale, cx: 0, cy: 0, fz: 0, zoom: 0, quarter: 0, viewW: 0, viewH: 0, revision: -1, hash: 0, any: false, c0x: 0, c0y: 0, c1x: 0, c1y: 0 };
      this.fogBake = bake;
    }
    bake.scale = scale;
    bake.cx = cam.x; bake.cy = cam.y; bake.fz = cam.focusZ;
    bake.zoom = cam.zoom; bake.quarter = cam.quarter;
    bake.viewW = cam.viewW; bake.viewH = cam.viewH;
    bake.revision = grid.revision;

    const b = cam.bounds(T * 2 + FOG_PAD / (ISO_K * cam.zoom));
    const tx0 = Math.max(0, Math.floor(b.x0 / T));
    const ty0 = Math.max(0, Math.floor(b.y0 / T));
    const tx1 = Math.min(grid.width - 1, Math.floor(b.x1 / T));
    const ty1 = Math.min(grid.height - 1, Math.floor(b.y1 / T));
    const cell = FOG_CELL / T;
    bake.c0x = Math.floor(tx0 / cell); bake.c1x = Math.floor(tx1 / cell);
    bake.c0y = Math.floor(ty0 / cell); bake.c1y = Math.floor(ty1 / cell);
    bake.hash = this.fogHash(world, bake);

    const dim = new Path2D();
    const dark = new Path2D();
    let anyDim = false;
    let anyDark = false;
    // The two neighbours whose side faces show, in world tile steps.
    const fronts = [[[1, 0], [0, 1]], [[0, 1], [-1, 0]], [[-1, 0], [0, -1]], [[0, -1], [1, 0]]][cam.quarter & 3];
    for (let ty = ty0; ty <= ty1; ty++) {
      for (let tx = tx0; tx <= tx1; tx++) {
        const state = this.perception.shade(world, Math.floor(tx / cell) * FOG_CELL + 1, Math.floor(ty / cell) * FOG_CELL + 1);
        if (state === SEEN_NOW) continue;
        const remembered = state === SEEN_BEFORE || state === SEEN_OBSCURED;
        const path = remembered ? dim : dark;
        if (remembered) anyDim = true;
        else anyDark = true;
        const z = this.terrain.height(tx, ty);
        quad(path, cam, tx * T, ty * T, T, T, z);
        for (const [dx, dy] of fronts) {
          const nx = tx + dx;
          const ny = ty + dy;
          const nz = grid.inBounds(nx, ny) ? this.terrain.height(nx, ny) : -8;
          if (nz >= z) continue;
          let ax: number, ay: number, bx: number, by: number;
          if (dx !== 0) { ax = bx = (dx > 0 ? tx + 1 : tx) * T; ay = ty * T; by = (ty + 1) * T; }
          else { ay = by = (dy > 0 ? ty + 1 : ty) * T; ax = tx * T; bx = (tx + 1) * T; }
          const p0 = cam.project(ax, ay, z), p1 = cam.project(bx, by, z), p2 = cam.project(bx, by, nz), p3 = cam.project(ax, ay, nz);
          path.moveTo(p0.sx, p0.sy); path.lineTo(p1.sx, p1.sy); path.lineTo(p2.sx, p2.sy); path.lineTo(p3.sx, p3.sy); path.closePath();
        }
      }
    }
    bake.any = anyDim || anyDark;
    const c = bake.ctx;
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.clearRect(0, 0, bake.canvas.width, bake.canvas.height);
    if (bake.any) {
      c.setTransform(scale, 0, 0, scale, FOG_PAD * scale, FOG_PAD * scale);
      if (anyDim) {
        c.fillStyle = "rgba(40, 34, 26, 0.32)";
        c.fill(dim);
      }
      if (anyDark) {
        c.fillStyle = "rgba(28, 24, 20, 0.74)";
        c.fill(dark);
      }
      c.setTransform(1, 0, 0, 1, 0, 0);
    }
    return bake;
  }

  /** Light level for a prop or a body at a world point. */
  private lightAt(world: World, x: number, y: number): number {
    const state = this.perception.shade(world, x, y);
    return state === SEEN_NOW ? LIT : state === SEEN_BEFORE || state === SEEN_OBSCURED ? DIM : DARK;
  }

  // -- on the ground ----------------------------------------------------------

  private drawControlPoints(world: World, proj: GroundProj): void {
    if (world.controlPoints.length === 0) return;
    const ctx = this.ctx;
    ctx.save();
    for (let i = 0; i < world.controlPoints.length; i++) {
      const cp = world.controlPoints[i];
      const owner = world.heldBy[i];
      const [sx, sy] = proj.at(cp.x, cp.y);
      if (!proj.onScreen(sx, sy, cp.radius * proj.k * 2)) continue;
      const tint = (a: number): string => owner < 0 ? "rgba(236, 226, 196, " + a + ")" : colorFor(owner, this.viewer, a);
      ctx.beginPath();
      proj.ring(ctx, cp.x, cp.y, cp.radius);
      ctx.fillStyle = tint(0.16);
      ctx.fill();
      ctx.lineWidth = owner < 0 ? 2 : 3;
      ctx.setLineDash(owner < 0 ? [8, 6] : []);
      ctx.strokeStyle = tint(0.9);
      ctx.stroke();
      ctx.setLineDash([]);
      // A banner on a pole: a voxel-ish flag the holder's colour.
      const pole = 46 * proj.k;
      ctx.fillStyle = "#4a3422";
      ctx.fillRect(Math.round(sx - 1.5), Math.round(sy - pole), 3, Math.round(pole));
      const fw = Math.max(8, 18 * proj.k);
      const fh = Math.max(5, 11 * proj.k);
      ctx.fillStyle = owner < 0 ? "#efe6cc" : colorFor(owner, this.viewer);
      ctx.fillRect(Math.round(sx + 1.5), Math.round(sy - pole), Math.round(fw), Math.round(fh));
      ctx.fillStyle = "rgba(0,0,0,0.18)";
      ctx.fillRect(Math.round(sx + 1.5), Math.round(sy - pole + fh * 0.6), Math.round(fw), Math.round(fh * 0.4));
      label(ctx, cp.name.toUpperCase(), sx, sy - pole - 8, "#2e261b");
    }
    ctx.restore();
  }

  private drawBodies(world: World, proj: GroundProj): void {
    if (this.bodies.length === 0) return;
    const ctx = this.ctx;
    const now = world.tick / TICK_RATE;
    const k = proj.k;
    ctx.save();
    for (const b of this.bodies) {
      const age = now - b.born;
      const fade = age < LIE ? 1 : Math.max(0, 1 - (age - LIE) / FADE);
      if (fade <= 0) continue;
      const [sx, sy] = proj.at(b.x, b.y);
      if (!proj.onScreen(sx, sy)) continue;
      // A slab lying on the ground, long across the way he faced.
      const len = b.mounted ? 11 : 6;
      const wid = b.mounted ? 5 : 2.6;
      const c = Math.cos(b.a);
      const s = Math.sin(b.a);
      const pts: [number, number][] = [];
      for (const [u, v] of [[-len, -wid], [len, -wid], [len, wid], [-len, wid]]) {
        const wx = b.x + (u * c - v * s) / 2;
        const wy = b.y + (u * s + v * c) / 2;
        const p = proj.cam.project(wx, wy, proj.ground(b.x, b.y) + 0.8);
        pts.push([p.sx, p.sy]);
      }
      ctx.globalAlpha = 0.85 * fade;
      ctx.fillStyle = b.player === this.viewer ? "rgb(70, 86, 112)" : "rgb(120, 72, 60)";
      ctx.beginPath();
      ctx.moveTo(pts[0][0], pts[0][1]);
      for (let i = 1; i < 4; i++) ctx.lineTo(pts[i][0], pts[i][1]);
      ctx.closePath();
      ctx.fill();
      ctx.globalAlpha = 0.25 * fade;
      ctx.fillStyle = "rgb(74, 40, 28)";
      ctx.beginPath();
      ctx.ellipse(sx, sy + 1, 5 * k * 1.4, 2.5 * k * 1.4, 0, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  private drawOrder(g: Group, proj: GroundProj, ctx: CanvasRenderingContext2D): void {
    if (g.stance === "idle" || g.stance === "recover") return;
    ctx.save();
    ctx.strokeStyle = colorFor(g.player, this.viewer);
    ctx.lineWidth = 2;
    ctx.globalAlpha = 0.7;
    ctx.lineJoin = "round";
    if (g.stance === "hold") {
      ctx.setLineDash([7, 5]);
      ctx.beginPath();
      proj.ring(ctx, g.holdX, g.holdY, g.holdRadius, 8);
      ctx.stroke();
    }
    if (g.stance === "patrol" && g.patrol.length >= 4) {
      ctx.setLineDash([9, 6]);
      ctx.beginPath();
      ctx.moveTo(...proj.at(g.patrol[0], g.patrol[1]));
      for (let i = 2; i < g.patrol.length; i += 2) ctx.lineTo(...proj.at(g.patrol[i], g.patrol[i + 1]));
      ctx.closePath();
      ctx.stroke();
    }
    if (g.path.length >= 2) {
      ctx.setLineDash(g.stance === "attack" ? [] : [8, 6]);
      ctx.beginPath();
      ctx.moveTo(...proj.at(g.anchorX, g.anchorY));
      for (let i = 0; i < g.path.length; i += 2) ctx.lineTo(...proj.at(g.path[i], g.path[i + 1]));
      ctx.stroke();
      ctx.setLineDash([]);
      const [ex, ey] = proj.at(g.path[g.path.length - 2], g.path[g.path.length - 1]);
      const [qx, qy] = g.path.length >= 4 ? proj.at(g.path[g.path.length - 4], g.path[g.path.length - 3]) : proj.at(g.anchorX, g.anchorY);
      const heading = Math.atan2(ey - qy, ex - qx);
      ctx.globalAlpha = 0.9;
      ctx.fillStyle = ctx.strokeStyle;
      if (g.stance === "attack") {
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.moveTo(ex - 6, ey - 6); ctx.lineTo(ex + 6, ey + 6);
        ctx.moveTo(ex + 6, ey - 6); ctx.lineTo(ex - 6, ey + 6);
        ctx.stroke();
      } else {
        const h = g.stance === "retreat" ? heading + Math.PI : heading;
        ctx.beginPath();
        ctx.moveTo(ex + Math.cos(h) * 8, ey + Math.sin(h) * 8);
        ctx.lineTo(ex + Math.cos(h + 2.5) * 8, ey + Math.sin(h + 2.5) * 8);
        ctx.lineTo(ex + Math.cos(h - 2.5) * 8, ey + Math.sin(h - 2.5) * 8);
        ctx.closePath();
        ctx.fill();
      }
    }
    ctx.restore();
  }

  private drawSelection(world: World, g: Group, proj: GroundProj): void {
    const p = presenceOf(world, g, this.viewer);
    if (p.n === 0) return;
    const ctx = this.ctx;
    ctx.save();
    ctx.strokeStyle = "#fff6d8";
    ctx.lineWidth = 2;
    ctx.setLineDash([6, 4]);
    ctx.globalAlpha = 0.95;
    ctx.beginPath();
    proj.ring(ctx, p.x, p.y, g.radius + 12, 12);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.globalAlpha = 0.18;
    ctx.fillStyle = "#fff6d8";
    ctx.fill();
    ctx.restore();
  }

  private rememberSightings(world: World): void {
    const viewer = this.viewer;
    const inView = new Set<number>();
    for (const g of world.groups) {
      if (g.player === viewer || !g.seenBy[viewer]) continue;
      const p = presenceOf(world, g, viewer);
      if (p.n === 0) continue;
      inView.add(g.id);
      this.lastSeen.set(g.id, { x: p.x, y: p.y, tick: world.tick, n: p.n, radius: g.radius, player: g.player, emptySince: -1 });
    }
    for (const [id, seen] of this.lastSeen) {
      if (inView.has(id)) continue;
      if (!this.perception.ground(seen.x, seen.y)) seen.emptySince = -1;
      else if (seen.emptySince < 0) seen.emptySince = world.tick;
      const disproved = seen.emptySince >= 0 && world.tick - seen.emptySince > EMPTY_GROUND_TICKS;
      if (world.tick - seen.tick > MEMORY_TICKS || disproved) this.lastSeen.delete(id);
    }
  }

  private drawLastSeen(world: World, proj: GroundProj): void {
    const ctx = this.ctx;
    ctx.save();
    for (const [id, seen] of this.lastSeen) {
      if (seen.tick === world.tick) {
        const g = world.groupById(id);
        if (g && g.seenBy[this.viewer]) continue;
      }
      const age = world.tick - seen.tick;
      const fade = age <= MEMORY_HOLD_TICKS ? 1 : Math.max(0, 1 - (age - MEMORY_HOLD_TICKS) / (MEMORY_TICKS - MEMORY_HOLD_TICKS));
      if (fade <= 0) continue;
      const [sx, sy] = proj.at(seen.x, seen.y);
      if (!proj.onScreen(sx, sy)) continue;
      ctx.globalAlpha = 0.6 * fade;
      ctx.strokeStyle = colorFor(seen.player, this.viewer);
      ctx.lineWidth = 2;
      ctx.setLineDash([4, 5]);
      ctx.beginPath();
      proj.ring(ctx, seen.x, seen.y, Math.max(20, seen.radius), 10);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.globalAlpha = Math.max(0.6, fade);
      label(ctx, String(seen.n), sx, sy + 5, colorFor(seen.player, this.viewer));
    }
    ctx.restore();
  }

  private drawHalos(world: World, proj: GroundProj, zoom: number): void {
    const ctx = this.ctx;
    const strength = Math.min(1, (HALO_ZOOM - zoom) / (HALO_ZOOM - 0.45));
    ctx.save();
    for (const g of world.groups) {
      if (g.player !== this.viewer && !g.seenBy[this.viewer]) continue;
      const p = presenceOf(world, g, this.viewer);
      if (p.n === 0) continue;
      ctx.globalAlpha = 0.28 * strength;
      ctx.fillStyle = colorFor(g.player, this.viewer);
      ctx.beginPath();
      proj.ring(ctx, p.x, p.y, Math.max(16, p.spread * 1.6 + 8));
      ctx.fill();
    }
    ctx.restore();
  }

  // -- standing up ------------------------------------------------------------

  private drawStanding(world: World, cam: IsoCamera, prev: Snapshot, alpha: number, clock: number): void {
    const ctx = this.ctx;
    const s = world.soldiers;
    const a = ISO_K * cam.zoom;
    const bucket = scaleBucket(a);
    const sc = a / bucket;
    const b = cam.bounds(48);
    const viewerBit = this.viewer === 0 ? 1 : 2;
    const stands = this.stands;
    stands.length = 0;
    const shadows = this.shadows ? new Path2D() : null;
    const reduced = motion.reduced;

    for (let id = 0; id < s.count; id++) {
      if (s.alive[id] !== 1) continue;
      const own = s.player[id] === this.viewer;
      if (!own && (s.seen[id] & viewerBit) === 0) continue;
      const cx = s.x[id];
      const cy = s.y[id];
      if (cx < b.x0 || cx > b.x1 || cy < b.y0 || cy > b.y1) continue;
      const px = prev.x[id];
      const py = prev.y[id];
      const jump = Math.abs(cx - px) + Math.abs(cy - py) > 40 || !Number.isFinite(px);
      const x = jump ? cx : px + (cx - px) * alpha;
      const y = jump ? cy : py + (cy - py) * alpha;
      const f0 = prev.facing[id];
      const f1 = s.facing[id];
      let df = f1 - f0;
      while (df > Math.PI) df -= Math.PI * 2;
      while (df < -Math.PI) df += Math.PI * 2;
      const facing = jump || !Number.isFinite(f0) ? f1 : f0 + df * alpha;
      const type = world.typeOf(id);
      const moving = !jump && Math.abs(cx - px) + Math.abs(cy - py) > 0.08;
      let pose: Pose = "idle";
      if (this.strikeUntil[id] > clock) pose = "strike";
      else if (moving && !reduced) pose = Math.floor(clock * 6 + (id % 7) * 0.37) % 2 === 0 ? "stepA" : "stepB";
      const z = this.heightAt(x, y);
      const p = cam.project(x, y, z);
      const sp = spriteFor(type, pose, dirFor(facing - cam.yaw), own, bucket);
      // A shadow under every man lifts him off the ground. Skipped outright
      // when shadows are off: no path built, no fill issued.
      if (shadows) {
        const r = (MOUNTED.has(type) ? 7 : 3.6) * a * 1.4;
        shadows.moveTo(p.sx + r, p.sy);
        shadows.ellipse(p.sx, p.sy, r, r / 2, 0, 0, Math.PI * 2);
      }
      stands.push({
        d: cam.depth(x, y, z), sx: p.sx, sy: p.sy, img: sp.canvas as CanvasImageSource,
        w: sp.canvas.width, h: sp.canvas.height, ox: sp.ox, oy: sp.oy, s: sc, alpha: 1,
      });
    }
    if (shadows) {
      ctx.fillStyle = "rgba(20, 16, 10, 0.24)";
      ctx.fill(shadows);
    }

    this.props.sync();
    this.props.forEachIn(b.x0, b.y0, b.x1, b.y1, (prop) => {
      const z = this.terrain.height(Math.floor(prop.x / TILE_SIZE), Math.floor(prop.y / TILE_SIZE));
      const p = cam.project(prop.x, prop.y, z);
      if (p.sx < -80 || p.sy < -120 || p.sx > cam.viewW + 80 || p.sy > cam.viewH + 120) return;
      const { sprite, scale } = propSprite(prop, cam.quarter, a, this.lightAt(world, prop.x, prop.y));
      stands.push({
        d: cam.depth(prop.x, prop.y, z) - 0.5, sx: p.sx, sy: p.sy, img: sprite.canvas as CanvasImageSource,
        w: sprite.canvas.width, h: sprite.canvas.height, ox: sprite.ox, oy: sprite.oy, s: scale, alpha: 1,
      });
    });

    stands.sort((p, q) => p.d - q.d);
    const smooth = ctx.imageSmoothingEnabled;
    ctx.imageSmoothingEnabled = false;
    for (const t of stands) {
      ctx.drawImage(t.img, t.sx - t.ox * t.s, t.sy - t.oy * t.s, t.w * t.s, t.h * t.s);
    }
    ctx.imageSmoothingEnabled = smooth;
  }

  /** One voxel figure, for ghosts and previews drawn by the view. */
  drawFigure(cam: IsoCamera, type: UnitTypeId, x: number, y: number, facing: number, friend: boolean, alpha: number): void {
    const a = ISO_K * cam.zoom;
    const bucket = scaleBucket(a);
    const sc = a / bucket;
    const p = cam.project(x, y, this.heightAt(x, y));
    const sp = spriteFor(type, "idle", dirFor(facing - cam.yaw), friend, bucket);
    const ctx = this.ctx;
    const was = ctx.globalAlpha;
    ctx.globalAlpha = was * alpha;
    ctx.drawImage(sp.canvas as CanvasImageSource, p.sx - sp.ox * sc, p.sy - sp.oy * sc, sp.canvas.width * sc, sp.canvas.height * sc);
    ctx.globalAlpha = was;
  }

  // -- in the air -------------------------------------------------------------

  private drawFlying(cam: IsoCamera, proj: GroundProj, now: number): void {
    const ctx = this.ctx;
    const a = proj.k;
    ctx.save();
    // Dust first: it is on the ground. Garnish only: skipped when effects
    // are off (the sim still steps; arrows below still draw).
    if (this.effects) {
      this.puffs = this.puffs.filter((d) => now - d.born < 1.1);
      for (const d of this.puffs) {
        const t = (now - d.born) / 1.1;
        const [sx, sy] = proj.above(d.x, d.y, t * 10);
        const size = Math.max(2, d.r * a * (0.6 + t));
        ctx.globalAlpha = 0.32 * (1 - t);
        ctx.fillStyle = "#cdb892";
        ctx.fillRect(Math.round(sx - size / 2), Math.round(sy - size / 2), Math.round(size), Math.round(size));
      }
    }
    // Arrows, bolts and stones on their arcs.
    this.shots = this.shots.filter((s) => now - s.born < s.flight);
    for (const s of this.shots) {
      const t = (now - s.born) / s.flight;
      if (t < 0) continue;
      const pos = (u: number): { sx: number; sy: number } => {
        const d = Math.hypot(s.x1 - s.x0, s.y1 - s.y0);
        const arc = Math.min(70, d * 0.22) * 4 * u * (1 - u);
        return cam.project(s.x0 + (s.x1 - s.x0) * u, s.y0 + (s.y1 - s.y0) * u, s.z0 + (s.z1 - s.z0) * u + arc);
      };
      const head = pos(t);
      const tail = pos(Math.max(0, t - 0.08));
      if (s.type === "siege") {
        const r = Math.max(2, 3.2 * a);
        ctx.globalAlpha = 1;
        ctx.fillStyle = "#4b463f";
        ctx.fillRect(Math.round(head.sx - r), Math.round(head.sy - r), Math.round(r * 2), Math.round(r * 2));
      } else if (s.type === "mage") {
        ctx.globalAlpha = 0.95;
        ctx.strokeStyle = "#9fe6ff";
        ctx.lineWidth = Math.max(2, 2.4 * a);
        ctx.beginPath(); ctx.moveTo(tail.sx, tail.sy); ctx.lineTo(head.sx, head.sy); ctx.stroke();
      } else if (s.type === "slinger") {
        ctx.globalAlpha = 1;
        ctx.fillStyle = "#3d372f";
        ctx.fillRect(Math.round(head.sx - 1), Math.round(head.sy - 1), 2, 2);
      } else {
        ctx.globalAlpha = 0.95;
        ctx.strokeStyle = "#3b2a18";
        ctx.lineWidth = Math.max(1, 1.2 * a);
        ctx.beginPath(); ctx.moveTo(tail.sx, tail.sy); ctx.lineTo(head.sx, head.sy); ctx.stroke();
        ctx.fillStyle = "#f2ead6";
        ctx.fillRect(Math.round(tail.sx - 1), Math.round(tail.sy - 1), 2, 2);
      }
    }
    // Sparks and chips: tiny voxels that fly up and fall. Garnish: skipped
    // when effects are off.
    if (this.effects) {
      this.bits = this.bits.filter((b) => now - b.born < b.life);
      for (const b of this.bits) {
        const t = now - b.born;
        if (t < 0) continue;
        const z = Math.max(0, b.z + b.vz * t - 260 * t * t);
        const p = cam.project(b.x + b.vx * t * 0.4, b.y + b.vy * t * 0.4, this.heightAt(b.x, b.y) + (z - this.heightAt(b.x, b.y)));
        const size = Math.max(1.5, b.size * a * 1.6);
        ctx.globalAlpha = 1 - t / b.life;
        ctx.fillStyle = b.colour;
        ctx.fillRect(Math.round(p.sx - size / 2), Math.round(p.sy - size / 2), Math.round(size), Math.round(size));
      }
    }
    // Flashes: a ring spreading on the ground. Garnish: skipped when
    // effects are off.
    if (this.effects) {
      this.flashes = this.flashes.filter((f) => now - f.born < 0.7);
      for (const f of this.flashes) {
        const t = (now - f.born) / 0.7;
        if (t < 0) continue;
        ctx.globalAlpha = (1 - t) * (f.kind === "kill" ? 0.5 : 0.85);
        ctx.strokeStyle = f.kind === "kill" ? "#b8322a" : f.kind === "break" ? "#fff3c4" : colorFor(f.player, this.viewer);
        ctx.lineWidth = f.kind === "break" ? 3 : 2;
        ctx.beginPath();
        proj.ring(ctx, f.x, f.y, (f.kind === "kill" ? 6 : f.kind === "break" ? 40 : 28) * (0.4 + t));
        ctx.stroke();
        if (f.kind === "break" && t < 0.6) {
          const [sx, sy] = proj.above(f.x, f.y, 30);
          ctx.globalAlpha = 1 - t;
          label(ctx, "BROKEN", sx, sy, colorFor(f.player, this.viewer));
        }
      }
    }
    ctx.restore();
  }

  // -- ability overlays, borrowed from the story renderer -----------------------

  private drawLegacyOverlays(world: World, cam: IsoCamera, prev: Snapshot, clock: number): void {
    if (world.fields.length === 0 && !world.groups.some((g) => g.specialUntil > world.tick || g.stance === "recover" || g.buildTicks > 0) &&
      world.works.length === 0 && world.building.length === 0 && world.workings.length === 0) return;
    const ctx = this.ctx;
    ctx.save();
    const [a, b, c, d, e, f] = cam.groundMatrix(cam.focusZ);
    ctx.transform(a, b, c, d, e, f);
    this.legacy.drawGroundOverlays(world, GROUND_CAM, prev, clock, this.viewer);
    ctx.restore();
  }
}

/** A camera that maps world to world: the iso transform on the context does the rest. */
const GROUND_CAM = {
  x: 0, y: 0, zoom: 1, viewW: 1e9, viewH: 1e9,
  worldToScreenX: (x: number): number => x,
  worldToScreenY: (y: number): number => y,
  screenToWorldX: (x: number): number => x,
  screenToWorldY: (y: number): number => y,
  bounds: () => ({ x0: -1e9, y0: -1e9, x1: 1e9, y1: 1e9 }),
  setViewport: (): void => {},
  panByScreen: (): void => {},
  panByWorld: (): void => {},
  zoomAt: (): void => {},
} as unknown as Camera;

/** A tile's top as an iso quad, added to a path. */
function quad(path: Path2D, cam: IsoCamera, x: number, y: number, w: number, h: number, z: number): void {
  const p0 = cam.project(x, y, z), p1 = cam.project(x + w, y, z), p2 = cam.project(x + w, y + h, z), p3 = cam.project(x, y + h, z);
  path.moveTo(p0.sx, p0.sy);
  path.lineTo(p1.sx, p1.sy);
  path.lineTo(p2.sx, p2.sy);
  path.lineTo(p3.sx, p3.sy);
  path.closePath();
}

/** A short label on a block plate, centred above (x, y). */
export function label(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, colour: string): void {
  ctx.save();
  ctx.font = "700 13px ui-monospace, Menlo, monospace";
  ctx.textAlign = "center";
  ctx.textBaseline = "alphabetic";
  const w = ctx.measureText(text).width;
  const was = ctx.globalAlpha;
  ctx.globalAlpha = was * 0.92;
  ctx.fillStyle = "rgba(30, 26, 20, 0.55)";
  ctx.fillRect(Math.round(x - w / 2 - 5) + 2, Math.round(y - 14) + 2, Math.round(w + 10), 19);
  ctx.fillStyle = "rgba(246, 238, 216, 0.96)";
  ctx.fillRect(Math.round(x - w / 2 - 5), Math.round(y - 14), Math.round(w + 10), 19);
  ctx.globalAlpha = was;
  ctx.fillStyle = colour;
  ctx.fillText(text, Math.round(x), Math.round(y));
  ctx.restore();
}

export { FRIEND, FOE, UNIT_TYPE_IDS };
