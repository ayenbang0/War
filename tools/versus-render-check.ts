/**
 * versus-render-check: the iso camera's maths and the voxel renderer, headless.
 *
 * If this fails: the pen no longer lands where it is drawn (projection and
 * its inverse disagree, or the ground matrix disagrees with the projection),
 * the renderer hands NaN or Infinity to the canvas at some turn or zoom (which
 * silently blanks a whole layer in a browser), or men stop being drawn.
 *
 * The canvas is a recorder: every call is checked for non-finite numbers and
 * counted. No pixels are compared; that needs a browser.
 */

import { suggestVersusArmy, validateVersusSetup, VERSUS_MAPS } from "../src/content/versus.ts";
import { versusBattleWorld } from "../src/app/versus-battle.ts";
import { IsoCamera } from "../src/versus/iso-camera.ts";
import { VoxelRenderer } from "../src/versus/renderer.ts";
import { tileHeight } from "../src/versus/terrain-voxels.ts";
import { UNIT_TYPE_IDS } from "../src/content/unit-types.ts";
import { POSES, unitModel } from "../src/versus/voxel/units.ts";
import { modelFaces, dirFor, FRIEND, SPRITE_DIRS } from "../src/versus/voxel/raster.ts";
import { propsForTile } from "../src/versus/props.ts";
import type { OrderBody } from "../src/sim/orders.ts";

let failures = 0;
let checks = 0;
const ok = (cond: boolean, what: string, detail = ""): void => {
  checks++;
  if (cond) console.log("  ok   " + what + (detail ? "  (" + detail + ")" : ""));
  else {
    failures++;
    console.log("  FAIL " + what + (detail ? "  (" + detail + ")" : ""));
  }
};

