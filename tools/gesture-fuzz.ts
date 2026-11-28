/**
 * Hand-drawn gesture fuzz: how often does the recogniser understand a SHAKY hand?
 *
 * The confusion matrix (test-gestures.ts) feeds it neat strokes with a little
 * jitter and must stay diagonal. That cannot tell you a gesture is hard to
 * draw: a zigzag of seven perfect vertices passes while a real zigzag, drawn
 * in a hurry with rounded corners, is read as a move. This file draws the
 * three gestures players report as hard -- AMBUSH (a zigzag), ROWS AND COLUMNS
 * (two parallel lines) and PATROL (a big ring) -- the way a hand does them, at
 * four levels of sloppiness, and counts what each stroke is taken for.
 *
 * What a "hand" adds to a clean polyline:
 *   - corner rounding  (a moving average: nobody draws a sharp turn)
 *   - slow wander      (low-frequency drift: lines are not straight)
 *   - vertex error     (the corners are not where you meant)
 *   - jitter           (mouse noise)
 *   - uneven speed     (points are not evenly spaced)
 *
 * Negatives are drawn through the same hand and must NOT become the gestures:
 * a heart must stay recover (and a lumpy ring must never become one: recover
 * is 30 seconds helpless), a dog-leg and a swept arc must stay moves, a small
 * loop must stay hold, and a single line must stay a split/move.
 *
 * Deterministic: every stroke comes from a seeded stream.
 */

import { recognize, type GestureContext, type Point, type SquadView, type Recognized } from "../src/input/gestures.ts";
import { formationSlots, formationRadius } from "../src/sim/formations.ts";
import { UNIT_TYPES } from "../src/content/unit-types.ts";

// -- the hand ----------------------------------------------------------------------

export type Tier = "neat" | "normal" | "sloppy" | "awful";
export const TIERS: readonly Tier[] = ["neat", "normal", "sloppy", "awful"];

type Hand = {
  /** Mouse noise, world units. */
  readonly jitter: number;
  /** Slow wander amplitude, world units. */
  readonly wander: number;
  /** Corner positions are off by up to this much, world units. */
  readonly vertexErr: number;
  /** Corner rounding: moving-average window, in samples. */
  readonly round: number;
};

const HANDS: Record<Tier, Hand> = {
  neat: { jitter: 2, wander: 0, vertexErr: 0, round: 0 },
  normal: { jitter: 4, wander: 8, vertexErr: 12, round: 2 },
  sloppy: { jitter: 6, wander: 18, vertexErr: 28, round: 4 },
  awful: { jitter: 9, wander: 30, vertexErr: 45, round: 6 },
};

function makeRng(seed: number): () => number {
  let a = seed | 0;
  return () => {
    a = (a + 0x9e3779b9) | 0;
    let t = a ^ (a >>> 16);
    t = Math.imul(t, 0x21f0aaad);
    t = t ^ (t >>> 15);
    t = Math.imul(t, 0x735a2d97);
    return (((t ^ (t >>> 15)) >>> 0) / 4294967296) * 2 - 1;
  };
}

/** A uniform number in [lo, hi). */
function between(rnd: () => number, lo: number, hi: number): number {
  return lo + ((rnd() + 1) / 2) * (hi - lo);
}

