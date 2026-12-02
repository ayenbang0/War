/**
 * The settings screen and the always-available gear button.
 *
 * `openSettings` shows a modal over everything else (menu, lobby, battle).
 * `mountSettingsButton` puts a small gear on the page that opens it.
 *
 * Presentation only: every control writes through `src/settings.ts` (visual
 * settings) or `src/audio/sound.ts` (sound). Nothing here touches the sim,
 * so two peers with different settings still agree tick for tick.
 *
 * Contract:
 *  - `openSettings` is idempotent: opening twice shows one dialog.
 *  - Closing (Esc, backdrop click, Close button) removes the dialog and
 *    restores nothing: settings already apply live as they change.
 *  - Controls reflect the live settings and update while open via
 *    `onSettings` (e.g. picking Low moves the resolution slider too).
 */

import {
  applyQuality,
  BACKDROPS,
  onSettings,
  QUALITIES,
  settings,
  updateSettings,
  type Backdrop,
  type Quality,
} from "../settings.ts";
import { cue, readSoundSettings, sound } from "../audio/sound.ts";

/** Above #home (20), #versus (10) and .dialog (30): settings win. */
const OVERLAY_Z = 40;

let overlay: HTMLDivElement | null = null;
let syncOpen: (() => void) | null = null;

/** One row: a label, hints, and the control. */
function row(label: string, hint: string): { wrap: HTMLDivElement; control: HTMLDivElement } {
  const wrap = document.createElement("div");
  wrap.className = "st-row";
  const head = document.createElement("div");
  head.className = "st-head";
  const name = document.createElement("div");
  name.className = "st-name";
  name.textContent = label;
  const sub = document.createElement("div");
  sub.className = "st-hint";
  sub.textContent = hint;
  head.append(name, sub);
  const control = document.createElement("div");
  control.className = "st-control";
  wrap.append(head, control);
  return { wrap, control };
}

/** A chunky button that plays a click. */
function button(label: string, onPress: () => void): HTMLButtonElement {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "st-btn";
  b.textContent = label;
  b.addEventListener("click", () => {
    cue("click");
    onPress();
  });
  return b;
}

