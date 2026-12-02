/**
 * Player-facing display settings, remembered in localStorage.
 *
 * Presentation only: nothing in src/sim reads this, and no setting may change
 * what the sim computes (two peers with different settings must still agree
 * tick for tick). Sound lives in src/audio/sound.ts and is not repeated here.
 *
 * Contract:
 *  - `settings()` always returns a complete, valid Settings (bad or missing
 *    stored values fall back to the defaults field by field).
 *  - `updateSettings(patch)` clamps/validates, persists, and then tells every
 *    `onSettings` listener once. A patch that changes nothing tells no one.
 *  - Works with no localStorage (Node, private mode): settings last the visit.
 */

export type Quality = "low" | "medium" | "high";
export const QUALITIES: readonly Quality[] = ["low", "medium", "high"];

/** How the main menu's backdrop behaves. */
export type Backdrop = "live" | "still" | "off";
export const BACKDROPS: readonly Backdrop[] = ["live", "still", "off"];

export type Settings = {
  /** The preset these values started from; "custom" is not a value, it is just a preset edited by hand. */
  readonly quality: Quality;
  /** Canvas resolution multiplier on top of the device pixel ratio (capped at 2). 0.5..1.5. */
  readonly renderScale: number;
  /** Frame cap: 0 = as fast as the display, else 30 or 60. */
  readonly maxFps: 0 | 30 | 60;
  /** Sparks, dust, smoke, blow flashes and other garnish. Off draws only the men and the ground. */
  readonly effects: boolean;
  /** Soft ground shadows under men and props. */
  readonly shadows: boolean;
  /** The animated diorama behind the main menu. */
  readonly backdrop: Backdrop;
};

export const PRESETS: Readonly<Record<Quality, Settings>> = {
  low: { quality: "low", renderScale: 0.6, maxFps: 30, effects: false, shadows: false, backdrop: "still" },
  medium: { quality: "medium", renderScale: 0.85, maxFps: 60, effects: true, shadows: false, backdrop: "live" },
  high: { quality: "high", renderScale: 1, maxFps: 0, effects: true, shadows: true, backdrop: "live" },
};

export const DEFAULT_SETTINGS: Settings = PRESETS.medium;
export const SETTINGS_KEY = "war.settings";
export const RENDER_SCALE_MIN = 0.5;
export const RENDER_SCALE_MAX = 1.5;

type Store = { getItem(k: string): string | null; setItem(k: string, v: string): void };

function store(): Store | null {
  try {
    return (globalThis as unknown as { localStorage?: Store }).localStorage ?? null;
  } catch {
    return null;
  }
}

/** Coerce anything (parsed JSON, a patch) into a valid Settings, taking `base` for what is missing or wrong. */
export function sanitizeSettings(raw: unknown, base: Settings = DEFAULT_SETTINGS): Settings {
  const v = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const quality = QUALITIES.includes(v.quality as Quality) ? (v.quality as Quality) : base.quality;
  const scale =
    typeof v.renderScale === "number" && Number.isFinite(v.renderScale)
      ? Math.min(RENDER_SCALE_MAX, Math.max(RENDER_SCALE_MIN, Math.round(v.renderScale * 20) / 20))
      : base.renderScale;
  const maxFps = v.maxFps === 0 || v.maxFps === 30 || v.maxFps === 60 ? v.maxFps : base.maxFps;
  return {
    quality,
    renderScale: scale,
    maxFps,
    effects: typeof v.effects === "boolean" ? v.effects : base.effects,
    shadows: typeof v.shadows === "boolean" ? v.shadows : base.shadows,
    backdrop: BACKDROPS.includes(v.backdrop as Backdrop) ? (v.backdrop as Backdrop) : base.backdrop,
  };
}

let current: Settings | null = null;
const listeners = new Set<(s: Readonly<Settings>) => void>();

function load(): Settings {
  try {
    const raw = store()?.getItem(SETTINGS_KEY);
    if (raw) return sanitizeSettings(JSON.parse(raw));
  } catch {
    /* malformed: defaults */
  }
  return DEFAULT_SETTINGS;
}

/** The settings in force right now. */
export function settings(): Readonly<Settings> {
  if (!current) current = load();
  return current;
}

/** Change some settings: validated, saved, announced. */
export function updateSettings(patch: Partial<Settings>): void {
  const before = settings();
  const next = sanitizeSettings({ ...before, ...patch }, before);
  if (JSON.stringify(next) === JSON.stringify(before)) return;
  current = next;
  try {
    store()?.setItem(SETTINGS_KEY, JSON.stringify(next));
  } catch {
    /* full or private: lasts this visit */
  }
  for (const h of [...listeners]) h(next);
}

/** Replace every setting with a preset's. */
export function applyQuality(q: Quality): void {
  updateSettings(PRESETS[q]);
}

/** Be told after each change. Returns the unsubscribe. */
export function onSettings(h: (s: Readonly<Settings>) => void): () => void {
  listeners.add(h);
  return () => {
    listeners.delete(h);
  };
}

/** For tests: forget the cached settings so the next read goes to storage. */
export function resetSettingsForTests(): void {
  current = null;
  listeners.clear();
}