/** Draw a polyline the way a hand does. */
function draw(verts: readonly Point[], hand: Hand, rnd: () => number): Point[] {
  const bent = verts.map((v) => ({ x: v.x + rnd() * hand.vertexErr, y: v.y + rnd() * hand.vertexErr }));
  // Resample at a wandering pace: 8 to 18 world units per sample.
  const lens: number[] = [0];
  for (let i = 1; i < bent.length; i++) lens.push(lens[i - 1] + Math.hypot(bent[i].x - bent[i - 1].x, bent[i].y - bent[i - 1].y));
  const total = lens[lens.length - 1];
  const pts: Point[] = [];
  const f1 = between(rnd, 0.004, 0.009);
  const f2 = between(rnd, 0.011, 0.02);
  const p1 = between(rnd, 0, 6.28);
  const p2 = between(rnd, 0, 6.28);
  let d = 0;
  let seg = 1;
  while (d <= total) {
    while (seg < lens.length - 1 && lens[seg] < d) seg++;
    const t = lens[seg] === lens[seg - 1] ? 0 : (d - lens[seg - 1]) / (lens[seg] - lens[seg - 1]);
    const wx = hand.wander * (Math.sin(d * f1 + p1) + 0.5 * Math.sin(d * f2 + p2));
    const wy = hand.wander * (Math.cos(d * f1 + p2) + 0.5 * Math.cos(d * f2 + p1));
    pts.push({
      x: bent[seg - 1].x + (bent[seg].x - bent[seg - 1].x) * t + wx * 0.6 + rnd() * hand.jitter,
      y: bent[seg - 1].y + (bent[seg].y - bent[seg - 1].y) * t + wy * 0.6 + rnd() * hand.jitter,
    });
    d += between(rnd, 8, 18);
  }
  pts.push({ x: bent[bent.length - 1].x + rnd() * hand.jitter, y: bent[bent.length - 1].y + rnd() * hand.jitter });
  if (hand.round === 0) return pts;
  // Corner rounding: a centred moving average that leaves the two ends alone.
  const out: Point[] = [pts[0]];
  for (let i = 1; i < pts.length - 1; i++) {
    const w = Math.min(hand.round, i, pts.length - 1 - i);
    let sx = 0;
    let sy = 0;
    for (let k = -w; k <= w; k++) {
      sx += pts[i + k].x;
      sy += pts[i + k].y;
    }
    out.push({ x: sx / (2 * w + 1), y: sy / (2 * w + 1) });
  }
  out.push(pts[pts.length - 1]);
  return out;
}

// -- the scene ---------------------------------------------------------------------

const FRIEND_X = 1000;
const FRIEND_Y = 1000;
const ENEMY_X = 2300;
const ENEMY_Y = 1000;

function lineRadius(): number {
  const spec = UNIT_TYPES.line;
  const slots = new Float64Array(spec.soldiers * 2);
  formationSlots(spec.defaultShape, spec.soldiers, slots);
  return formationRadius(slots, spec.soldiers);
}
const R = lineRadius();

/** One squad selected, one enemy, both competing vocabularies live. */
function single(pending: { a: Point; b: Point } | null = null): GestureContext {
  const squads: SquadView[] = [
    { id: 1, player: 0, x: FRIEND_X, y: FRIEND_Y, radius: R, size: 20, facing: 0, visible: true },
    { id: 2, player: 1, x: ENEMY_X, y: ENEMY_Y, radius: R, size: 20, facing: Math.PI, visible: true },
  ];
  return { player: 0, squads, selected: [1], homeX: 0, pendingLine: pending };
}

/** Four squads selected, in a block: the group verbs are live. */
function group(pending: { a: Point; b: Point } | null = null): GestureContext {
  const squads: SquadView[] = [
    { id: 1, player: 0, x: FRIEND_X - 150, y: FRIEND_Y - 150, radius: R, size: 20, facing: 0, visible: true },
    { id: 2, player: 0, x: FRIEND_X + 150, y: FRIEND_Y - 150, radius: R, size: 20, facing: 0, visible: true },
    { id: 3, player: 0, x: FRIEND_X - 150, y: FRIEND_Y + 150, radius: R, size: 20, facing: 0, visible: true },
    { id: 4, player: 0, x: FRIEND_X + 150, y: FRIEND_Y + 150, radius: R, size: 20, facing: 0, visible: true },
    { id: 9, player: 1, x: ENEMY_X, y: ENEMY_Y, radius: R, size: 20, facing: Math.PI, visible: true },
  ];
  return { player: 0, squads, selected: [1, 2, 3, 4], homeX: 0, pendingLine: pending };
}

// -- the gestures, drawn by a hand --------------------------------------------------

type Sample = { readonly points: Point[]; readonly ctx: GestureContext; readonly note: string };

