/**
 * settings-check: the settings store coerces bad input and announces changes.
 *
 * Run with `node tools/settings-check.ts` (no DOM needed).
 */
import {
  applyQuality,
  DEFAULT_SETTINGS,
  onSettings,
  PRESETS,
  resetSettingsForTests,
  RENDER_SCALE_MAX,
  RENDER_SCALE_MIN,
  sanitizeSettings,
  settings,
  updateSettings,
} from "../src/settings.ts";

let failures = 0;
let checks = 0;
const ok = (cond: boolean, what: string, detail = ""): void => {
  checks++;
  // If this fails, the settings store let a bad value through or stayed
  // silent when it should have announced, and one peer's display choice can
  // leak into (or a broken stored blob can freeze) the setup both peers share.
  if (!cond) {
    failures++;
    console.error("FAIL " + what + (detail ? ": " + detail : ""));
  }
};

type MemStore = { mem: Record<string, string>; getItem(k: string): string | null; setItem(k: string, v: string): void };
const g = globalThis as unknown as { localStorage?: MemStore | undefined };

function fakeStorage(): MemStore {
  const mem: Record<string, string> = {};
  return { mem, getItem: (k) => (k in mem ? mem[k] : null), setItem: (k, v) => { mem[k] = v; } };
}

// -- bad stored JSON falls back field by field --------------------------------
g.localStorage = fakeStorage();
g.localStorage.setItem("war.settings", "{not json");
resetSettingsForTests();
ok(JSON.stringify(settings()) === JSON.stringify(DEFAULT_SETTINGS), "malformed JSON falls back to defaults");

// -- each field coerced, the rest kept -----------------------------------------
g.localStorage = fakeStorage();
resetSettingsForTests();
updateSettings({ renderScale: 1, maxFps: 60, effects: true, shadows: true, backdrop: "live", quality: "high" });
updateSettings({ renderScale: 9.9 as number });
ok(settings().renderScale === RENDER_SCALE_MAX, "renderScale clamps to 1.5", String(settings().renderScale));
updateSettings({ renderScale: -2 });
ok(settings().renderScale === RENDER_SCALE_MIN, "renderScale clamps to 0.5", String(settings().renderScale));
updateSettings({ renderScale: 1.13 });
ok(settings().renderScale === 1.15, "renderScale rounds to 0.05", String(settings().renderScale));
updateSettings({ renderScale: 1.12 });
ok(settings().renderScale === 1.1, "renderScale rounds down to 0.05", String(settings().renderScale));
updateSettings({ maxFps: 25 as 30 });
ok(settings().maxFps === 60, "bad maxFps keeps the old value", String(settings().maxFps));
updateSettings({ maxFps: 0 });
ok(settings().maxFps === 0, "maxFps accepts 0", String(settings().maxFps));
updateSettings({ quality: "ultra" as unknown as "low" });
ok(settings().quality === "high", "bad quality keeps the old value", settings().quality);
updateSettings({ backdrop: "spinning" as unknown as "live" });
ok(settings().backdrop === "live", "bad backdrop keeps the old value", settings().backdrop);
updateSettings({ effects: 1 as unknown as boolean });
ok(settings().effects === true, "non-boolean effects keeps the old value");

// -- sanitizeSettings works without storage --------------------------------------
resetSettingsForTests();
const partial = sanitizeSettings({ renderScale: 0.62, shadows: true, backdrop: "off" });
ok(partial.renderScale === 0.6 && partial.shadows === true && partial.backdrop === "off" &&
  partial.quality === DEFAULT_SETTINGS.quality, "partial blob rounds and keeps the rest");
const clean = sanitizeSettings({ quality: "low", renderScale: 0.6, maxFps: 30, effects: false, shadows: false, backdrop: "still" });
ok(JSON.stringify(clean) === JSON.stringify(PRESETS.low), "a full valid blob survives sanitize");
const empty = sanitizeSettings(null);
ok(JSON.stringify(empty) === JSON.stringify(DEFAULT_SETTINGS), "null sanitizes to defaults");

// -- a patch that changes nothing tells no one ----------------------------------
g.localStorage = fakeStorage();
resetSettingsForTests();
let calls = 0;
const un = onSettings(() => { calls++; });
updateSettings({});
ok(calls === 0, "no-op patch fires no listener", calls + " calls");
updateSettings({ renderScale: settings().renderScale });
ok(calls === 0, "same-value patch fires no listener", calls + " calls");
updateSettings({ shadows: !settings().shadows });
ok(calls === 1, "real change fires once", calls + " calls");
un();
updateSettings({ shadows: !settings().shadows });
ok(calls === 1, "unsubscribed listener stays silent", calls + " calls");

// -- presets land exactly ---------------------------------------------------------
resetSettingsForTests();
applyQuality("low");
ok(JSON.stringify(settings()) === JSON.stringify(PRESETS.low), "applyQuality(low) sets the preset exactly");
applyQuality("medium");
ok(JSON.stringify(settings()) === JSON.stringify(PRESETS.medium), "applyQuality(medium) sets the preset exactly");
applyQuality("high");
ok(JSON.stringify(settings()) === JSON.stringify(PRESETS.high), "applyQuality(high) sets the preset exactly");
ok(JSON.stringify(DEFAULT_SETTINGS) === JSON.stringify(PRESETS.medium), "the default preset is medium");

// -- no localStorage: settings last the visit --------------------------------------
delete g.localStorage;
resetSettingsForTests();
ok(JSON.stringify(settings()) === JSON.stringify(DEFAULT_SETTINGS), "no storage still reads defaults");
updateSettings({ maxFps: 30 });
ok(settings().maxFps === 30, "no storage still remembers the visit's change");
resetSettingsForTests();

console.log(failures === 0 ? "settings-check: " + checks + "/" + checks + " passed" : "settings-check: " + failures + " FAILED");
if (failures > 0) process.exit(1);
