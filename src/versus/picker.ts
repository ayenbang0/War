/**
 * The army picker: what each player sees between the lobby and deployment.
 *
 *   left   - every kind of company as a card in a grid (a small voxel figure,
 *            its name and price), and a second tab for orders held in reserve;
 *   middle - the selected company large, isometric, turning slowly on a
 *            block of turf, marching and striking now and then;
 *   right  - what it is: role, the numbers as bars, its special and spell,
 *            and Add / Remove;
 *   bottom - the army so far, the purse, the doctrine, and Ready.
 *
 * Plain DOM plus two kinds of canvas. Nothing here talks to the network: the
 * controller (src/versus/app.ts) gets the list through `onReady` and locks
 * the screen while it waits for the opponent.
 */

import { cost, validate, MAX_OF_ONE_ABILITY, MAX_SQUADS, type ArmyList } from "../content/army.ts";
import { UNIT_TYPES, UNIT_TYPE_IDS, type UnitTypeId } from "../content/unit-types.ts";
import { ABILITIES, ABILITY_IDS, abilityCost, type AbilityId } from "../content/abilities.ts";
import { DOCTRINES, DOCTRINE_IDS, type DoctrineId } from "../content/doctrines.ts";
import { SPECIALS } from "../content/specials.ts";
import { SPELLS } from "../sim/magic.ts";
import { VoxelModel } from "./voxel/model.ts";
import { drawModel, modelBounds, FRIEND, VOXEL_WORLD } from "./voxel/raster.ts";
import { unitModel, type Pose } from "./voxel/units.ts";

export type PickerOptions = {
  readonly root: HTMLElement;
  readonly win: Window;
  /** Purse for the whole army, troops and orders alike. */
  readonly budget: number;
  /** Where the list starts: a suggestion, or the player's last army on a rematch. */
  readonly initial: ArmyList;
  /** A fresh suggestion for a doctrine (the Suggest button). */
  readonly suggest: (doctrine: DoctrineId) => ArmyList;
  /** One line naming the match: map, mode, purse. */
  readonly title: string;
  /** The player pressed Ready with a legal list. The picker locks itself. */
  readonly onReady: (army: ArmyList) => void;
  /** The player pressed Leave. */
  readonly onLeave: () => void;
};

export type Picker = {
  /** A line under the Ready button: who we are waiting for, or what went wrong. */
  setStatus(text: string): void;
  setTitle(text: string): void;
  /** The list as it stands. */
  army(): ArmyList;
  dispose(): void;
};

type Tab = "troops" | "orders";

/** A three-quarter view: facing down and a little to the right of the screen. */
const ICON_YAW = Math.PI / 4 - 0.45;

/** Highest value of each stat across the roster, for the bars. */
const MAXIMA = (() => {
  const m = { soldiers: 0, hp: 0, attack: 0, defence: 0, range: 0, speed: 0, sight: 0, rate: 0 };
  for (const id of UNIT_TYPE_IDS) {
    const u = UNIT_TYPES[id];
    m.soldiers = Math.max(m.soldiers, u.soldiers);
    m.hp = Math.max(m.hp, u.hp);
    m.attack = Math.max(m.attack, u.attack);
    m.defence = Math.max(m.defence, u.defence);
    m.range = Math.max(m.range, u.range);
    m.speed = Math.max(m.speed, u.speed);
    m.sight = Math.max(m.sight, u.sight);
    m.rate = Math.max(m.rate, 1 / u.attackInterval);
  }
  return m;
})();

/** A turf block for the turntable: grass on top, earth below. */
function slabModel(): VoxelModel {
  const n = 18;
  const m = new VoxelModel(n, n, 3);
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      m.set(x, y, 0, (x + y) % 2 === 0 ? "#7a5634" : "#6e4d2f");
      m.set(x, y, 1, (x * 3 + y * 5) % 7 === 0 ? "#86613b" : "#7a5634");
      m.set(x, y, 2, (x + y) % 2 === 0 ? "#7eaa58" : "#74a052");
    }
  }
  // A few tufts so the turning reads.
  for (const [x, y] of [[2, 3], [14, 4], [5, 14], [12, 12], [8, 1], [16, 9]]) m.set(x, y, 2, "#94c26a");
  return m;
}
const SLAB = slabModel();
const SLAB_ANCHOR = { x: 9, y: 9 };
const SLAB_CELLS = 3;