/** AMBUSH: a zigzag of 4 to 6 legs, drawn from a squad or from open ground. */
function zigzag(tier: Tier, rnd: () => number): Sample {
  const hand = HANDS[tier];
  const legs = Math.round(between(rnd, 3.5, 6.5));
  // Teeth a human would call a zigzag: amplitude always clear of the step, so
  // the shallowest turn is 2*atan(120/140) ~= 81 degrees, well above the
  // recogniser's 0.9 rad sharpness bar, and the smallest amplitude (120)
  // survives the span-scaled RDP tolerance (at most 0.09 * 6 * 140 = 76).
  // The old ranges (amp down to 80, step up to 170) generated shallow wobbles
  // turning under 50 degrees -- strokes nobody would call a zigzag, erased by
  // the simplifier at every tier including neat.
  const amp = between(rnd, 120, 280);
  const step = between(rnd, 70, 140);
  const fromSquad = rnd() > 0;
  const x0 = fromSquad ? FRIEND_X - 40 : FRIEND_X - 300;
  const y0 = fromSquad ? FRIEND_Y : FRIEND_Y + 520;
  const verts: Point[] = [];
  for (let k = 0; k <= legs; k++) {
    verts.push({ x: x0 + step * k, y: y0 + (k % 2 === 0 ? -amp / 2 : amp / 2) });
  }
  return { points: draw(verts, hand, rnd), ctx: rnd() > 0 ? single() : group(), note: legs + "-leg zigzag amp " + Math.round(amp) + (fromSquad ? " from squad" : " in open") };
}

/** ROWS AND COLUMNS: a held rail and a second, roughly parallel one. */
function twoRails(tier: Tier, rnd: () => number): Sample {
  const hand = HANDS[tier];
  const heading = between(rnd, -1.5, 1.5);
  const len = between(rnd, 380, 760);
  const gapAcross = between(rnd, 160, 360);
  // Rails are drawn where the ranks should END UP -- open ground a few hundred
  // units off the group -- not through your own men. Centring the pair on the
  // group put rail starts on squads ~10% of the time, and the anchor rule then
  // correctly read those as that squad's own move: the fuzz was grading the
  // subject rule, not parallelism. The enemy stays live in principle, though
  // an eastward pair at full length still ends short of it; headings still
  // cover every angle, so all orientations are exercised.
  const groupPosts = [
    { x: FRIEND_X - 150, y: FRIEND_Y - 150 },
    { x: FRIEND_X + 150, y: FRIEND_Y - 150 },
    { x: FRIEND_X - 150, y: FRIEND_Y + 150 },
    { x: FRIEND_X + 150, y: FRIEND_Y + 150 },
  ];
  // The fuzz is grading parallelism, not the subject rule: a second rail that
  // starts on a squad is correctly that squad's own move, so resample the
  // offset (same stream, still deterministic) until the second rail begins in
  // genuinely open ground. Clearance matches the recogniser's anchor radius
  // plus this tier's worst hand drift, so the DRAWN start stays clear too.
  const clear = R + 26 + HANDS[tier].vertexErr + HANDS[tier].wander;
  const dir = { x: Math.cos(heading), y: Math.sin(heading) };
  const nrm = { x: -dir.y, y: dir.x };
  // The second rail is not parallel by construction: a hand turns it by up to
  // 9, 16, 22 degrees by tier, and draws it a different length.
  const skew = between(rnd, -1, 1) * { neat: 0.03, normal: 0.12, sloppy: 0.22, awful: 0.3 }[tier];
  const lenB = len * between(rnd, 0.7, 1.3);
  const h2 = heading + skew;
  const d2 = { x: Math.cos(h2), y: Math.sin(h2) };
  let cx = FRIEND_X;
  let cy = FRIEND_Y;
  for (let attempt = 0; attempt < 10; attempt++) {
    const offA = between(rnd, 0, Math.PI * 2);
    const offD = between(rnd, 350, 650);
    cx = FRIEND_X + Math.cos(offA) * offD;
    cy = FRIEND_Y + Math.sin(offA) * offD;
    // Either end can start the stroke (the hand reverses half the time), so
    // both ideal ends of the second rail must begin in open ground.
    const e0 = { x: cx - d2.x * lenB / 2 + nrm.x * gapAcross / 2, y: cy - d2.y * lenB / 2 + nrm.y * gapAcross / 2 };
    const e1 = { x: cx + d2.x * lenB / 2 + nrm.x * gapAcross / 2, y: cy + d2.y * lenB / 2 + nrm.y * gapAcross / 2 };
    if (groupPosts.every((q) => Math.hypot(q.x - e0.x, q.y - e0.y) > clear && Math.hypot(q.x - e1.x, q.y - e1.y) > clear)) break;
  }
  const railA: [Point, Point] = [
    { x: cx - dir.x * len / 2 - nrm.x * gapAcross / 2, y: cy - dir.y * len / 2 - nrm.y * gapAcross / 2 },
    { x: cx + dir.x * len / 2 - nrm.x * gapAcross / 2, y: cy + dir.y * len / 2 - nrm.y * gapAcross / 2 },
  ];
  const reversed = rnd() > 0.5;
  let railB: [Point, Point] = [
    { x: cx - d2.x * lenB / 2 + nrm.x * gapAcross / 2, y: cy - d2.y * lenB / 2 + nrm.y * gapAcross / 2 },
    { x: cx + d2.x * lenB / 2 + nrm.x * gapAcross / 2, y: cy + d2.y * lenB / 2 + nrm.y * gapAcross / 2 },
  ];
  if (reversed) railB = [railB[1], railB[0]];
  // The held rail was itself drawn by the same hand: what the recogniser kept
  // is its two ends, not the ideal ones.
  const heldPts = draw(railA, hand, rnd);
  const pending = { a: heldPts[0], b: heldPts[heldPts.length - 1] };
  return {
    points: draw(railB, hand, rnd),
    ctx: group(pending),
    note: "second rail skew " + Math.round((skew * 180) / Math.PI) + "deg, length x" + (lenB / len).toFixed(2),
  };
}

