/**
 * Versus: the 2-player online game at aydenyang.com/War.
 *
 * Maps, modes and the match setup both peers build the identical world from.
 * Everything here is plain data plus pure derivation: the lobby agrees on one
 * VersusSetup (host decides, guest validates), and both peers derive the same
 * level, armies and config from it, so the worlds match tick for tick.
 *
 * Fairness is structural: every map's deployment zones mirror each other
 * across the centre line, both sides buy their own army from the same
 * budget, and the ground comes from the host's seed on both peers.
 */

import { TILE_SIZE } from "../sim/terrain.ts";
import type { ControlPoint, VictoryConfig } from "../sim/victory.ts";
import { levelById, type LevelDef } from "./levels/index.ts";
import { MAX_OF_ONE_ABILITY, MAX_SQUADS, suggestArmy, adviseFor, validate, type ArmyList } from "./army.ts";
import { UNIT_TYPES, type UnitTypeId } from "./unit-types.ts";
import { ABILITIES, type AbilityId } from "./abilities.ts";
import { DOCTRINES, type DoctrineId } from "./doctrines.ts";

/** Ground a versus match may be fought on: mirrored zones, open enough for 1v1. */
export const VERSUS_MAPS = [
  { id: "proving-ground", name: "Proving Ground", brief: "A wide valley split by a river. Room to manoeuvre." },
  { id: "open-field", name: "The Open Field", brief: "Wide, flat and pitiless. Room for horse to run." },
  { id: "high-ground", name: "The High Ground", brief: "Open ground with room to swing round a flank." },
] as const;

export type VersusMapId = (typeof VERSUS_MAPS)[number]["id"];

/** How a versus match is won. Every mode the sim supports that makes sense PvP. */
export const VERSUS_MODES = [
  { id: "rout", name: "Annihilation", brief: "Break the enemy's nerve. No flags, no points." },
  { id: "objectives", name: "Control", brief: "Hold two of three marks for three minutes." },
  { id: "points", name: "Score", brief: "Points for ground held and men killed. First to 900." },
] as const;

export type VersusModeId = (typeof VERSUS_MODES)[number]["id"];

/** Point-buy purse each side fields from. The lobby offers these; validation holds the line. */
export const VERSUS_BUDGETS = [100, 140, 180] as const;
export const VERSUS_BUDGET_DEFAULT = 140;
export const VERSUS_BUDGET_MIN = 60;
export const VERSUS_BUDGET_MAX = 300;

/**
 * Lockstep input delay, in ticks, both peers run the match with. The host
 * picks it from the measured round trip (net/session.ts inputDelayForRtt);
 * a setup without one plays at the default.
 */
export const VERSUS_INPUT_DELAY_DEFAULT = 3;
export const VERSUS_INPUT_DELAY_MIN = 3;
export const VERSUS_INPUT_DELAY_MAX = 10;

/**
 * The match, as agreed in the lobby and carried in the transport `setup`
 * message. Serialisable JSON: map and mode ids, the host's seed, the budget,
 * the input delay and the round. Each player picks an army from the budget
 * and the two lists are exchanged before deployment (`army` messages, tagged
 * with the round). `inputDelay` and `round` are optional on the wire;
 * validateVersusSetup always fills them in.
 *
 * `round` is the match epoch on the transport: 0 for the lobby's match, +1 for
 * every rematch. Carrying it in the setup (rather than both peers counting
 * rematches) means the two can never disagree about which match they are in.
 */
export type VersusSetup = {
  readonly mapId: string;
  readonly modeId: string;
  readonly seed: number;
  readonly budget: number;
  readonly inputDelay?: number;
  readonly round?: number;
};

/** Highest round a setup may carry: generous, but finite so the epoch stays a small integer. */
export const VERSUS_ROUND_MAX = 1_000_000;

