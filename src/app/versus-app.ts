/**
 * The versus product's entry. The controller itself -- lobby, army picker,
 * battle, rematch -- lives in src/versus/app.ts; this module keeps the old
 * import path (main.ts and anything else that boots the game) working.
 *
 * The story/kingdom entry points are not part of this product and are never
 * booted here -- but they are left in place, untouched, so their tests keep
 * passing.
 */

export { startVersusApp, type VersusAppEnv } from "../versus/app.ts";