/** PATROL: a big ring, with a real hand's overshoot, gap, lumps and squareness. */
function ring(tier: Tier, rnd: () => number, forGroup: boolean): Sample {
  const hand = HANDS[tier];
  const r = between(rnd, 380, 800);
  const aspect = between(rnd, 0.6, 1);
  const lump = { neat: 0, normal: 0.05, sloppy: 0.1, awful: 0.15 }[tier];
  const squareness = between(rnd, 0, 1) > 0.6 ? between(rnd, 0.2, 0.7) : 0;
  const phase = between(rnd, 0, 6.28);
  const dirn = rnd() > 0 ? 1 : -1;
  // Overshoot (positive) or short of closing (negative), as a share of the turn.
  const closing = between(rnd, -0.16, 0.14);
  const turn = (1 + closing) * 2 * Math.PI;
  const verts: Point[] = [];
  const n = 48;
  const cx = FRIEND_X - 200;
  const cy = FRIEND_Y + 40;
  const lumpPhase = between(rnd, 0, 6.28);
  for (let k = 0; k <= n; k++) {
    const a = phase + dirn * (k / n) * turn;
    // A superellipse pulled toward a rounded square by `squareness`.
    const c = Math.cos(a);
    const s = Math.sin(a);
    const p = 2 + squareness * 4;
    const sc = 1 / Math.pow(Math.pow(Math.abs(c), p) + Math.pow(Math.abs(s), p), 1 / p);
    const rr = r * (1 + lump * Math.sin(a * 3 + lumpPhase) + lump * 0.5 * Math.sin(a * 5 + phase));
    verts.push({ x: cx + c * sc * rr, y: cy + s * sc * rr * aspect });
  }
  return {
    points: draw(verts, hand, rnd),
    ctx: forGroup ? group() : single(),
    note: "ring r" + Math.round(r) + " aspect " + aspect.toFixed(2) + " closing " + closing.toFixed(2) + " square " + squareness.toFixed(2),
  };
}

// -- negatives ---------------------------------------------------------------------

function heartStroke(tier: Tier, rnd: () => number): Sample {
  const hand = HANDS[tier];
  const size = between(rnd, 240, 520);
  const rot = between(rnd, -0.5, 0.5);
  const verts: Point[] = [];
  for (let i = 0; i <= 44; i++) {
    const t = (i / 44) * Math.PI * 2;
    const hx = 16 * Math.sin(t) ** 3;
    const hy = -(13 * Math.cos(t) - 5 * Math.cos(2 * t) - 2 * Math.cos(3 * t) - Math.cos(4 * t));
    const sx = (hx / 16) * size;
    const sy = (hy / 16) * size;
    verts.push({ x: FRIEND_X - 100 + sx * Math.cos(rot) - sy * Math.sin(rot), y: FRIEND_Y + 60 + sx * Math.sin(rot) + sy * Math.cos(rot) });
  }
  return { points: draw(verts, hand, rnd), ctx: rnd() > 0 ? single() : group(), note: "heart size " + Math.round(size) };
}