/** True for a value that names a versus map / mode. */
export function isVersusMapId(id: unknown): id is VersusMapId {
  return typeof id === "string" && VERSUS_MAPS.some((m) => m.id === id);
}

export function isVersusModeId(id: unknown): id is VersusModeId {
  return typeof id === "string" && VERSUS_MODES.some((m) => m.id === id);
}

/**
 * Check a lobby payload before building a world from it. Throws on anything
 * that is not a well-formed setup -- an unknown map or mode, a non-integer
 * seed, a budget outside the purse, an input delay out of range -- so a
 * garbage (or hostile) setup can never fork the two peers' worlds.
 */
export function validateVersusSetup(raw: unknown): VersusSetup {
  if (typeof raw !== "object" || raw === null) throw new Error("versus: setup is not an object");
  const v = raw as Record<string, unknown>;
  if (!isVersusMapId(v.mapId)) throw new Error("versus: unknown map " + String(v.mapId));
  if (!isVersusModeId(v.modeId)) throw new Error("versus: unknown mode " + String(v.modeId));
  if (!Number.isInteger(v.seed) || (v.seed as number) < 0 || (v.seed as number) > 0xffffffff) {
    throw new Error("versus: seed must be a uint32, got " + String(v.seed));
  }
  if (
    !Number.isInteger(v.budget) || (v.budget as number) < VERSUS_BUDGET_MIN ||
    (v.budget as number) > VERSUS_BUDGET_MAX
  ) {
    throw new Error("versus: budget must be an integer " + VERSUS_BUDGET_MIN + ".." + VERSUS_BUDGET_MAX);
  }
  // Both peers must run the same delay or the barrier never lines up; an
  // absurd one would make every order take seconds to land.
  const inputDelay = v.inputDelay === undefined ? VERSUS_INPUT_DELAY_DEFAULT : v.inputDelay;
  if (
    !Number.isInteger(inputDelay) || (inputDelay as number) < VERSUS_INPUT_DELAY_MIN ||
    (inputDelay as number) > VERSUS_INPUT_DELAY_MAX
  ) {
    throw new Error(
      "versus: inputDelay must be an integer " + VERSUS_INPUT_DELAY_MIN + ".." + VERSUS_INPUT_DELAY_MAX +
        ", got " + String(inputDelay),
    );
  }
  const round = v.round === undefined ? 0 : v.round;
  if (!Number.isInteger(round) || (round as number) < 0 || (round as number) > VERSUS_ROUND_MAX) {
    throw new Error("versus: round must be an integer 0.." + VERSUS_ROUND_MAX + ", got " + String(round));
  }
  return {
    mapId: v.mapId,
    modeId: v.modeId,
    seed: v.seed as number,
    budget: v.budget as number,
    inputDelay: inputDelay as number,
    round: round as number,
  };
}

/** A control point on the centre line: equally far for both sides to reach. */
function mark(id: number, name: string, fx: number, fy: number, tilesWide: number, tilesHigh: number): ControlPoint {
  return { id, name, x: fx * tilesWide * TILE_SIZE, y: fy * tilesHigh * TILE_SIZE, radius: 190 };
}

/** The victory rule and ground for a mode, laid over any versus map. */
function modeGround(modeId: VersusModeId, tilesWide: number, tilesHigh: number): {
  victory: VictoryConfig;
  controlPoints: readonly ControlPoint[];
} {
  if (modeId === "objectives") {
    return {
      victory: { mode: "objectives", required: 2, holdToWin: 180 },
      controlPoints: [
        mark(0, "North Mark", 0.5, 0.25, tilesWide, tilesHigh),
        mark(1, "Centre Mark", 0.5, 0.5, tilesWide, tilesHigh),
        mark(2, "South Mark", 0.5, 0.75, tilesWide, tilesHigh),
      ],
    };
  }
  if (modeId === "points") {
    return {
      victory: { mode: "points", perKill: 1, perPointHeld: 1.4, target: 900 },
      controlPoints: [
        mark(0, "North Mark", 0.5, 0.3, tilesWide, tilesHigh),
        mark(1, "South Mark", 0.5, 0.7, tilesWide, tilesHigh),
      ],
    };
  }
  return { victory: { mode: "rout" }, controlPoints: [] };
}