/** Build the dialog's content. `close` removes the overlay. */
function buildDialog(close: () => void): HTMLDivElement {
  const s0 = settings();
  const dialog = document.createElement("div");
  dialog.className = "st-dialog";
  dialog.setAttribute("role", "dialog");
  dialog.setAttribute("aria-modal", "true");
  dialog.setAttribute("aria-label", "Settings");

  const title = document.createElement("h2");
  title.className = "st-title";
  title.textContent = "Settings";
  dialog.append(title);

  // -- quality presets -------------------------------------------------------
  const q = row("Quality", "A starting point. Changing anything below makes it custom.");
  const qBtns = new Map<Quality, HTMLButtonElement>();
  for (const name of QUALITIES) {
    const b = button(name[0].toUpperCase() + name.slice(1), () => applyQuality(name));
    b.setAttribute("aria-pressed", String(s0.quality === name));
    qBtns.set(name, b);
    q.control.append(b);
  }
  dialog.append(q.wrap);

  // -- resolution scale ------------------------------------------------------
  const r = row("Detail", "Lower is faster on big screens. Stays sharp enough to play.");
  const range = document.createElement("input");
  range.type = "range";
  range.min = "0.5";
  range.max = "1.5";
  range.step = "0.05";
  range.value = String(s0.renderScale);
  range.setAttribute("aria-label", "Detail");
  const rangeVal = document.createElement("span");
  rangeVal.className = "st-val";
  const showRange = (): void => {
    rangeVal.textContent = Math.round(Number(range.value) * 100) + "%";
  };
  showRange();
  range.addEventListener("input", () => {
    showRange();
    updateSettings({ renderScale: Number(range.value) });
  });
  range.addEventListener("change", () => cue("click"));
  r.control.append(range, rangeVal);
  dialog.append(r.wrap);

  // -- frame cap -------------------------------------------------------------
  const f = row("Motion", "Cap how often the screen redraws. The battle itself always runs full speed.");
  const fBtns = new Map<number, HTMLButtonElement>();
  for (const [label, cap] of [["Smooth", 0], ["30", 30], ["60", 60]] as const) {
    const b = button(label, () => updateSettings({ maxFps: cap }));
    b.setAttribute("aria-pressed", String(s0.maxFps === cap));
    fBtns.set(cap, b);
    f.control.append(b);
  }
  dialog.append(f.wrap);

  // -- effects ----------------------------------------------------------------
  const e = row("Battle garnish", "Sparks, dust and flashes. Off draws only the men and the ground.");
  const eBtn = button(s0.effects ? "On" : "Off", () => updateSettings({ effects: !settings().effects }));
  eBtn.setAttribute("aria-pressed", String(s0.effects));
  e.control.append(eBtn);
  dialog.append(e.wrap);

  // -- shadows -----------------------------------------------------------------
  const sh = row("Shadows", "Soft shade under men and trees. Off is faster on old machines.");
  const shBtn = button(s0.shadows ? "On" : "Off", () => updateSettings({ shadows: !settings().shadows }));
  shBtn.setAttribute("aria-pressed", String(s0.shadows));
  sh.control.append(shBtn);
  dialog.append(sh.wrap);

  // -- menu backdrop ------------------------------------------------------------
  const bd = row("Menu scene", "The little diorama behind the main menu. Still is one picture; off is plain night.");
  const bdBtns = new Map<Backdrop, HTMLButtonElement>();
  for (const name of BACKDROPS) {
    const b = button(name[0].toUpperCase() + name.slice(1), () => updateSettings({ backdrop: name }));
    b.setAttribute("aria-pressed", String(s0.backdrop === name));
    bdBtns.set(name, b);
    bd.control.append(b);
  }
  dialog.append(bd.wrap);

  // -- sound ----------------------------------------------------------------------
  const snd = row("Sound", "Quiet by default. Every change plays so you hear where it lands.");
  // localStorage is a well-known DOM global that may not exist (Node, private mode).
  const dom: { localStorage?: Storage | null } = globalThis;
  const store = dom.localStorage ?? null;
  const sndBtn = button("On", () => {
    const now = !sound().on;
    sound().setOn(now);
    syncSound();
    cue("click");
  });
  const vol = document.createElement("input");
  vol.type = "range";
  vol.min = "0";
  vol.max = "100";
  vol.step = "5";
  vol.setAttribute("aria-label", "Volume");
  const volVal = document.createElement("span");
  volVal.className = "st-val";
  const syncSound = (): void => {
    const cur = readSoundSettings(store);
    sndBtn.textContent = cur.on ? "On" : "Off";
    sndBtn.setAttribute("aria-pressed", String(cur.on));
    vol.value = String(cur.volume);
    volVal.textContent = String(cur.volume);
  };
  syncSound();
  sndBtn.addEventListener("click", syncSound);
  vol.addEventListener("input", () => {
    sound().setVolume(Number(vol.value));
    syncSound();
  });
  vol.addEventListener("change", () => cue("click"));
  snd.control.append(sndBtn, vol, volVal);
  dialog.append(snd.wrap);

  // -- close -------------------------------------------------------------------------
  const closeBtn = button("Close", close);
  closeBtn.className = "st-btn st-primary";
  const foot = document.createElement("div");
  foot.className = "st-foot";
  foot.append(closeBtn);
  dialog.append(foot);

  const sync = (): void => {
    const s = settings();
    for (const name of QUALITIES) qBtns.get(name)?.setAttribute("aria-pressed", String(s.quality === name));
    range.value = String(s.renderScale);
    showRange();
    for (const [cap, b] of fBtns) b.setAttribute("aria-pressed", String(s.maxFps === cap));
    eBtn.textContent = s.effects ? "On" : "Off";
    eBtn.setAttribute("aria-pressed", String(s.effects));
    shBtn.textContent = s.shadows ? "On" : "Off";
    shBtn.setAttribute("aria-pressed", String(s.shadows));
    for (const [name, b] of bdBtns) b.setAttribute("aria-pressed", String(s.backdrop === name));
    syncSound();
  };
  syncOpen = sync;
  return dialog;
}

/** Show the settings modal. Opening twice shows (and focuses) the one dialog. */
export function openSettings(): void {
  if (overlay) {
    overlay.querySelector<HTMLButtonElement>(".st-foot .st-btn")?.focus();
    return;
  }
  const close = (): void => {
    if (!overlay) return;
    overlay.remove();
    overlay = null;
    unsub();
    syncOpen = null;
    document.removeEventListener("keydown", onKey, true);
  };
  const onKey = (e: KeyboardEvent): void => {
    if (e.key === "Escape") {
      e.stopPropagation();
      close();
    }
  };
  const unsub = onSettings(() => syncOpen?.());

  overlay = document.createElement("div");
  overlay.className = "st-overlay";
  overlay.style.zIndex = String(OVERLAY_Z);
  overlay.append(buildDialog(close));
  overlay.addEventListener("pointerdown", (e) => {
    if (e.target === overlay) close();
  });
  document.body.append(overlay);
  document.addEventListener("keydown", onKey, true);
  // Focus inside the dialog so keyboard users start in it.
  overlay.querySelector<HTMLButtonElement>(".st-foot .st-btn")?.focus();
}

/**
 * Put the always-available gear on the page. It sits top-right, below the
 * battle compass, clear of the HUD (top-left), the ability bar (bottom)
 * and the menus (centred). Returns a function that removes it.
 */
export function mountSettingsButton(parent: HTMLElement): () => void {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "st-gear";
  btn.textContent = "\u2699";
  btn.title = "Settings";
  btn.setAttribute("aria-label", "Open settings");
  btn.addEventListener("click", () => {
    cue("click");
    openSettings();
  });
  parent.append(btn);
  return () => {
    btn.remove();
  };
}