function dogLeg(tier: Tier, rnd: () => number): Sample {
  const hand = HANDS[tier];
  const bend = between(rnd, 0.35, 1.1);
  const a = between(rnd, -0.5, 0.5);
  const l1 = between(rnd, 300, 520);
  const l2 = between(rnd, 300, 520);
  const x0 = FRIEND_X - 60;
  const y0 = FRIEND_Y + 400;
  const p1 = { x: x0 + Math.cos(a) * l1, y: y0 + Math.sin(a) * l1 };
  const p2 = { x: p1.x + Math.cos(a + bend) * l2, y: p1.y + Math.sin(a + bend) * l2 };
  return { points: draw([{ x: x0, y: y0 }, p1, p2], hand, rnd), ctx: rnd() > 0 ? single() : group(), note: "dog-leg bend " + bend.toFixed(2) };
}

function arc(tier: Tier, rnd: () => number): Sample {
  const hand = HANDS[tier];
  const bow = between(rnd, 0.05, 0.28);
  const len = between(rnd, 400, 900);
  const verts: Point[] = [];
  for (let i = 0; i <= 12; i++) {
    const t = i / 12;
    verts.push({ x: FRIEND_X - 60 + t * len, y: FRIEND_Y + 400 + Math.sin(t * Math.PI) * len * bow });
  }
  return { points: draw(verts, hand, rnd), ctx: single(), note: "swept arc bow " + bow.toFixed(2) };
}
 function smallLoop(tier: Tier, rnd: () => number): Sample {
   const hand = HANDS[tier];
   const r = between(rnd, 80, 140);
   const verts: Point[] = [];
   for (let k = 0; k <= 24; k++) {
     const a = (k / 24) * Math.PI * 2;
     verts.push({ x: FRIEND_X + 500 + Math.cos(a) * r, y: FRIEND_Y + 400 + Math.sin(a) * r });
   }
   return { points: draw(verts, hand, rnd), ctx: single(), note: "small loop r" + Math.round(r) };
 }

 /**
 * WEAVE: a march bending round obstacles -- three or four alternating turns of
 * 55-90 degrees with LONG legs, through open ground. This is the shape the
 * open-stroke ambush gate must not claim: it reverses twice like a four-leg
 * zigzag, but its bends are detour bends (gentle) on route legs (long), not
 * teeth (sharp and short). Headed east-of-south: away from home in the west,
 * so retreat cannot claim it, and far south of the enemy by the end, so
 * attack cannot either -- nothing but the ambush gate can steal it.
 */
 function weave(tier: Tier, rnd: () => number): Sample {
   const hand = HANDS[tier];
   const n = 3 + Math.floor(between(rnd, 0, 1.999));
   const base = 0.64 + between(rnd, -0.2, 0.2);
   const legs: number[] = [];
   for (let i = 0; i <= n; i++) legs.push(between(rnd, 350, 600));
   const first = rnd() > 0.5 ? 1 : -1;
   let x = FRIEND_X - 60;
   let y = FRIEND_Y + 400;
   let h = base;
   const verts: Point[] = [{ x, y }];
   for (let i = 0; i <= n; i++) {
     x += Math.cos(h) * legs[i];
     y += Math.sin(h) * legs[i];
     verts.push({ x, y });
     if (i < n) h += first * (i % 2 === 0 ? 1 : -1) * between(rnd, 55, 90) * (Math.PI / 180);
   }
   return { points: draw(verts, hand, rnd), ctx: single(), note: "weave " + n + " turns" };
 }

// -- the verdict -------------------------------------------------------------------

function label(r: Recognized | null): string {
  if (!r) return "none";
  return r.kind;
}

export type FuzzRow = {
  readonly gesture: string;
  readonly tier: Tier;
  readonly total: number;
  readonly hits: number;
  /** What the misses were taken for. */
  readonly misses: ReadonlyMap<string, number>;
};

const SAMPLES = 300;

type Spec = { readonly gesture: string; readonly want: string; readonly make: (t: Tier, r: () => number) => Sample };