/**
 * The level a setup is fought on: the map's ground, mirrored zones and clock,
 * with the host's seed and the mode's victory laid over it. Reinforcements
 * are dropped -- both sides field the same purse and nothing marches on for
 * one side only -- and so is night and siege works, which belong to the story.
 */
export function versusLevel(setup: VersusSetup): LevelDef {
  const base = levelById(setup.mapId);
  if (!base) throw new Error("versus: unknown map " + setup.mapId);
  const ground = modeGround(setup.modeId as VersusModeId, base.tilesWide, base.tilesHigh);
  return {
    ...base,
    seed: setup.seed,
    victory: ground.victory,
    controlPoints: ground.controlPoints,
    budget: setup.budget,
    reinforcements: undefined,
    night: undefined,
    floodAtSeconds: undefined,
    siege: undefined,
    enemyCore: undefined,
  };
}

/**
 * A player's first suggestion for a setup: a balanced list for the ground and
 * the mode, spending the budget. The picker starts from this.
 */
export function suggestVersusArmy(setup: VersusSetup, doctrine: DoctrineId = "maneuver"): ArmyList {
  const level = versusLevel(validateVersusSetup(setup));
  const list = suggestArmy(doctrine, setup.budget, adviseFor(level));
  const check = validate(list, setup.budget);
  if (!check.ok) throw new Error("versus: suggested army fails validation: " + check.problems.join("; "));
  return list;
}

/**
 * Check an army that came over the wire before a world is built from it.
 *
 * The peer's own picker only ever produces legal lists, but the message is
 * just JSON from someone else's machine: anything malformed, unknown, over
 * the purse or over a cap is refused here with a plain-language reason, and
 * what comes back is a fresh, frozen copy holding only the known fields.
 */
export function validateVersusArmy(raw: unknown, budget: number): ArmyList {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("The army is not a list.");
  const v = raw as Record<string, unknown>;
  if (typeof v.doctrine !== "string" || !Object.prototype.hasOwnProperty.call(DOCTRINES, v.doctrine)) {
    throw new Error("The army has an unknown doctrine.");
  }
  if (!Array.isArray(v.squads)) throw new Error("The army has no companies.");
  if (v.squads.length === 0) throw new Error("The army has no companies.");
  if (v.squads.length > MAX_SQUADS) throw new Error("The army has more than " + MAX_SQUADS + " companies.");
  const squads: UnitTypeId[] = [];
  for (const id of v.squads) {
    if (typeof id !== "string" || !Object.prototype.hasOwnProperty.call(UNIT_TYPES, id)) {
      throw new Error("The army has a company of an unknown kind.");
    }
    squads.push(id as UnitTypeId);
  }
  const abilities: AbilityId[] = [];
  if (v.abilities !== undefined) {
    if (!Array.isArray(v.abilities)) throw new Error("The army's orders in reserve are not a list.");
    if (v.abilities.length > MAX_OF_ONE_ABILITY * Object.keys(ABILITIES).length) {
      throw new Error("The army has too many orders in reserve.");
    }
    for (const id of v.abilities) {
      if (typeof id !== "string" || !Object.prototype.hasOwnProperty.call(ABILITIES, id)) {
        throw new Error("The army has an unknown order in reserve.");
      }
      abilities.push(id as AbilityId);
    }
  }
  const list: ArmyList = Object.freeze({
    doctrine: v.doctrine as DoctrineId,
    squads: Object.freeze(squads),
    abilities: Object.freeze(abilities),
  });
  const check = validate(list, budget);
  if (!check.ok) throw new Error("The army breaks the rules: " + check.problems.join("; ") + ".");
  return list;
}
