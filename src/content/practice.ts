/**
 * Practice: a match against the machine commander instead of a person.
 *
 * The setup is an ordinary VersusSetup (same maps, modes and purse as an
 * online match); the only extra is how well the machine commands its side.
 * Practice never crosses the network, so `difficulty` is not part of the
 * wire-validated setup.
 */
import type { VersusSetup } from "./versus.ts";
import type { DifficultyId } from "./difficulty.ts";

export type PracticeMatch = {
  readonly setup: VersusSetup;
  readonly difficulty: DifficultyId;
};

/** Offered in the practice screen, easiest first. */
export const PRACTICE_DIFFICULTIES: readonly DifficultyId[] = ["levy", "recruit", "sergeant", "captain", "colonel", "marshal"];
export const PRACTICE_DIFFICULTY_DEFAULT: DifficultyId = "sergeant";
