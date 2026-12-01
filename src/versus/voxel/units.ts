/**
 * Voxel models for every unit type on the roster, in four poses.
 *
 * All built from boxes in code. A humanoid stands at the middle of its grid
 * (body centre x = CX, y = CY) facing +x; weapons stick out forward or up.
 * Poses: idle, two walking steps, and a strike (the weapon arm forward, a
 * spear lowered, a bow drawn) used while the man is fighting.
 */

import type { UnitTypeId } from "../../content/unit-types.ts";
import { TEAM, TEAM_DARK, VoxelModel } from "./model.ts";

export type Pose = "idle" | "stepA" | "stepB" | "strike";
export const POSES: readonly Pose[] = ["idle", "stepA", "stepB", "strike"];

const SKIN = "#e2b48a";
const HAIR = "#4a3322";
const STEEL = "#b9bec6";
const STEEL_DARK = "#6d737c";
const WOOD = "#8a5a32";
const WOOD_DARK = "#5e3b1f";
const LEATHER = "#7b4e2b";
const CLOTH = "#e9e1cf";
const GOLD = "#e3b23c";
const BOOT = "#3b2e24";
const HORSE = "#6f4a2d";
const HORSE_DARK = "#4b3020";
const DOG = "#857b70";
const ROPE = "#c9b48a";
const GLOW = "#9fe6ff";

/** Grid for one man: room for a spear overhead and a pike out front. */
const MAN = { sx: 20, sy: 12, sz: 18 };
const CX = 9;
const CY = 5;

type Body = {
  /** Torso colour (TEAM for a coat, STEEL for armour). */
  torso?: string | number;
  legs?: string | number;
  head?: "helmet" | "hood" | "bare" | "cap" | "hat" | "crown";
  headColour?: string | number;
  /** Robe to the ground instead of legs (mages, healers). */
  robe?: string | number;
  /** Extra height: a champion stands a head above the line. */
  tall?: number;
  /** Shift the whole man (a rider sits on a horse). */
  ox?: number;
  oz?: number;
  /** Seated: no legs. */
  seated?: boolean;
};

/**
 * A man facing +x at (CX, CY). Returns the hand positions so the weapon can
 * be put in them: right hand (y high), left hand (y low).
 */
