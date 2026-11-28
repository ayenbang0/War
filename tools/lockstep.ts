/**
 * Lockstep verification.
 *
 * This is the claim the project has been paying for since Phase 0: that two
 * machines fed an identical order stream compute an identical battle, tick for
 * tick, forever. Every determinism rule in CLAUDE.md -- the banned
 * transcendentals, the seeded per-subsystem streams, the fixed tick, the sorted
 * order queue, the tie-breaks on entity id -- exists to make this true.
 *
 * No network here on purpose. A relay and a matchmaker are infrastructure; what
 * needs proving first is that the SIMULATION is deterministic enough for them
 * to be worth building. Two World instances in one process, fed one order
 * stream and hash-compared, prove exactly that -- and if this ever fails, no
 * amount of netcode would have saved it.
 */

import { World, TICK_RATE } from "../src/sim/world.ts";
import { hashWorld } from "../src/sim/hash.ts";
import { provingGround } from "../src/content/levels/proving-ground.ts";
import { UNIT_TYPES, type UnitTypeId } from "../src/content/unit-types.ts";
import { TILE_SIZE } from "../src/sim/terrain.ts";
import type { Order } from "../src/sim/orders.ts";
import { GROUP_TOKEN_BASE } from "../src/sim/orders.ts";
import { Commander } from "../src/input/commander.ts";
import * as M from "../src/sim/math.ts";
import { LEVELS } from "../src/content/levels/index.ts";
import { defaultArmy } from "../src/content/army.ts";
import { enemyArmy } from "../src/app/battle-config.ts";

export type Check = { name: string; ok: boolean; detail: string };

const ARMY: readonly UnitTypeId[] = [
  "line", "line", "line", "archer", "archer",
  "skirmisher", "skirmisher", "horse", "guard", "scout",
];

/** Build one peer. Identical inputs must produce an identical world. */
function peer(ai: boolean): World {
  const w = new World({
    seed: provingGround.seed,
    tilesWide: provingGround.tilesWide,
    tilesHigh: provingGround.tilesHigh,
    duration: 15 * 60,
    soldierCapacity: 2048,
    aiPlayers: ai ? [0, 1] : [],
  });
  for (const zone of provingGround.deployment) {
    for (let i = 0; i < ARMY.length; i++) {
      const type = ARMY[i];
      const bx = (zone.x + 3 + (i % 4) * 5) * TILE_SIZE;
      const by = (zone.y + 5 + ((i / 4) | 0) * 9) * TILE_SIZE;
      for (let k = 0; k < UNIT_TYPES[type].soldiers; k++) {
        w.spawnSoldier(
          zone.player, type,
          bx + (k % 5) * 14, by + ((k / 5) | 0) * 14,
          zone.player === 0 ? 0 : M.PI,
        );
      }
    }
  }
  return w;
}

/**
 * Group every army and send both sides at each other, recording the orders.
 *
 * The recorded stream is what a peer would receive over the wire, so it is
 * built once and applied to both worlds rather than generated twice -- two
 * peers must never independently decide what the orders were.
 */
function openingOrders(w: World): Order[] {
  const log: Order[] = [];
  for (const player of [0, 1]) {
    const men = w.soldiersOf(player);
    // Four groups a side, carved from the deployment in a fixed order.
    const per = Math.ceil(men.length / 4);
    for (let g = 0; g < 4; g++) {
      const slice = men.slice(g * per, (g + 1) * per);
      if (slice.length === 0) continue;
      const group = w.createGroup(player, slice);
      if (!group) continue;
      const toward = player === 0 ? 1 : -1;
      log.push(
        w.orders.issue(
          {
            kind: "move",
            squad: group.id,
            path: [group.anchorX + toward * 1500, group.anchorY + (g - 1.5) * 220],
          },
          player,
          6 + g * 5,
        ),
      );
    }
  }
  return log;
}

/**
 * Rebuild the same groups on the other peer, WITHOUT re-deciding anything.
 *
 * Group membership is state, and a peer that formed its groups independently
 * could disagree about who is in which -- so the second world is given exactly
 * the same soldier ids in exactly the same order. In a real session this is
 * what the "form group" command would carry.
 */
function replayGroups(w: World): void {
  for (const player of [0, 1]) {
    const men = w.soldiersOf(player);
    const per = Math.ceil(men.length / 4);
    for (let g = 0; g < 4; g++) {
      const slice = men.slice(g * per, (g + 1) * per);
      if (slice.length > 0) w.createGroup(player, slice);
    }
  }
}