// -- a recording canvas ---------------------------------------------------------
const counts: Record<string, number> = {};
let bad: string | null = null;
const finite = (name: string, args: unknown[]): void => {
  for (const a of args) {
    if (typeof a === "number" && !Number.isFinite(a) && bad === null) bad = name + "(" + args.join(", ") + ")";
  }
};
function recorder(w = 1, h = 1): CanvasRenderingContext2D {
  const state: Record<string, unknown> = { globalAlpha: 1, imageSmoothingEnabled: true, canvas: { width: w, height: h } };
  return new Proxy({}, {
    get(_t, k: string) {
      if (k in state) return state[k];
      if (k === "measureText") return (s: string) => ({ width: s.length * 7 });
      if (k === "createLinearGradient") return (...a: number[]) => { finite(k, a); return { addColorStop() {} }; };
      if (k === "getTransform") return () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 });
      return (...a: unknown[]) => {
        counts[k] = (counts[k] ?? 0) + 1;
        finite(k, a);
      };
    },
    set(_t, k: string, v) {
      state[k] = v;
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
}
class FakeOffscreen {
  width: number;
  height: number;
  private readonly ctx: CanvasRenderingContext2D;
  constructor(w: number, h: number) {
    if (!(w > 0 && h > 0 && Number.isFinite(w) && Number.isFinite(h)) && bad === null) bad = "OffscreenCanvas(" + w + ", " + h + ")";
    this.width = w;
    this.height = h;
    this.ctx = recorder(w, h);
  }
  getContext(): CanvasRenderingContext2D {
    return this.ctx;
  }
}
class FakePath {
  moveTo(...a: number[]): void { finite("Path2D.moveTo", a); }
  lineTo(...a: number[]): void { finite("Path2D.lineTo", a); }
  ellipse(...a: number[]): void { finite("Path2D.ellipse", a); }
  closePath(): void {}
}
const g = globalThis as unknown as Record<string, unknown>;
g.OffscreenCanvas = FakeOffscreen;
g.Path2D = FakePath;

// -- camera maths ----------------------------------------------------------------
console.log("iso camera");
{
  const cam = new IsoCamera(6000, 4000);
  cam.setViewport(1280, 720);
  cam.x = 1500;
  cam.y = 1100;
  let worstInverse = 0;
  let worstMatrix = 0;
  for (let q = 0; q < 4; q++) {
    cam.quarter = q;
    for (const zoom of [0.45, 1, 3.2]) {
      cam.zoom = zoom;
      for (let i = 0; i < 50; i++) {
        const x = 1000 + ((i * 7919) % 1000);
        const y = 800 + ((i * 104729) % 600);
        const z = (i % 9) * 4;
        const p = cam.project(x, y, z);
        const back = cam.screenToPlane(p.sx, p.sy, z);
        worstInverse = Math.max(worstInverse, Math.hypot(back.x - x, back.y - y));
        const [a, b, c, d, e, f] = cam.groundMatrix(z);
        worstMatrix = Math.max(worstMatrix, Math.hypot(a * x + c * y + e - p.sx, b * x + d * y + f - p.sy));
      }
    }
  }
  ok(worstInverse < 1e-6, "screenToPlane inverts project at every turn and zoom", "worst " + worstInverse.toExponential(1));
  ok(worstMatrix < 1e-6, "the ground matrix agrees with project", "worst " + worstMatrix.toExponential(1));

  // Depth: nearer the viewer means lower on the screen, at every turn.
  let depthOk = true;
  for (let q = 0; q < 4; q++) {
    cam.quarter = q;
    const a = cam.project(1500, 1100, 0);
    const pts = [[1532, 1100], [1500, 1132], [1468, 1100], [1500, 1068]];
    for (const [x, y] of pts) {
      const p = cam.project(x, y, 0);
      if ((cam.depth(x, y) > cam.depth(1500, 1100)) !== (p.sy > a.sy)) depthOk = false;
    }
  }
  ok(depthOk, "painter's depth matches screen height on the ground at every turn");

  // A quarter turn about the screen centre keeps the ground under it there.
  cam.quarter = 0;
  cam.zoom = 1;
  cam.x = 1500;
  cam.y = 1100;
  const mid = cam.screenToPlane(640, 360, cam.focusZ);
  cam.rotate(1);
  const mid2 = cam.screenToPlane(640, 360, cam.focusZ);
  ok(Math.hypot(mid.x - mid2.x, mid.y - mid2.y) < 1e-6, "turning keeps the centre of the view in place");
  cam.rotate(-1);
  ok(cam.quarter === 0, "Q undoes E");
}

// -- voxel models and facings ----------------------------------------------------
console.log("voxel models");
{
  let empty = 0;
  let nonFinite = 0;
  for (const id of UNIT_TYPE_IDS) {
    for (const pose of POSES) {
      const m = unitModel(id, pose);
      if (m.filled() === 0) empty++;
      for (const yaw of [0, Math.PI / 4, Math.PI]) {
        for (const f of modelFaces(m, yaw, 1, FRIEND)) for (const v of f.pts) if (!Number.isFinite(v)) nonFinite++;
      }
    }
  }
  ok(empty === 0, "every troop has a model in every pose", UNIT_TYPE_IDS.length + " types x " + POSES.length + " poses");
  ok(nonFinite === 0, "model faces are finite at every facing");
  // Facing: a model facing +x at yaw 0 has its front toward screen
  // right-down; at yaw pi, toward left-up. A levelled pike shows it plainly.
  const front = (yaw: number): number => {
    const faces = modelFaces(unitModel("pike", "strike"), yaw, 1, FRIEND);
    let sx = -Infinity;
    for (const f of faces) for (let i = 0; i < 8; i += 2) sx = Math.max(sx, f.pts[i]);
    return sx;
  };
  ok(front(0) > front(Math.PI), "a pike faced east reaches further right on screen than faced west");
  let dirsOk = true;
  for (let d = 0; d < SPRITE_DIRS; d++) if (dirFor((d / SPRITE_DIRS) * Math.PI * 2) !== d) dirsOk = false;
  ok(dirsOk && dirFor(-Math.PI / 2) === 6 && dirFor(Math.PI * 4) === 0, "facings map to the eight baked directions, wrapped");
}

// -- terrain and the renderer on every map ----------------------------------------
console.log("terrain and renderer");
for (const map of VERSUS_MAPS) {
  const setup = validateVersusSetup({ mapId: map.id, modeId: "objectives", budget: 180, seed: 4242, round: 0 });
  const armies = [suggestVersusArmy(setup, "maneuver"), suggestVersusArmy(setup, "aggressive")] as const;
  const { world } = versusBattleWorld(setup, armies);
  const grid = world.terrain;
  let hBad = 0;
  let props = 0;
  for (let ty = 0; ty < grid.height; ty++) {
    for (let tx = 0; tx < grid.width; tx++) {
      const h = tileHeight(grid, tx, ty);
      if (!Number.isFinite(h) || h < 0 || h > 120) hBad++;
      props += propsForTile(grid, tx, ty).length;
    }
  }
  ok(hBad === 0, map.id + ": every column height is sane", grid.width + "x" + grid.height + " tiles, " + props + " props");

  const ctx = recorder(1280, 720);
  for (const viewer of [0, 1]) {
    const r = new VoxelRenderer(ctx, world, viewer);
    const cam = new IsoCamera(grid.worldWidth, grid.worldHeight);
    cam.heightAt = r.heightAt;
    cam.setViewport(1280, 720);
    // Look at this viewer's own men.
    const s = world.soldiers;
    let cx = 0;
    let cy = 0;
    let n = 0;
    for (let i = 0; i < s.count; i++) if (s.alive[i] === 1 && s.player[i] === viewer) { cx += s.x[i]; cy += s.y[i]; n++; }
    cam.x = cx / n;
    cam.y = cy / n;
    const prev = { x: new Float64Array(s.x), y: new Float64Array(s.y), facing: new Float64Array(s.facing) };
    for (let q = 0; q < 4; q++) {
      for (const zoom of [0.45, 1.2, 3.2]) {
        cam.quarter = q;
        cam.zoom = zoom;
        cam.setViewport(1280, 720);
        bad = null;
        const before = counts.drawImage ?? 0;
        r.draw(world, cam, prev, 0.5, [world.groups.find((gr) => gr.player === viewer)?.id ?? -1], 1, () => {
          r.drawFigure(cam, "line", cam.x, cam.y, 0.3, true, 0.5);
        });
        const drawn = (counts.drawImage ?? 0) - before;
        if (bad !== null || drawn === 0) {
          ok(false, map.id + " viewer " + viewer + " turn " + q + " zoom " + zoom, bad ?? "nothing drawn");
        }
      }
    }
    ok(true, map.id + " viewer " + viewer + ": all turns and zooms draw, finite");
  }

  // Fight a while and draw the effects: arrows, sparks, the fallen. Each
  // side forms its men into two companies first, as a player would.
  for (const player of [0, 1]) {
    const men = world.soldiersOf(player);
    const per = Math.ceil(men.length / 2);
    for (let k = 0; k < 2; k++) {
      const slice = men.slice(k * per, (k + 1) * per);
      if (slice.length > 0) world.orders.issue({ kind: "group", men: slice, token: k + 1 }, player, world.tick);
    }
  }
  world.flushSetup();
  ok(world.groups.length >= 2, map.id + ": both sides formed companies", world.groups.length + " companies");
  world.deploying = false;
  const r = new VoxelRenderer(ctx, world, 0);
  const cam = new IsoCamera(grid.worldWidth, grid.worldHeight);
  cam.heightAt = r.heightAt;
  cam.setViewport(1280, 720);
  cam.x = grid.worldWidth / 2;
  cam.y = grid.worldHeight / 2;
  cam.zoom = 0.6;
  const s = world.soldiers;
  const prev = { x: new Float64Array(s.capacity), y: new Float64Array(s.capacity), facing: new Float64Array(s.capacity) };
  let events = 0;
  let metAt = -1;
  bad = null;
  // March until they meet, then fight a while longer for the effects.
  for (let t = 0; t < 12000 && !world.outcome && (metAt < 0 || t < metAt + 600); t++) {
    if (t % 10 === 0) {
      for (const player of [0, 1]) {
        const foe = world.soldiersOf(1 - player);
        if (foe.length === 0) continue;
        let fx = 0;
        let fy = 0;
        for (const m of foe) { fx += s.x[m]; fy += s.y[m]; }
        for (const gr of world.groups) {
          if (gr.player !== player) continue;
          const body: OrderBody = { kind: "move", squad: gr.id, path: [fx / foe.length, fy / foe.length] };
          world.orders.issue(body, player, world.tick + 1);
        }
      }
    }
    prev.x.set(s.x);
    prev.y.set(s.y);
    prev.facing.set(s.facing);
    world.step();
    events += world.events.length;
    if (metAt < 0 && events > 0) metAt = t;
    r.ingest(world, t / 20);
    if (t % 25 === 0 && (metAt >= 0 || t % 400 === 0)) {
      cam.quarter = (t / 25) & 3;
      r.kickDust(cam.x, cam.y, t / 20, 20, 1);
      r.draw(world, cam, prev, 0.5, [], t / 20);
    }
  }
  ok(events > 0, map.id + ": the armies met", events + " blows over " + world.tick + " ticks");
  ok(bad === null, map.id + ": battle effects draw finite at every turn", bad ?? "");
}

console.log(failures === 0 ? "versus-render-check: " + checks + "/" + checks + " passed" : "versus-render-check: " + failures + " FAILED");
if (failures > 0) process.exit(1);