function man(m: VoxelModel, pose: Pose, b: Body): { rx: number; ry: number; rz: number; lx: number; ly: number; lz: number; top: number } {
  const ox = b.ox ?? 0;
  const oz = b.oz ?? 0;
  const t = b.tall ?? 0;
  const x0 = CX + ox;
  const legs = b.legs ?? TEAM_DARK;
  // Legs (two of them, each 2 deep x 2 wide), stepping.
  if (!b.seated && b.robe === undefined) {
    const fwdL = pose === "stepA" ? 1 : pose === "stepB" ? -1 : 0;
    const fwdR = -fwdL;
    m.box(x0 + fwdL, CY - 2, oz + 0, x0 + 1 + fwdL, CY - 1, oz + 0, BOOT);
    m.box(x0 + fwdL, CY - 2, oz + 1, x0 + 1 + fwdL, CY - 1, oz + 3, legs);
    m.box(x0 + fwdR, CY + 1, oz + 0, x0 + 1 + fwdR, CY + 2, oz + 0, BOOT);
    m.box(x0 + fwdR, CY + 1, oz + 1, x0 + 1 + fwdR, CY + 2, oz + 3, legs);
    m.box(x0, CY - 2, oz + 3, x0 + 1, CY + 2, oz + 3, legs);
  } else if (b.robe !== undefined) {
    m.box(x0 - 1, CY - 2, oz + 0, x0 + 2, CY + 2, oz + 2, b.robe);
    m.box(x0, CY - 2, oz + 3, x0 + 1, CY + 2, oz + 3, b.robe);
  }
  const base = oz + (b.seated ? 0 : 4);
  const torso = b.torso ?? TEAM;
  // Torso, belt.
  m.box(x0, CY - 2, base, x0 + 1, CY + 2, base + 3 + t, torso);
  m.box(x0, CY - 2, base, x0 + 1, CY + 2, base, b.robe !== undefined ? GOLD : LEATHER);
  // Arms hang at the sides; the strike pose swings the right arm forward.
  const armTop = base + 3 + t;
  const strike = pose === "strike";
  m.box(x0, CY - 3, armTop - 2, x0 + (strike ? 1 : 0), CY - 3, armTop, torso);
  m.dot(x0 + (strike ? 1 : 0), CY - 3, armTop - 3, SKIN);
  if (strike) {
    m.box(x0 + 1, CY + 3, armTop - 1, x0 + 3, CY + 3, armTop - 1, torso);
    m.dot(x0 + 4, CY + 3, armTop - 1, SKIN);
  } else {
    m.box(x0, CY + 3, armTop - 2, x0, CY + 3, armTop, torso);
    m.dot(x0, CY + 3, armTop - 3, SKIN);
  }
  // Head.
  const hz = armTop + 1;
  m.box(x0, CY - 1, hz, x0 + 1, CY + 1, hz + 2, SKIN);
  m.dot(x0 + 1, CY - 1, hz + 1, "#2a2018").dot(x0 + 1, CY + 1, hz + 1, "#2a2018");
  const hc = b.headColour;
  switch (b.head ?? "bare") {
    case "helmet":
      m.box(x0 - 1, CY - 1, hz + 2, x0 + 1, CY + 1, hz + 3, hc ?? STEEL);
      m.dot(x0, CY, hz + 4, hc ?? STEEL_DARK);
      break;
    case "hood":
      m.box(x0 - 1, CY - 1, hz + 1, x0, CY + 1, hz + 3, hc ?? TEAM_DARK);
      m.box(x0 + 1, CY - 1, hz + 3, x0 + 1, CY + 1, hz + 3, hc ?? TEAM_DARK);
      break;
    case "cap":
      m.box(x0, CY - 1, hz + 3, x0 + 1, CY + 1, hz + 3, hc ?? LEATHER);
      break;
    case "hat":
      m.box(x0 - 1, CY - 2, hz + 3, x0 + 2, CY + 2, hz + 3, hc ?? TEAM_DARK);
      m.box(x0, CY - 1, hz + 4, x0 + 1, CY + 1, hz + 5, hc ?? TEAM_DARK);
      m.dot(x0, CY, hz + 6, hc ?? TEAM_DARK);
      break;
    case "crown":
      m.box(x0 - 1, CY - 1, hz + 2, x0 + 1, CY + 1, hz + 3, STEEL);
      m.dot(x0 - 1, CY - 1, hz + 4, GOLD).dot(x0 - 1, CY + 1, hz + 4, GOLD).dot(x0 + 1, CY, hz + 4, GOLD);
      break;
    default:
      m.box(x0 - 1, CY - 1, hz + 2, x0, CY + 1, hz + 3, HAIR);
  }
  return {
    rx: x0 + (strike ? 4 : 0), ry: CY + 3, rz: armTop - (strike ? 1 : 3),
    lx: x0 + (strike ? 1 : 0), ly: CY - 3, lz: armTop - 3,
    top: hz + 3,
  };
}