function el<K extends keyof HTMLElementTagNameMap>(doc: Document, tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = doc.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

/** Draw a unit into a small canvas, fitted. */
function drawIcon(canvas: HTMLCanvasElement, id: UnitTypeId, dpr: number): void {
  const css = 64;
  canvas.width = Math.round(css * dpr);
  canvas.height = Math.round(css * dpr);
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const model = unitModel(id, "idle");
  const unit = modelBounds(model, ICON_YAW, 1);
  const w = unit.x1 - unit.x0;
  const h = unit.y1 - unit.y0;
  const a = Math.min((css - 8) / w, (css - 8) / h) * dpr;
  const ox = canvas.width / 2 - ((unit.x0 + unit.x1) / 2) * a;
  const oy = canvas.height / 2 - ((unit.y0 + unit.y1) / 2) * a;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  drawModel(ctx, model, ICON_YAW, a, ox, oy, FRIEND);
}

/** Which pose the turntable shows at time t (seconds): mostly still, now and then a march and a blow. */
function poseAt(t: number): Pose {
  const c = t % 7;
  if (c < 3.5) return "idle";
  if (c < 5.5) {
    const k = Math.floor((c - 3.5) / 0.25) % 4;
    return k === 0 ? "stepA" : k === 2 ? "stepB" : "idle";
  }
  if (c < 6.1) return "strike";
  return "idle";
}

export function mountPicker(opts: PickerOptions): Picker {
  const { root, win, budget } = opts;
  const doc = win.document;
  const reduced = win.matchMedia?.("(prefers-reduced-motion: reduce)");

  let doctrine: DoctrineId = opts.initial.doctrine;
  let squads: UnitTypeId[] = opts.initial.squads.slice();
  let abilities: AbilityId[] = (opts.initial.abilities ?? []).slice();
  let tab: Tab = "troops";
  let selUnit = 0;
  let selOrder = 0;
  let locked = false;
  let gone = false;

  const list = (): ArmyList => ({ doctrine, squads: squads.slice(), abilities: abilities.slice() });

  // -- skeleton ---------------------------------------------------------------
  const screen = el(doc, "div", "vx-picker");
  const head = el(doc, "header", "vx-picker-head");
  const title = el(doc, "h1", "vx-title", "Pick your army");
  const sub = el(doc, "p", "vx-sub", opts.title);
  head.append(title, sub);

  const left = el(doc, "section", "vx-panel vx-roster");
  const tabs = el(doc, "div", "vx-tabs");
  const tabTroops = el(doc, "button", "vx-tab", "Troops");
  const tabOrders = el(doc, "button", "vx-tab", "Orders");
  tabTroops.type = "button";
  tabOrders.type = "button";
  tabs.append(tabTroops, tabOrders);
  const grid = el(doc, "div", "vx-grid");
  grid.setAttribute("role", "listbox");
  grid.tabIndex = 0;
  left.append(tabs, grid);

  const middle = el(doc, "section", "vx-panel vx-stage");
  const turntable = el(doc, "canvas", "vx-turntable");
  const stageName = el(doc, "div", "vx-stage-name");
  const orderCard = el(doc, "div", "vx-order-card");
  middle.append(turntable, stageName, orderCard);

  const right = el(doc, "section", "vx-panel vx-stats");

  const foot = el(doc, "section", "vx-panel vx-army");
  const armyHead = el(doc, "div", "vx-army-head");
  const purse = el(doc, "div", "vx-purse");
  const purseBar = el(doc, "div", "vx-purse-bar");
  const purseFill = el(doc, "div", "vx-purse-fill");
  const purseText = el(doc, "span", "vx-purse-text");
  purseBar.append(purseFill);
  purse.append(purseBar, purseText);
  const doctrineLabel = el(doc, "label", "vx-doctrine");
  const doctrineName = el(doc, "span", undefined, "Doctrine");
  const doctrineSel = el(doc, "select");
  for (const id of DOCTRINE_IDS) {
    const o = el(doc, "option", undefined, DOCTRINES[id].name);
    o.value = id;
    doctrineSel.append(o);
  }
  doctrineLabel.append(doctrineName, doctrineSel);
  const doctrineBlurb = el(doc, "p", "vx-doctrine-blurb");
  armyHead.append(purse, doctrineLabel);
  const chips = el(doc, "div", "vx-chips");
  const actions = el(doc, "div", "vx-actions");
  const suggestBtn = el(doc, "button", "vx-btn", "Suggest");
  const clearBtn = el(doc, "button", "vx-btn", "Clear");
  const leaveBtn = el(doc, "button", "vx-btn", "Leave");
  const readyBtn = el(doc, "button", "vx-btn vx-primary", "Ready");
  for (const b of [suggestBtn, clearBtn, leaveBtn, readyBtn]) b.type = "button";
  const status = el(doc, "p", "vx-status");
  status.setAttribute("aria-live", "polite");
  actions.append(leaveBtn, suggestBtn, clearBtn, readyBtn);
  foot.append(armyHead, doctrineBlurb, chips, actions, status);

  const body = el(doc, "div", "vx-picker-body");
  body.append(left, middle, right, foot);
  screen.append(head, body);
  root.append(screen);

  // -- rules ------------------------------------------------------------------
  const countOf = (id: UnitTypeId): number => squads.filter((s) => s === id).length;
  const ordersOf = (id: AbilityId): number => abilities.filter((a) => a === id).length;
  const spent = (): number => cost(list());

  /** Why this company cannot be added, or null. */
  const whyNotUnit = (id: UnitTypeId): string | null => {
    const u = UNIT_TYPES[id];
    if (countOf(id) >= u.maxPerArmy) return "At most " + u.maxPerArmy + " of these.";
    if (squads.length >= MAX_SQUADS) return "At most " + MAX_SQUADS + " companies.";
    if (spent() + u.cost > budget) return "Not enough points.";
    return null;
  };
  const whyNotOrder = (id: AbilityId): string | null => {
    if (ordersOf(id) >= MAX_OF_ONE_ABILITY) return "At most " + MAX_OF_ONE_ABILITY + " of each order.";
    if (spent() + abilityCost(id, doctrine) > budget) return "Not enough points.";
    return null;
  };

  // -- grid -------------------------------------------------------------------
  const dpr = Math.min(win.devicePixelRatio || 1, 2);
  const unitCards: HTMLElement[] = [];
  const unitCounts: HTMLElement[] = [];
  for (let i = 0; i < UNIT_TYPE_IDS.length; i++) {
    const id = UNIT_TYPE_IDS[i];
    const u = UNIT_TYPES[id];
    const card = el(doc, "button", "vx-card");
    card.type = "button";
    card.setAttribute("role", "option");
    card.tabIndex = -1;
    const icon = el(doc, "canvas", "vx-icon");
    drawIcon(icon, id, dpr);
    const name = el(doc, "span", "vx-card-name", u.name);
    const price = el(doc, "span", "vx-card-cost", String(u.cost));
    const count = el(doc, "span", "vx-card-count");
    card.append(icon, name, price, count);
    card.addEventListener("click", () => {
      selUnit = i;
      refresh();
    });
    card.addEventListener("dblclick", () => addUnit(id));
    unitCards.push(card);
    unitCounts.push(count);
  }
  const orderCards: HTMLElement[] = [];
  const orderCounts: HTMLElement[] = [];
  const orderPrices: HTMLElement[] = [];
  for (let i = 0; i < ABILITY_IDS.length; i++) {
    const id = ABILITY_IDS[i];
    const card = el(doc, "button", "vx-card vx-card-order");
    card.type = "button";
    card.setAttribute("role", "option");
    card.tabIndex = -1;
    const glyph = el(doc, "span", "vx-glyph", ABILITIES[id].name.slice(0, 1));
    const name = el(doc, "span", "vx-card-name", ABILITIES[id].name);
    const price = el(doc, "span", "vx-card-cost");
    const count = el(doc, "span", "vx-card-count");
    card.append(glyph, name, price, count);
    card.addEventListener("click", () => {
      selOrder = i;
      refresh();
    });
    card.addEventListener("dblclick", () => addOrder(id));
    orderCards.push(card);
    orderCounts.push(count);
    orderPrices.push(price);
  }

  // -- actions ----------------------------------------------------------------
  const flash = (text: string): void => {
    status.textContent = text;
  };
  const addUnit = (id: UnitTypeId): void => {
    if (locked) return;
    const why = whyNotUnit(id);
    if (why) return flash(why);
    squads.push(id);
    flash("");
    refresh();
  };
  const removeUnit = (id: UnitTypeId): void => {
    if (locked) return;
    const at = squads.lastIndexOf(id);
    if (at < 0) return;
    squads.splice(at, 1);
    flash("");
    refresh();
  };
  const addOrder = (id: AbilityId): void => {
    if (locked) return;
    const why = whyNotOrder(id);
    if (why) return flash(why);
    abilities.push(id);
    flash("");
    refresh();
  };
  const removeOrder = (id: AbilityId): void => {
    if (locked) return;
    const at = abilities.lastIndexOf(id);
    if (at < 0) return;
    abilities.splice(at, 1);
    flash("");
    refresh();
  };
  const add = (): void => (tab === "troops" ? addUnit(UNIT_TYPE_IDS[selUnit]) : addOrder(ABILITY_IDS[selOrder]));
  const remove = (): void => (tab === "troops" ? removeUnit(UNIT_TYPE_IDS[selUnit]) : removeOrder(ABILITY_IDS[selOrder]));

  tabTroops.addEventListener("click", () => {
    tab = "troops";
    refresh();
  });
  tabOrders.addEventListener("click", () => {
    tab = "orders";
    refresh();
  });
  doctrineSel.addEventListener("change", () => {
    if (locked) return;
    doctrine = doctrineSel.value as DoctrineId;
    refresh();
  });
  suggestBtn.addEventListener("click", () => {
    if (locked) return;
    const s = opts.suggest(doctrine);
    squads = s.squads.slice();
    abilities = (s.abilities ?? []).slice();
    flash("");
    refresh();
  });
  clearBtn.addEventListener("click", () => {
    if (locked) return;
    squads = [];
    abilities = [];
    flash("");
    refresh();
  });
  leaveBtn.addEventListener("click", () => opts.onLeave());
  readyBtn.addEventListener("click", () => {
    if (locked) return;
    const army = list();
    const check = validate(army, budget);
    if (!check.ok) return flash("Not ready: " + check.problems.join("; ") + ".");
    locked = true;
    flash("Waiting for your opponent…");
    refresh();
    opts.onReady(army);
  });

  // -- stats panel ------------------------------------------------------------
  const bar = (label: string, value: string, frac: number): HTMLElement => {
    const row = el(doc, "div", "vx-stat");
    const l = el(doc, "span", "vx-stat-label", label);
    const track = el(doc, "span", "vx-stat-track");
    const fill = el(doc, "span", "vx-stat-fill");
    // Blocky bars: whole steps of a tenth, like a stack of voxels.
    const steps = Math.max(1, Math.round(Math.min(1, frac) * 10));
    fill.style.width = steps * 10 + "%";
    track.append(fill);
    const v = el(doc, "span", "vx-stat-value", value);
    row.append(l, track, v);
    return row;
  };

  const renderStats = (): void => {
    right.replaceChildren();
    const buttons = el(doc, "div", "vx-stat-actions");
    const addBtn = el(doc, "button", "vx-btn vx-primary", "Add");
    const remBtn = el(doc, "button", "vx-btn", "Remove");
    addBtn.type = "button";
    remBtn.type = "button";
    addBtn.addEventListener("click", add);
    remBtn.addEventListener("click", remove);
    if (tab === "troops") {
      const id = UNIT_TYPE_IDS[selUnit];
      const u = UNIT_TYPES[id];
      right.append(el(doc, "h2", "vx-stat-name", u.name), el(doc, "p", "vx-role", u.role));
      const stats = el(doc, "div", "vx-stat-list");
      stats.append(
        bar("Men", String(u.soldiers), u.soldiers / MAXIMA.soldiers),
        bar("Health", String(u.hp), u.hp / MAXIMA.hp),
        bar("Attack", String(u.attack), u.attack / MAXIMA.attack),
        bar("Defence", String(u.defence), u.defence / MAXIMA.defence),
        bar("Range", String(u.range), u.range / MAXIMA.range),
        bar("Speed", String(u.speed), u.speed / MAXIMA.speed),
        bar("Sight", String(u.sight), u.sight / MAXIMA.sight),
        bar("Attacks", "every " + u.attackInterval + "s", 1 / u.attackInterval / MAXIMA.rate),
      );
      right.append(stats);
      const facts = el(doc, "dl", "vx-facts");
      const fact = (k: string, v: string): void => {
        facts.append(el(doc, "dt", undefined, k), el(doc, "dd", undefined, v));
      };
      fact("Cost", u.cost + " points");
      fact("In army", countOf(id) + " of " + u.maxPerArmy);
      if (u.volleys) fact("Volleys", String(u.volleys));
      if (u.special) fact(SPECIALS[u.special].name, SPECIALS[u.special].blurb);
      if (u.spell) {
        const sp = SPELLS[u.spell];
        fact("Spell", sp.name + (sp.onAllies ? ", on their own side" : ", on the enemy"));
      }
      if (u.siege) fact("Siege", "Batters walls and bridges.");
      if (u.builds) fact("Builds", "Raises fieldworks where it stands.");
      right.append(facts);
      addBtn.disabled = locked || whyNotUnit(id) !== null;
      remBtn.disabled = locked || countOf(id) === 0;
      addBtn.title = whyNotUnit(id) ?? "Add one (Enter)";
      remBtn.title = "Remove one (Backspace)";
    } else {
      const id = ABILITY_IDS[selOrder];
      const ab = ABILITIES[id];
      right.append(el(doc, "h2", "vx-stat-name", ab.name), el(doc, "p", "vx-role", ab.blurb));
      const facts = el(doc, "dl", "vx-facts");
      const fact = (k: string, v: string): void => {
        facts.append(el(doc, "dt", undefined, k), el(doc, "dd", undefined, v));
      };
      fact("Cost", abilityCost(id, doctrine) + " points (" + DOCTRINES[doctrine].name + ")");
      fact("Uses", String(ab.charges));
      fact("Cooldown", ab.cooldown + "s");
      fact("Lasts", ab.duration + "s");
      fact("Target", ab.target === "own" ? "one of your companies" : "ground you can see");
      fact("Bought", ordersOf(id) + " of " + MAX_OF_ONE_ABILITY);
      right.append(facts);
      addBtn.disabled = locked || whyNotOrder(id) !== null;
      remBtn.disabled = locked || ordersOf(id) === 0;
      addBtn.title = whyNotOrder(id) ?? "Add one (Enter)";
      remBtn.title = "Remove one (Backspace)";
    }
    buttons.append(addBtn, remBtn);
    right.append(buttons);
  };

  // -- army list --------------------------------------------------------------
  const renderArmy = (): void => {
    chips.replaceChildren();
    const s = spent();
    const over = s > budget;
    purseFill.style.width = Math.min(100, (s / budget) * 100) + "%";
    purse.classList.toggle("vx-over", over);
    purseText.textContent = s + " / " + budget + " points";
    for (const id of UNIT_TYPE_IDS) {
      const n = countOf(id);
      if (n === 0) continue;
      const chip = el(doc, "button", "vx-chip", n + "× " + UNIT_TYPES[id].name);
      chip.type = "button";
      chip.title = "Remove one";
      chip.disabled = locked;
      chip.addEventListener("click", () => removeUnit(id));
      chips.append(chip);
    }
    for (const id of ABILITY_IDS) {
      const n = ordersOf(id);
      if (n === 0) continue;
      const chip = el(doc, "button", "vx-chip vx-chip-order", n + "× " + ABILITIES[id].name);
      chip.type = "button";
      chip.title = "Remove one";
      chip.disabled = locked;
      chip.addEventListener("click", () => removeOrder(id));
      chips.append(chip);
    }
    if (chips.childElementCount === 0) chips.append(el(doc, "span", "vx-empty", "No companies yet. Pick from the left."));
    const check = validate(list(), budget);
    readyBtn.disabled = locked || !check.ok;
    readyBtn.title = check.ok ? "" : check.problems.join("; ");
    suggestBtn.disabled = locked;
    clearBtn.disabled = locked;
    doctrineSel.disabled = locked;
    doctrineSel.value = doctrine;
    doctrineBlurb.textContent = DOCTRINES[doctrine].blurb;
    if (!locked && over) flash("Over budget. Remove something or pick another doctrine.");
  };

  const refresh = (): void => {
    if (gone) return;
    screen.classList.toggle("vx-locked", locked);
    tabTroops.classList.toggle("vx-on", tab === "troops");
    tabOrders.classList.toggle("vx-on", tab === "orders");
    tabTroops.setAttribute("aria-pressed", String(tab === "troops"));
    tabOrders.setAttribute("aria-pressed", String(tab === "orders"));
    const cards = tab === "troops" ? unitCards : orderCards;
    grid.replaceChildren(...cards);
    grid.classList.toggle("vx-grid-orders", tab === "orders");
    for (let i = 0; i < unitCards.length; i++) {
      const id = UNIT_TYPE_IDS[i];
      const n = countOf(id);
      unitCounts[i].textContent = n > 0 ? "×" + n : "";
      unitCards[i].classList.toggle("vx-sel", tab === "troops" && i === selUnit);
      unitCards[i].setAttribute("aria-selected", String(i === selUnit));
      unitCards[i].classList.toggle("vx-capped", whyNotUnit(id) !== null);
    }
    for (let i = 0; i < orderCards.length; i++) {
      const id = ABILITY_IDS[i];
      const n = ordersOf(id);
      orderCounts[i].textContent = n > 0 ? "×" + n : "";
      orderPrices[i].textContent = String(abilityCost(id, doctrine));
      orderCards[i].classList.toggle("vx-sel", tab === "orders" && i === selOrder);
      orderCards[i].setAttribute("aria-selected", String(i === selOrder));
      orderCards[i].classList.toggle("vx-capped", whyNotOrder(id) !== null);
    }
    middle.classList.toggle("vx-stage-order", tab === "orders");
    if (tab === "troops") {
      stageName.textContent = UNIT_TYPES[UNIT_TYPE_IDS[selUnit]].name;
      orderCard.textContent = "";
    } else {
      const ab = ABILITIES[ABILITY_IDS[selOrder]];
      stageName.textContent = ab.name;
      orderCard.textContent = ab.blurb;
    }
    renderStats();
    renderArmy();
    fitTurntable();
  };

  // -- turntable --------------------------------------------------------------
  let scale = 8;
  let lastFitFor = "";
  /** Pick a scale that fits the slab and the figure at every angle. */
  const fitTurntable = (force = false): void => {
    const rect = turntable.getBoundingClientRect?.() ?? { width: 360, height: 360 };
    const w = Math.max(160, rect.width || 360);
    const h = Math.max(160, rect.height || 360);
    const id = UNIT_TYPE_IDS[selUnit];
    const key = id + "|" + w + "|" + h;
    if (!force && key === lastFitFor) return;
    lastFitFor = key;
    turntable.width = Math.round(w * dpr);
    turntable.height = Math.round(h * dpr);
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    const model = unitModel(id, "idle");
    const lift = SLAB_CELLS * VOXEL_WORLD;
    for (let k = 0; k < 8; k++) {
      const yaw = (k / 8) * Math.PI * 2;
      const s = modelBounds(SLAB, yaw, 1, VOXEL_WORLD, SLAB_ANCHOR);
      const u = modelBounds(model, yaw, 1);
      x0 = Math.min(x0, s.x0, u.x0); x1 = Math.max(x1, s.x1, u.x1);
      y0 = Math.min(y0, s.y0, u.y0 - lift); y1 = Math.max(y1, s.y1, u.y1 - lift);
    }
    scale = Math.min((w * 0.88) / (x1 - x0), (h * 0.84) / (y1 - y0)) * dpr;
    centreY = (h * dpr) / 2 - ((y0 + y1) / 2) * scale;
  };
  let centreY = 0;

  let yaw = ICON_YAW;
  let last = 0;
  let clock = 0;
  let raf = 0;
  const frame = (now: number): void => {
    if (gone) return;
    const dt = last ? Math.min(0.1, (now - last) / 1000) : 0;
    last = now;
    const still = reduced?.matches === true;
    if (!still) {
      yaw += dt * 0.55;
      clock += dt;
    }
    const ctx = turntable.getContext("2d");
    if (ctx && tab === "troops") {
      ctx.clearRect(0, 0, turntable.width, turntable.height);
      const cx = turntable.width / 2;
      // A soft shadow under the block.
      ctx.fillStyle = "rgba(20, 16, 10, 0.25)";
      ctx.beginPath();
      ctx.ellipse(cx, centreY + 2 * scale, 21 * scale, 10.5 * scale, 0, 0, Math.PI * 2);
      ctx.fill();
      drawModel(ctx, SLAB, yaw, scale, cx, centreY, FRIEND, VOXEL_WORLD, SLAB_ANCHOR);
      const pose = still ? "idle" : poseAt(clock);
      drawModel(ctx, unitModel(UNIT_TYPE_IDS[selUnit], pose), yaw, scale, cx, centreY - SLAB_CELLS * VOXEL_WORLD * scale, FRIEND);
    } else if (ctx) {
      ctx.clearRect(0, 0, turntable.width, turntable.height);
    }
    raf = win.requestAnimationFrame(frame);
  };

  // -- keys -------------------------------------------------------------------
  const columns = (): number => {
    const cards = tab === "troops" ? unitCards : orderCards;
    if (cards.length < 2 || typeof cards[0].getBoundingClientRect !== "function") return 4;
    const top = cards[0].getBoundingClientRect().top;
    let n = 0;
    for (const c of cards) {
      if (Math.abs(c.getBoundingClientRect().top - top) < 2) n++;
      else break;
    }
    return Math.max(1, n);
  };
  const onKey = (e: KeyboardEvent): void => {
    const t = e.target as HTMLElement | null;
    if (t && (t.tagName === "SELECT" || t.tagName === "INPUT" || t.tagName === "TEXTAREA")) return;
    const n = tab === "troops" ? UNIT_TYPE_IDS.length : ABILITY_IDS.length;
    let sel = tab === "troops" ? selUnit : selOrder;
    const cols = columns();
    let moved = true;
    switch (e.key) {
      case "ArrowLeft": sel = Math.max(0, sel - 1); break;
      case "ArrowRight": sel = Math.min(n - 1, sel + 1); break;
      case "ArrowUp": sel = sel - cols >= 0 ? sel - cols : sel; break;
      case "ArrowDown": sel = sel + cols < n ? sel + cols : sel; break;
      case "Enter":
        // Enter on a focused button is that button's own click.
        if (t && t.tagName === "BUTTON" && !t.classList.contains("vx-card")) return;
        e.preventDefault();
        add();
        return;
      case "Backspace":
      case "Delete":
        e.preventDefault();
        remove();
        return;
      default: moved = false;
    }
    if (!moved) return;
    e.preventDefault();
    if (tab === "troops") selUnit = sel;
    else selOrder = sel;
    refresh();
    (tab === "troops" ? unitCards : orderCards)[sel]?.scrollIntoView?.({ block: "nearest" });
  };
  win.addEventListener("keydown", onKey);
  const onResize = (): void => fitTurntable(true);
  win.addEventListener("resize", onResize);

  refresh();
  raf = win.requestAnimationFrame(frame);
  // Layout settles after the first paint; fit the turntable to its real size then.
  win.requestAnimationFrame(() => fitTurntable(true));
  grid.focus?.();

  return {
    setStatus(text: string) {
      status.textContent = text;
    },
    setTitle(text: string) {
      sub.textContent = text;
    },
    army: list,
    dispose() {
      if (gone) return;
      gone = true;
      win.cancelAnimationFrame(raf);
      win.removeEventListener("keydown", onKey);
      win.removeEventListener("resize", onResize);
      screen.parentNode?.removeChild(screen);
    },
  };
}