const POSITIVE: readonly Spec[] = [
  { gesture: "ambush", want: "ambush", make: zigzag },
  { gesture: "rows and columns", want: "grid", make: twoRails },
  { gesture: "patrol (one squad)", want: "patrol", make: (t, r) => ring(t, r, false) },
  { gesture: "patrol area (group)", want: "patrolArea", make: (t, r) => ring(t, r, true) },
];

 const NEGATIVE: readonly Spec[] = [
   { gesture: "heart", want: "recover", make: heartStroke },
   { gesture: "dog-leg", want: "move", make: dogLeg },
   { gesture: "swept arc", want: "move", make: arc },
   { gesture: "weaving march", want: "move", make: weave },
   { gesture: "small loop", want: "hold", make: smallLoop },
 ];

export function runFuzz(): { positives: FuzzRow[]; negatives: FuzzRow[] } {
  const run = (specs: readonly Spec[]): FuzzRow[] => {
    const rows: FuzzRow[] = [];
    specs.forEach((spec, si) => {
      TIERS.forEach((tier, ti) => {
        const rnd = makeRng(1000 + si * 97 + ti * 13);
        let hits = 0;
        const misses = new Map<string, number>();
        for (let i = 0; i < SAMPLES; i++) {
          const s = spec.make(tier, rnd);
          const got = label(recognize(s.points, s.ctx));
          if (got === spec.want) hits++;
          else misses.set(got, (misses.get(got) ?? 0) + 1);
        }
        rows.push({ gesture: spec.gesture, tier, total: SAMPLES, hits, misses });
      });
    });
    return rows;
  };
  return { positives: run(POSITIVE), negatives: run(NEGATIVE) };
}

/** Minimum share of strokes read right, per tier. The same bars apply to every gesture. */
export const POSITIVE_BAR: Record<Tier, number> = { neat: 0.97, normal: 0.93, sloppy: 0.85, awful: 0.7 };
/** Negatives (the competing vocabulary) must hold at least this much at every tier but awful. */
export const NEGATIVE_BAR: Record<Tier, number> = { neat: 0.97, normal: 0.95, sloppy: 0.9, awful: 0.8 };

export function printFuzz(rep: { positives: FuzzRow[]; negatives: FuzzRow[] }): void {
  const show = (title: string, rows: FuzzRow[], bar: Record<Tier, number>): void => {
    console.log("");
    console.log("  " + title.padEnd(24) + TIERS.map((t) => t.padStart(9)).join(""));
    const names = [...new Set(rows.map((r) => r.gesture))];
    for (const name of names) {
      const mine = rows.filter((r) => r.gesture === name);
      console.log(
        "  " + name.padEnd(24) +
          mine.map((r) => (((r.hits / r.total) * 100).toFixed(0) + "%" + (r.hits / r.total < bar[r.tier] ? "!" : " ")).padStart(9)).join(""),
      );
      for (const r of mine) {
        if (r.hits / r.total >= bar[r.tier] || r.misses.size === 0) continue;
        const why = [...r.misses].sort((a, b) => b[1] - a[1]).map(([k, n]) => k + " " + n).join(", ");
        console.log("      " + r.tier + " misses -> " + why);
      }
    }
  };
  show("must be understood", rep.positives, POSITIVE_BAR);
  show("must NOT be stolen", rep.negatives, NEGATIVE_BAR);
}

export function failures(rep: { positives: FuzzRow[]; negatives: FuzzRow[] }): string[] {
  const out: string[] = [];
  for (const r of rep.positives) if (r.hits / r.total < POSITIVE_BAR[r.tier]) out.push(r.gesture + "/" + r.tier + " " + r.hits + "/" + r.total);
  for (const r of rep.negatives) if (r.hits / r.total < NEGATIVE_BAR[r.tier]) out.push("NOT " + r.gesture + "/" + r.tier + " " + r.hits + "/" + r.total);
  return out;
}

// Run directly: print the table, exit 1 on any miss.
if (process.argv[1] !== undefined && process.argv[1].replace(/\\/g, "/").endsWith("tools/gesture-fuzz.ts")) {
  const rep = runFuzz();
  printFuzz(rep);
  const bad = failures(rep);
  console.log("");
  console.log(bad.length === 0 ? "  gesture fuzz: PASS" : "  gesture fuzz: FAIL (" + bad.length + ")");
  process.exit(bad.length === 0 ? 0 : 1);
}