/** A horse facing +x under a rider; returns the saddle height. */
function horse(m: VoxelModel, pose: Pose, coat = HORSE, barding?: string | number): number {
  const x0 = CX - 5;
  const step = pose === "stepA" ? 1 : pose === "stepB" ? -1 : 0;
  // Legs, trotting.
  for (const [lx, ly, s] of [[x0 + 1, CY - 1, step], [x0 + 1, CY + 1, -step], [x0 + 8, CY - 1, -step], [x0 + 8, CY + 1, step]] as const) {
    m.box(lx + s, ly, 0, lx + s, ly, 3, HORSE_DARK);
  }
  // Barrel.
  m.box(x0, CY - 1, 4, x0 + 9, CY + 1, 7, coat);
  if (barding !== undefined) {
    m.box(x0, CY - 2, 4, x0 + 9, CY - 2, 6, barding);
    m.box(x0, CY + 2, 4, x0 + 9, CY + 2, 6, barding);
  }
  // Neck and head, the head dropped in a charge.
  const lunge = pose === "strike" ? 1 : 0;
  m.box(x0 + 9, CY, 7, x0 + 10, CY, 10 - lunge, coat);
  m.box(x0 + 10, CY - 1, 10 - lunge, x0 + 12, CY + 1, 11 - lunge, coat);
  m.dot(x0 + 12, CY, 10 - lunge, HORSE_DARK);
  m.box(x0 + 9, CY, 11 - lunge, x0 + 9, CY, 12 - lunge, HORSE_DARK); // mane
  // Tail.
  m.box(x0 - 1, CY, 5, x0 - 1, CY, 7, HORSE_DARK);
  return 8;
}

function hound(m: VoxelModel, pose: Pose, dx: number, dy: number): void {
  const x0 = CX - 3 + dx;
  const y0 = CY + dy;
  const s = pose === "stepA" ? 1 : pose === "stepB" ? -1 : 0;
  m.box(x0 + s, y0, 0, x0 + s, y0, 1, DOG).box(x0 + 4 - s, y0, 0, x0 + 4 - s, y0, 1, DOG);
  m.box(x0, y0, 2, x0 + 4, y0 + 1, 3, DOG);
  const lunge = pose === "strike" ? 1 : 0;
  m.box(x0 + 5, y0, 3 - lunge, x0 + 6 + lunge, y0 + 1, 4 - lunge, DOG);
  m.dot(x0 + 6 + lunge, y0, 3 - lunge, "#2b2420");
  m.dot(x0 + 5, y0, 5 - lunge, "#5f564d").dot(x0 + 5, y0 + 1, 5 - lunge, "#5f564d");
  m.dot(x0 - 1, y0, 4, DOG);
  m.box(x0 + 1, y0, 4, x0 + 2, y0 + 1, 4, TEAM); // collar cloth
}

