/**
 * Practice setup choices: the pure half of the practice screen.
 *
 * The practice screen (versus-lobby.ts) lets the player pick a map, a mode,
 * an army purse and a bot difficulty, remembers the picks in localStorage,
 * and starts a PracticeMatch on demand. Everything here is pure (a Store is
 * injected, defaulting to localStorage) so tools/menu-check.ts exercises it
 * under Node with no DOM.
 */

import { DIFFICULTIES, type DifficultyId } from "../content/difficulty.ts";
import {
  PRACTICE_DIFFICULTIES,
  PRACTICE_DIFFICULTY_DEFAULT,
  type PracticeMatch,
} from "../content/practice.ts";
import {
  VERSUS_BUDGET_DEFAULT,
  VERSUS_BUDGET_MAX,
  VERSUS_BUDGET_MIN,
  VERSUS_INPUT_DELAY_MIN,
  VERSUS_MAPS,
  VERSUS_MODES,
  isVersusMapId,
  isVersusModeId,
  validateVersusSetup,
} from "../content/versus.ts";

/** localStorage key for the last-used practice choices. */
export const PRACTICE_KEY = "war.practice";

export type PracticeChoice = {
  readonly mapId: string;
  readonly modeId: string;
  readonly budget: number;
  readonly difficulty: DifficultyId;
};

export const PRACTICE_CHOICE_DEFAULT: PracticeChoice = {
  mapId: VERSUS_MAPS[0].id,
  modeId: VERSUS_MODES[0].id,
  budget: VERSUS_BUDGET_DEFAULT,
  difficulty: PRACTICE_DIFFICULTY_DEFAULT,
};

type Store = {
  getItem(k: string): string | null;
  setItem(k: string, v: string): void;
};

function pageStore(): Store | null {
  try {
    return (globalThis as unknown as { localStorage?: Store }).localStorage ?? null;
  } catch {
    return null;
  }
}

/**
 * Coerce anything (parsed JSON, a stored blob) into a legal choice.
 * Postcondition: every field names a real map/mode/budget/difficulty.
 */
export function parsePracticeChoice(raw: unknown): PracticeChoice {
  const v = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const mapId = isVersusMapId(v.mapId) ? v.mapId : PRACTICE_CHOICE_DEFAULT.mapId;
  const modeId = isVersusModeId(v.modeId) ? v.modeId : PRACTICE_CHOICE_DEFAULT.modeId;
  const budget =
    typeof v.budget === "number" &&
    Number.isInteger(v.budget) &&
    v.budget >= VERSUS_BUDGET_MIN &&
    v.budget <= VERSUS_BUDGET_MAX
      ? v.budget
      : PRACTICE_CHOICE_DEFAULT.budget;
  const difficulty =
    typeof v.difficulty === "string" &&
    (PRACTICE_DIFFICULTIES as readonly string[]).includes(v.difficulty) &&
    v.difficulty in DIFFICULTIES
      ? (v.difficulty as DifficultyId)
      : PRACTICE_CHOICE_DEFAULT.difficulty;
  return { mapId, modeId, budget, difficulty };
}

/** The remembered choice, or the default when nothing (usable) was stored. */
export function loadPracticeChoice(store: Store | null = pageStore()): PracticeChoice {
  try {
    const raw = store?.getItem(PRACTICE_KEY);
    if (!raw) return PRACTICE_CHOICE_DEFAULT;
    return parsePracticeChoice(JSON.parse(raw));
  } catch {
    return PRACTICE_CHOICE_DEFAULT;
  }
}

/** Remember a choice. Never throws: a full or missing store must not break the menu. */
export function savePracticeChoice(choice: PracticeChoice, store: Store | null = pageStore()): void {
  try {
    store?.setItem(PRACTICE_KEY, JSON.stringify(choice));
  } catch {
    /* the menu works without memory */
  }
}

/**
 * Build the match the battle runs from a screen choice and a seed.
 * Precondition: seed is a uint32 (the caller draws it from crypto).
 * The opponent is local, so the delay is the smallest legal one;
 * validateVersusSetup holds the line (throws on a bad seed).
 */
export function buildPracticeMatch(choice: PracticeChoice, seed: number): PracticeMatch {
  const setup = validateVersusSetup({
    mapId: choice.mapId,
    modeId: choice.modeId,
    seed,
    budget: choice.budget,
    inputDelay: VERSUS_INPUT_DELAY_MIN,
    round: 0,
  });
  return { setup, difficulty: choice.difficulty };
}