export function runLockstep(): { ok: boolean; checks: Check[] } {
  const checks: Check[] = [];
  const add = (name: string, ok: boolean, detail = ""): void => {
    checks.push({ name, ok, detail });
  };

  // -- 1. two peers, one order stream ----------------------------------------
  {
    const TICKS = TICK_RATE * 150;
    const a = peer(false);
    const b = peer(false);
    const log = openingOrders(a);
    replayGroups(b);
    for (const o of log) b.orders.push(o);

    let diverged = -1;
    let compared = 0;
    for (let t = 0; t < TICKS; t++) {
      a.step();
      b.step();
      if (t % 10 !== 0) continue;
      compared++;
      if (hashWorld(a) !== hashWorld(b)) {
        diverged = t;
        break;
      }
    }
    add(
      "two peers on one order stream never diverge",
      diverged < 0,
      diverged >= 0 ? "diverged at tick " + diverged : compared + " comparisons over " + TICKS + " ticks",
    );
    add("the battle actually happened", a.soldiers.count > 0 && a.tick === TICKS,
      a.tick + " ticks, " + (a.soldiersOf(0).length + a.soldiersOf(1).length) + " alive");
  }

  // -- 2. the strongest form: no orders at all, both sides machine-run --------
  {
    const TICKS = TICK_RATE * 240;
    const a = peer(true);
    const b = peer(true);
    let diverged = -1;
    for (let t = 0; t < TICKS; t++) {
      a.step();
      b.step();
      if (t % 20 === 0 && hashWorld(a) !== hashWorld(b)) {
        diverged = t;
        break;
      }
    }
    add(
      "two AI-run matches from one seed stay identical",
      diverged < 0,
      diverged >= 0 ? "diverged at tick " + diverged : TICKS + " ticks with no orders supplied",
    );
  }

  // -- 3. the detector must detect ------------------------------------------
  //
  // A desync check that cannot see a desync is worse than none: it would report
  // green forever while two peers drifted apart. Nudge one world by a ten
  // thousandth of a world unit and insist the comparison catches it.
  {
    const a = peer(false);
    const b = peer(false);
    const log = openingOrders(a);
    replayGroups(b);
    for (const o of log) b.orders.push(o);
    for (let t = 0; t < 60; t++) {
      a.step();
      b.step();
    }
    const clean = hashWorld(a) === hashWorld(b);
    b.soldiers.x[0] += 0.0001;

    let caught = -1;
    for (let t = 0; t < 200 && caught < 0; t++) {
      a.step();
      b.step();
      if (hashWorld(a) !== hashWorld(b)) caught = t;
    }
    add("identical before the nudge", clean);
    add(
      "a one-ten-thousandth nudge is caught",
      caught >= 0,
      caught >= 0 ? "caught after " + caught + " ticks" : "NEVER CAUGHT",
    );
  }

  // -- 4. replay from a recorded log ----------------------------------------
  //
  // The same property a spectator or a saved replay depends on: the log alone,
  // with no live state, must reproduce the match exactly.
  {
    const TICKS = TICK_RATE * 120;
    const live = peer(false);
    const log = openingOrders(live);
    for (let t = 0; t < TICKS; t++) live.step();
    const liveHash = hashWorld(live);

    const replayed = peer(false);
    replayGroups(replayed);
    for (const o of log) replayed.orders.push(o);
    for (let t = 0; t < TICKS; t++) replayed.step();

    add("a recorded log reproduces the match", hashWorld(replayed) === liveHash,
      liveHash + " vs " + hashWorld(replayed));
  }

  // -- 5. order arrival order must not matter --------------------------------
  //
  // Peers receive orders in whatever sequence the network delivers them. The
  // queue sorts by (tick, player, seq), so a shuffled arrival must still
  // produce the same battle -- otherwise latency alone would desync a match.
  {
    const TICKS = TICK_RATE * 90;
    const a = peer(false);
    const log = openingOrders(a);
    for (let t = 0; t < TICKS; t++) a.step();

    const b = peer(false);
    replayGroups(b);
    for (const o of [...log].reverse()) b.orders.push(o);
    for (let t = 0; t < TICKS; t++) b.step();

    add("orders arriving out of sequence change nothing", hashWorld(a) === hashWorld(b),
      hashWorld(a) + " vs " + hashWorld(b));
  }

  // -- 6. destruction: the ground itself changing under both peers ----------
  //
  // Phase 8 made the terrain part of the state that can diverge: walls wear
  // and fall, woods burn and spread, routes are re-planned round breaches and
  // men are put ashore when a span goes. Two peers on the siege battlefield,
  // both armies machine-run, with firepots thrown into a wood and a barrage on
  // the gate in the shared log -- and then the same match replayed from that
  // log alone.
  {
    const level = LEVELS.find((l) => l.siege !== undefined);
    if (!level) {
      add("a siege battlefield exists to test destruction on", false);
    } else {
      const TICKS = TICK_RATE * 300;
      const log: Order[] = [];
      const siegePeer = (): World => {
        const w = new World({
          seed: level.seed, tilesWide: level.tilesWide, tilesHigh: level.tilesHigh,
          duration: level.duration, soldierCapacity: 4096, aiPlayers: [0, 1],
          victory: level.victory, controlPoints: level.controlPoints,
          reinforcements: level.reinforcements, siege: level.siege,
        });
        const armies = [defaultArmy("defensive", level.budget), enemyArmy(level, level.budget)];
        for (const zone of level.deployment) {
          let n = 0;
          for (const type of armies[zone.player].squads) {
            const bx = (zone.x + 3 + (n % 4) * 5) * TILE_SIZE;
            const by = (zone.y + 4 + ((n / 4) | 0) * 9) * TILE_SIZE;
            for (let i = 0; i < UNIT_TYPES[type].soldiers; i++) {
              w.spawnSoldier(zone.player, type, bx + (i % 5) * 14, by + ((i / 5) | 0) * 14,
                zone.player === 0 ? 0 : M.PI);
            }
            n++;
          }
        }
        w.armAbilities(1, ["firepots", "barrage"]);
        return w;
      };
      const a = siegePeer();
      const b = siegePeer();
      // A wood east of the walls, and the east gate. Orders without a company
      // are spent all the same: an ability is the commander's, not a squad's.
      log.push(a.orders.issue({ kind: "ability", squad: -1, ability: "firepots", x: 66.5 * TILE_SIZE, y: 40.5 * TILE_SIZE }, 1, 40));
      log.push(a.orders.issue({ kind: "ability", squad: -1, ability: "barrage", x: 52.5 * TILE_SIZE, y: 62.5 * TILE_SIZE }, 1, 400));
      for (const o of log) b.orders.push(o);
      const rev0 = a.terrain.revision;
      let diverged = -1;
      let burnt = 0;
      for (let t = 0; t < TICKS; t++) {
        a.step();
        b.step();
        burnt = M.max(burnt, a.terrain.burning.length);
        if (t % 20 === 0 && hashWorld(a) !== hashWorld(b)) {
          diverged = t;
          break;
        }
      }
      const fallen = a.terrain.revision - rev0;
      add("two peers stay identical while the ground burns and falls", diverged < 0,
        diverged >= 0 ? "diverged at tick " + diverged : TICKS + " ticks, " + fallen + " tiles changed, up to " + burnt + " alight");
      add("the destruction actually happened", fallen >= 10 && burnt > 0,
        fallen + " tile changes, up to " + burnt + " alight");

      const replayed = siegePeer();
      for (const o of log) replayed.orders.push(o);
      for (let t = 0; t < TICKS; t++) replayed.step();
      add("a recorded log reproduces a siege", hashWorld(replayed) === hashWorld(a),
        hashWorld(a) + " vs " + hashWorld(replayed));
    }
  }

  // -- 7. group formation travels as orders ---------------------------------
  //
  // The pen used to form companies by writing straight into the world, handing
  // out group ids on the spot. Two peers issuing different local groups would
  // hand the same ids to different men and diverge. Now a lasso is a "group"
  // order like any other: one peer drives a lasso-then-march through its
  // commander, EVERYTHING crosses as orders, and a token that names nothing
  // is ignored the same way everywhere.
  {
    const a = peer(false);
    const b = peer(false);
    const log: Order[] = [];
    const send = a.orders.issue.bind(a.orders);
    a.orders.issue = ((body: Parameters<typeof send>[0], player: number, tick: number) => {
      const o = send(body, player, tick);
      log.push(o);
      return o;
    }) as typeof a.orders.issue;

    const cmd = new Commander(a, 0);
    const dozen = a.soldiersOf(0).slice(0, 12);
    let cx = 0;
    let cy = 0;
    for (const m of dozen) { cx += a.soldiers.x[m]; cy += a.soldiers.y[m]; }
    cx /= dozen.length;
    cy /= dozen.length;
    let spread = 0;
    for (const m of dozen) {
      spread = M.max(spread, M.hypot(a.soldiers.x[m] - cx, a.soldiers.y[m] - cy));
    }
    const loop: { x: number; y: number }[] = [];
    for (let i = 0; i <= 40; i++) {
      const t = (i / 40) * M.PI * 2;
      loop.push({ x: cx + M.cos(t) * (spread + 60), y: cy + M.sin(t) * (spread + 60) });
    }
    const lassoSaid = cmd.commit(loop);
    // Start the march clear of every living thing, so the stroke can only be
    // read as acting on what is already held: the pending company. The far end
    // stays clear of the enemy, so it stays a march and not a charge.
    const W = a.terrain.worldWidth;
    const H = a.terrain.worldHeight;
    let start: { x: number; y: number } | null = null;
    for (let gy = 200; gy < H - 700 && start === null; gy += 100) {
      for (let gx = 200; gx < W - 200 && start === null; gx += 100) {
        let dAll = Infinity;
        let dFoe = Infinity;
        let dFoeEnd = Infinity;
        for (let i = 0; i < a.soldiers.count; i++) {
          if (a.soldiers.alive[i] !== 1) continue;
          const d = M.hypot(a.soldiers.x[i] - gx, a.soldiers.y[i] - gy);
          if (d < dAll) dAll = d;
          if (a.soldiers.player[i] === 1) {
            if (d < dFoe) dFoe = d;
            const de = M.hypot(a.soldiers.x[i] - gx, a.soldiers.y[i] - (gy + 400));
            if (de < dFoeEnd) dFoeEnd = de;
          }
        }
        if (dAll > 150 && dFoe > 400 && dFoeEnd > 500) start = { x: gx, y: gy };
      }
    }
    if (start === null) throw new Error("lockstep: no clear ground for the march");
    const march: { x: number; y: number }[] = [];
    for (let i = 0; i <= 12; i++) march.push({ x: start.x, y: start.y + (i / 12) * 400 });
    const marchSaid = cmd.commit(march);
    // A lasso and the march behind it, stamped for the same tick: the queue
    // applies them in (tick, player, seq) order, so the company exists by the
    // time the march names its token.
    const raised = log.find((o) => o.kind === "group");
    const marched = log.find((o) => o.kind === "move");
    add("a lasso and its march travel as orders",
      !cmd.rejected && log.length === 2 &&
      raised !== undefined && raised.kind === "group" &&
      marched !== undefined && marched.kind === "move" &&
      marched.squad === raised.token,
      "lasso said " + JSON.stringify(lassoSaid) + ", march said " + JSON.stringify(marchSaid));

    for (const o of log) b.orders.push(o);
    let mx = 0;
    let my = 0;
    for (const m of dozen) { mx += a.soldiers.x[m]; my += a.soldiers.y[m]; }
    mx /= dozen.length;
    my /= dozen.length;
    let diverged = -1;
    for (let t = 0; t < 600; t++) {
      a.step();
      b.step();
      if (t % 10 === 0 && hashWorld(a) !== hashWorld(b)) {
        diverged = t;
        break;
      }
    }
    add("two peers stay identical through a token-resolved march", diverged < 0,
    diverged >= 0 ? "diverged at tick " + diverged : "600 ticks, " + hashWorld(a));
    const ga = a.groups.filter((g) => g.player === 0);
    const gb = b.groups.filter((g) => g.player === 0);
    add("the marched company exists on both with the same men",
      ga.length === 1 && gb.length === 1 &&
      ga[0].members.slice().sort((x, y) => x - y).join(",") ===
      gb[0].members.slice().sort((x, y) => x - y).join(","),
      ga.length + " vs " + gb.length + " companies");
    let nx = 0;
    let ny = 0;
    for (const m of dozen) { nx += a.soldiers.x[m]; ny += a.soldiers.y[m]; }
    nx /= dozen.length;
    ny /= dozen.length;
    add("the march actually moved them", M.hypot(nx - mx, ny - my) > 20,
      M.hypot(nx - mx, ny - my).toFixed(1) + " units");

    // A token that was never issued names no company on any peer. Both sides
    // must ignore it the same way: identical hashes, and no company appears.
    const before = a.groups.length;
    const ghost: Order = {
      kind: "move", squad: GROUP_TOKEN_BASE - 7, path: [cx, cy],
      tick: a.tick + 1, player: 0, seq: 0,
    };
    a.orders.push(ghost);
    b.orders.push({ ...ghost });
    for (let t = 0; t < 30; t++) {
      a.step();
      b.step();
    }
    add("an order naming an unknown token is ignored on both peers",
      hashWorld(a) === hashWorld(b) && a.groups.length === before && b.groups.length === before,
      hashWorld(a) + " vs " + hashWorld(b));
  }

  return { ok: checks.every((c) => c.ok), checks };
}

const report = runLockstep();
console.log("");
console.log("lockstep");
for (const c of report.checks) {
  console.log("  " + (c.ok ? "PASS  " : "FAIL  ") + c.name + (c.detail ? "  <- " + c.detail : ""));
}
console.log("");
console.log(report.ok ? "lockstep verified" : "LOCKSTEP BROKEN");
console.log("");
process.exit(report.ok ? 0 : 1);