function build(id: UnitTypeId, pose: Pose): VoxelModel {
  const strike = pose === "strike";
  switch (id) {
    case "line": {
      const m = new VoxelModel(MAN.sx, MAN.sy, MAN.sz);
      const h = man(m, pose, { head: "helmet" });
      // Round shield on the left arm.
      m.box(h.lx + 2, CY - 4, 4, h.lx + 2, CY - 2, 8, TEAM).dot(h.lx + 3, CY - 3, 6, STEEL);
      // Spear: upright, or levelled forward to strike.
      if (strike) m.line(h.rx - 3, h.ry, h.rz, h.rx + 6, h.ry, h.rz + 1, WOOD).dot(h.rx + 7, h.ry, h.rz + 1, STEEL);
      else m.line(h.rx + 1, h.ry, 1, h.rx + 1, h.ry, 15, WOOD).dot(h.rx + 1, h.ry, 16, STEEL);
      return m;
    }
    case "skirmisher": {
      const m = new VoxelModel(MAN.sx, MAN.sy, MAN.sz);
      const h = man(m, pose, { head: "bare", legs: LEATHER });
      m.line(CX - 1, CY - 1, 6, CX - 1, CY + 2, 11, WOOD); // javelins on the back
      m.line(CX - 1, CY, 6, CX - 1, CY + 3, 11, WOOD);
      if (strike) m.line(h.rx - 2, h.ry, h.rz + 2, h.rx + 3, h.ry, h.rz + 3, WOOD).dot(h.rx + 4, h.ry, h.rz + 3, STEEL);
      else m.line(h.rx + 1, h.ry, 3, h.rx + 1, h.ry, 10, WOOD).dot(h.rx + 1, h.ry, 11, STEEL);
      return m;
    }
    case "archer": {
      const m = new VoxelModel(MAN.sx, MAN.sy, MAN.sz);
      const h = man(m, pose, { head: "hood", legs: LEATHER });
      m.box(CX - 1, CY + 1, 6, CX - 1, CY + 2, 10, LEATHER).dot(CX - 1, CY + 1, 11, CLOTH); // quiver
      // Bow in the left hand, held out in front when drawing.
      const bx = h.lx + (strike ? 4 : 1);
      m.line(bx, CY - 3, 3, bx + 1, CY - 3, 6, WOOD).line(bx + 1, CY - 3, 6, bx, CY - 3, 10, WOOD);
      m.line(bx - (strike ? 2 : 0), CY - 3, 6, bx - (strike ? 2 : 0), CY - 3, 6, ROPE);
      return m;
    }
    case "crossbow": {
      const m = new VoxelModel(MAN.sx, MAN.sy, MAN.sz);
      const h = man(m, pose, { head: "helmet", headColour: STEEL_DARK });
      m.box(CX - 2, CY - 2, 5, CX - 2, CY + 2, 11, TEAM).box(CX - 2, CY, 12, CX - 2, CY, 12, TEAM_DARK); // pavise slung
      const z = strike ? 9 : 7;
      m.box(h.lx + 1, CY - 2, z, h.lx + 5, CY - 2, z, WOOD).box(h.lx + 4, CY - 4, z, h.lx + 4, CY, z, STEEL);
      return m;
    }
    case "pike": {
      const m = new VoxelModel(MAN.sx, MAN.sy, MAN.sz);
      const h = man(m, pose, { head: "cap", headColour: STEEL });
      // A pike levelled forward over the front rank, or sloped.
      if (strike) m.line(h.rx - 6, h.ry, h.rz, h.rx + 9, h.ry, h.rz + 1, WOOD).dot(h.rx + 10, h.ry, h.rz + 1, STEEL);
      else m.line(h.rx - 4, h.ry, 3, h.rx + 5, h.ry, 16, WOOD).dot(h.rx + 6, h.ry, 17, STEEL);
      return m;
    }
    case "guard": {
      const m = new VoxelModel(MAN.sx, MAN.sy, MAN.sz);
      const h = man(m, pose, { head: "helmet", torso: STEEL, legs: STEEL_DARK, headColour: STEEL_DARK });
      m.box(CX + 2, CY - 1, 5, CX + 2, CY + 1, 8, TEAM); // tabard
      m.box(h.lx + 2, CY - 4, 2, h.lx + 2, CY - 2, 10, TEAM).box(h.lx + 2, CY - 3, 5, h.lx + 2, CY - 3, 7, GOLD); // tower shield
      // Halberd.
      if (strike) m.line(h.rx - 2, h.ry, h.rz + 4, h.rx + 4, h.ry, h.rz - 1, WOOD).box(h.rx + 4, h.ry, h.rz - 2, h.rx + 5, h.ry, h.rz, STEEL);
      else m.line(h.rx + 1, h.ry, 1, h.rx + 1, h.ry, 15, WOOD).box(h.rx + 2, h.ry, 13, h.rx + 2, h.ry, 15, STEEL).dot(h.rx + 1, h.ry, 16, STEEL);
      return m;
    }
    case "mage": {
      const m = new VoxelModel(MAN.sx, MAN.sy, MAN.sz);
      const h = man(m, pose, { head: "hat", robe: TEAM, torso: TEAM });
      const sx = h.rx + (strike ? 0 : 1);
      m.line(sx, h.ry, 1, sx, h.ry, 14, WOOD_DARK);
      m.box(sx, h.ry, 15, sx, h.ry, 15, GLOW).dot(sx, h.ry, 15, GLOW, true).dot(sx + (strike ? 1 : 0), h.ry, 16, GLOW, true);
      return m;
    }
    case "healer": {
      const m = new VoxelModel(MAN.sx, MAN.sy, MAN.sz);
      const h = man(m, pose, { head: "hood", headColour: CLOTH, robe: CLOTH, torso: CLOTH });
      m.box(CX + 2, CY, 5, CX + 2, CY, 9, TEAM).box(CX + 2, CY - 1, 7, CX + 2, CY + 1, 7, TEAM); // sash cross
      m.box(h.lx, CY - 4, 3, h.lx + 1, CY - 4, 5, LEATHER); // satchel
      return m;
    }
    case "builder": {
      const m = new VoxelModel(MAN.sx, MAN.sy, MAN.sz);
      const h = man(m, pose, { head: "cap", torso: TEAM, legs: LEATHER });
      m.box(CX + 2, CY - 1, 4, CX + 2, CY + 1, 7, LEATHER); // apron
      // Pick on the shoulder, or swung.
      if (strike) m.line(h.rx - 2, h.ry, h.rz + 5, h.rx + 3, h.ry, h.rz, WOOD).box(h.rx + 3, h.ry, h.rz - 1, h.rx + 4, h.ry, h.rz + 1, STEEL_DARK);
      else m.line(CX - 2, h.ry, 8, CX + 3, h.ry, 13, WOOD).box(CX + 3, h.ry, 12, CX + 4, h.ry, 14, STEEL_DARK);
      return m;
    }
    case "slinger": {
      const m = new VoxelModel(MAN.sx, MAN.sy, MAN.sz);
      const h = man(m, pose, { head: "bare", legs: CLOTH });
      m.box(CX - 1, CY - 2, 6, CX - 1, CY - 1, 7, LEATHER); // stone bag
      if (strike) m.line(h.rx, h.ry, h.rz, h.rx - 2, h.ry, h.rz + 5, ROPE).dot(h.rx - 2, h.ry, h.rz + 6, "#8d8d8d");
      else m.line(h.rx, h.ry, h.rz, h.rx, h.ry, h.rz - 2, ROPE).dot(h.rx, h.ry, h.rz - 3, "#8d8d8d");
      return m;
    }
    case "champion": {
      const m = new VoxelModel(MAN.sx, MAN.sy, MAN.sz + 2);
      const h = man(m, pose, { head: "crown", torso: STEEL, legs: TEAM_DARK, tall: 2 });
      m.box(CX + 2, CY - 1, 6, CX + 2, CY + 1, 10, TEAM).box(CX + 2, CY, 6, CX + 2, CY, 10, GOLD);
      m.box(CX - 1, CY - 2, 6, CX - 1, CY + 2, 12, TEAM_DARK); // cape
      // Greatsword over the shoulder, or brought down.
      if (strike) m.line(h.rx, h.ry, h.rz, h.rx + 8, h.ry, h.rz - 2, STEEL).box(h.rx - 1, h.ry - 1, h.rz, h.rx - 1, h.ry + 1, h.rz, GOLD);
      else m.line(h.rx, h.ry, h.rz, h.rx - 5, h.ry, h.rz + 8, STEEL).box(h.rx, h.ry - 1, h.rz + 1, h.rx, h.ry + 1, h.rz + 1, GOLD);
      return m;
    }
    case "banner": {
      const m = new VoxelModel(MAN.sx, MAN.sy, MAN.sz + 2);
      const h = man(m, pose, { head: "helmet" });
      const px = h.rx + 1;
      m.line(px, h.ry, 1, px, h.ry, 18, WOOD).dot(px, h.ry, 19, GOLD);
      // The colours: a flag streaming back from the pole, rippling as he walks.
      const ripple = pose === "stepA" ? 1 : 0;
      for (let i = 1; i <= 6; i++) {
        const dz = (i + ripple) % 3 === 0 ? -1 : 0;
        m.box(px - i, h.ry, 13 + dz, px - i, h.ry, 17 + dz, i % 2 === 0 ? TEAM : TEAM_DARK);
      }
      m.box(px - 3, h.ry, 15, px - 2, h.ry, 15, GOLD);
      return m;
    }
    case "drummer": {
      const m = new VoxelModel(MAN.sx, MAN.sy, MAN.sz);
      const h = man(m, pose, { head: "cap", headColour: TEAM_DARK });
      m.box(CX + 2, CY - 1, 4, CX + 3, CY + 1, 6, CLOTH).box(CX + 2, CY - 1, 4, CX + 3, CY + 1, 4, TEAM).box(CX + 2, CY - 1, 6, CX + 3, CY + 1, 6, TEAM);
      const up = pose === "stepA" || strike ? 2 : 0;
      m.line(CX + 1, CY - 2, 7 + up, CX + 3, CY - 1, 7, WOOD).line(CX + 1, CY + 2, 9 - up, CX + 3, CY + 1, 7, WOOD);
      void h;
      return m;
    }
    case "oathsworn": {
      const m = new VoxelModel(MAN.sx, MAN.sy, MAN.sz);
      const h = man(m, pose, { head: "helmet", torso: STEEL_DARK, legs: TEAM_DARK, headColour: STEEL_DARK });
      m.box(CX - 1, CY - 2, 5, CX - 1, CY + 2, 10, TEAM); // cloak
      m.box(CX + 2, CY - 1, 7, CX + 2, CY + 1, 7, GOLD); // the oath-chain
      if (strike) m.line(h.rx - 2, h.ry, h.rz + 5, h.rx + 4, h.ry, h.rz - 1, WOOD).box(h.rx + 4, h.ry, h.rz - 3, h.rx + 5, h.ry, h.rz, STEEL);
      else m.line(h.rx, h.ry, 2, h.rx, h.ry, 13, WOOD).box(h.rx + 1, h.ry, 11, h.rx + 2, h.ry, 14, STEEL);
      return m;
    }
    case "horse":
    case "scout":
    case "lancer": {
      const m = new VoxelModel(MAN.sx, MAN.sy, MAN.sz + 8);
      const barding = id === "lancer" ? TEAM : undefined;
      const coat = id === "scout" ? "#8a6a44" : id === "lancer" ? "#d8d0c0" : HORSE;
      const saddle = horse(m, pose, coat, barding);
      const rider = man(m, pose, {
        head: id === "scout" ? "hood" : "helmet",
        torso: id === "lancer" ? STEEL : TEAM,
        headColour: id === "scout" ? "#5b6b3a" : undefined,
        seated: true,
        oz: saddle,
        ox: 0,
      });
      // Legs astride.
      m.box(CX, CY - 2, saddle - 2, CX + 1, CY - 2, saddle, TEAM_DARK).box(CX, CY + 2, saddle - 2, CX + 1, CY + 2, saddle, TEAM_DARK);
      if (id === "lancer") {
        const z = strike ? rider.rz : rider.rz + 1;
        m.line(rider.rx - 4, rider.ry, z + (strike ? 0 : 4), rider.rx + 8, rider.ry, z + (strike ? 0 : 7), WOOD).dot(rider.rx + 9, rider.ry, z + (strike ? 0 : 7), STEEL);
        m.box(rider.rx + 1, rider.ry - 1, z + 3, rider.rx + 1, rider.ry, z + 4, TEAM); // pennon
      } else if (id === "horse") {
        if (strike) m.line(rider.rx, rider.ry, rider.rz + 1, rider.rx + 4, rider.ry, rider.rz + 2, STEEL);
        else m.line(rider.rx, rider.ry, rider.rz, rider.rx, rider.ry, rider.rz + 5, STEEL);
      } else {
        m.box(CX - 1, CY - 2, saddle + 2, CX - 1, CY + 2, saddle + 6, "#5b6b3a"); // cloak
        m.line(rider.rx, rider.ry, rider.rz + 2, rider.rx + 2, rider.ry, rider.rz + 3, "#c0a060"); // spyglass
      }
      return m;
    }
    case "hounds": {
      const m = new VoxelModel(MAN.sx, MAN.sy, 8);
      hound(m, pose, 0, -3);
      hound(m, pose === "stepA" ? "stepB" : pose === "stepB" ? "stepA" : pose, -1, 2);
      return m;
    }
    case "siege": {
      const m = new VoxelModel(MAN.sx, MAN.sy, MAN.sz + 4);
      // A trebuchet on a sledge: frame, axle, arm, counterweight.
      m.box(CX - 6, CY - 4, 0, CX + 5, CY - 4, 1, WOOD_DARK).box(CX - 6, CY + 4, 0, CX + 5, CY + 4, 1, WOOD_DARK);
      m.box(CX - 6, CY - 4, 1, CX - 6, CY + 4, 1, WOOD_DARK).box(CX + 5, CY - 4, 1, CX + 5, CY + 4, 1, WOOD_DARK);
      m.line(CX - 3, CY - 4, 1, CX, CY - 4, 9, WOOD).line(CX + 3, CY - 4, 1, CX, CY - 4, 9, WOOD);
      m.line(CX - 3, CY + 4, 1, CX, CY + 4, 9, WOOD).line(CX + 3, CY + 4, 1, CX, CY + 4, 9, WOOD);
      m.box(CX, CY - 4, 9, CX, CY + 4, 9, STEEL_DARK);
      if (strike) {
        m.line(CX, CY, 9, CX + 4, CY, 18, WOOD).dot(CX + 5, CY, 19, "#888");
        m.box(CX - 3, CY - 1, 5, CX - 1, CY + 1, 7, STEEL_DARK);
      } else {
        m.line(CX + 3, CY, 11, CX - 8, CY, 4, WOOD).box(CX + 2, CY - 1, 11, CX + 4, CY + 1, 13, STEEL_DARK);
        m.box(CX - 8, CY - 1, 3, CX - 7, CY + 1, 4, ROPE);
      }
      m.box(CX - 5, CY - 3, 2, CX + 4, CY + 3, 2, TEAM); // a painted deck
      return m;
    }
    case "wagon": {
      const m = new VoxelModel(MAN.sx, MAN.sy, MAN.sz);
      const roll = pose === "stepA" ? 1 : 0;
      // Wheels.
      for (const [wx, wy] of [[CX - 4, CY - 4], [CX + 3, CY - 4], [CX - 4, CY + 4], [CX + 3, CY + 4]] as const) {
        m.box(wx - 1, wy, 1, wx + 1, wy, 1, WOOD_DARK).box(wx, wy, 0, wx, wy, 2, WOOD_DARK).dot(wx + (roll ? 1 : -1), wy, roll ? 2 : 0, STEEL_DARK);
      }
      m.box(CX - 6, CY - 3, 2, CX + 5, CY + 3, 3, WOOD);
      m.box(CX - 6, CY - 3, 4, CX + 5, CY - 3, 6, TEAM).box(CX - 6, CY + 3, 4, CX + 5, CY + 3, 6, TEAM);
      m.box(CX - 6, CY - 3, 4, CX - 6, CY + 3, 6, TEAM_DARK).box(CX + 5, CY - 3, 4, CX + 5, CY + 3, 6, TEAM_DARK);
      // Gun ports and a handgunner's barrel.
      m.dot(CX - 2, CY - 3, 5, "#222").dot(CX + 2, CY - 3, 5, "#222").dot(CX - 2, CY + 3, 5, "#222").dot(CX + 2, CY + 3, 5, "#222");
      m.box(CX + 6, CY - 1, 2, CX + 8, CY - 1, 2, WOOD_DARK).box(CX + 6, CY + 1, 2, CX + 8, CY + 1, 2, WOOD_DARK); // shafts
      m.line(CX + 3, CY, 7, CX + (strike ? 8 : 6), CY, 7, STEEL_DARK);
      return m;
    }
  }
}

const cache = new Map<string, VoxelModel>();

/** The model for a unit type in a pose. Built once, then shared. */
export function unitModel(id: UnitTypeId, pose: Pose = "idle"): VoxelModel {
  const key = id + "|" + pose;
  let m = cache.get(key);
  if (!m) {
    m = build(id, pose);
    cache.set(key, m);
  }
  return m;
}

/** Body centre of every unit model, in cells: the point that stands on the soldier's (x, y). */
export const UNIT_ANCHOR = { x: CX + 0.5, y: CY + 0.5 } as const;
