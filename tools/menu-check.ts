/**
 * menu-check: the menu's headless contract.
 *
 * If this fails: the practice screen builds a match the battle cannot run
 * (a bad purse or delay desyncs the lockstep before the first tick), the
 * remembered choices crash the screen on load, or the diorama's march loop
 * stalls (both armies pile at the centre and never reset).
 */
import {
  PRACTICE_CHOICE_DEFAULT,
  PRACTICE_KEY,
  buildPracticeMatch,
  loadPracticeChoice,
  parsePracticeChoice,
  savePracticeChoice,
  type PracticeChoice,
} from "../src/ui/menu-practice.ts";
import {
  MENU_CLASH_TICKS,
  MENU_MARCH_TICKS,
  MENU_MAX_BURSTS,
  MENU_ROUT_TICKS,
  MENU_SOLDIERS_PER_SIDE,
  createMenuScene,
  menuRandom,
  stepMenuScene,
} from "../src/ui/menu-scene.ts";
import { VERSUS_INPUT_DELAY_MIN } from "../src/content/versus.ts";

type Check = { name: string; ok: boolean; detail: string };
const checks: Check[] = [];
function add(name: string, ok: boolean, detail = ""): void {
  checks.push({ name, ok, detail });
}

// -- an in-memory stand-in for localStorage ----------------------------------
function memStore(initial: Record<string, string> = {}): {
  getItem(k: string): string | null;
  setItem(k: string, v: string): void;
} {
  const data: Record<string, string> = { ...initial };
  return {
    getItem: (k) => (k in data ? data[k] : null),
    setItem: (k, v) => {
      data[k] = v;
    },
  };
}

// -- practice choices ----------------------------------------------------------
// If this fails: garbage in localStorage (or a renamed map id) breaks the
// practice screen instead of falling back to a legal choice.
{
  const d = parsePracticeChoice(undefined);
  add("parse defaults on missing", JSON.stringify(d) === JSON.stringify(PRACTICE_CHOICE_DEFAULT), JSON.stringify(d));
  const g = parsePracticeChoice({ mapId: "nope", modeId: 3, budget: 10, difficulty: "god" });
  add("parse fixes every bad field", JSON.stringify(g) === JSON.stringify(PRACTICE_CHOICE_DEFAULT), JSON.stringify(g));
  const good: PracticeChoice = { mapId: "high-ground", modeId: "points", budget: 180, difficulty: "marshal" };
  add("parse keeps a legal choice", JSON.stringify(parsePracticeChoice(good)) === JSON.stringify(good));
  const badBudget = parsePracticeChoice({ ...good, budget: 999 });
  add("parse clamps an illegal purse", badBudget.budget === PRACTICE_CHOICE_DEFAULT.budget, String(badBudget.budget));
}

// If this fails: the remembered screen (or a hand-edited value) never
// survives a reload, or malformed JSON throws instead of resetting.
{
  const store = memStore();
  add("load defaults when empty", loadPracticeChoice(store).difficulty === PRACTICE_CHOICE_DEFAULT.difficulty);
  const choice: PracticeChoice = { mapId: "open-field", modeId: "rout", budget: 100, difficulty: "levy" };
  savePracticeChoice(choice, store);
  add("save/load round-trips", JSON.stringify(loadPracticeChoice(store)) === JSON.stringify(choice));
  add("save uses the war.practice key", (store.getItem(PRACTICE_KEY) ?? "").includes("open-field"));
  const rotten = memStore({ [PRACTICE_KEY]: "{oops" });
  add("load survives malformed JSON", loadPracticeChoice(rotten).mapId === PRACTICE_CHOICE_DEFAULT.mapId);
}

// If this fails: Start hands the battle a setup it rejects (or a delay the
// lockstep never agreed on, since the opponent is local).
{
  const m = buildPracticeMatch(
    { mapId: "proving-ground", modeId: "rout", budget: 140, difficulty: "sergeant" },
    42,
  );
  add("practice match keeps the difficulty", m.difficulty === "sergeant");
  add("practice match is a legal setup", m.setup.seed === 42 && m.setup.round === 0, JSON.stringify(m.setup));
  add(
    "practice delay is the smallest legal one",
    m.setup.inputDelay === VERSUS_INPUT_DELAY_MIN,
    String(m.setup.inputDelay),
  );
  let threw = false;
  try {
    buildPracticeMatch({ mapId: "proving-ground", modeId: "rout", budget: 140, difficulty: "sergeant" }, -1);
  } catch {
    threw = true;
  }
  add("practice match rejects a bad seed", threw);
}

// -- the diorama's march loop ---------------------------------------------------
// If this fails: the backdrop's two armies never meet, never fight, or never
// reset — the menu shows a frozen or piled-up field.
{
  const a = menuRandom(7);
  const b = menuRandom(7);
  add("menu rng is seeded", a() === b() && a() === b());
  const s1 = createMenuScene(99);
  const s2 = createMenuScene(99);
  add(
    "tableau is deterministic",
    JSON.stringify(s1.soldiers) === JSON.stringify(s2.soldiers),
  );
  add(
    "two even lines, starting on the field with the centre unmet",
    s1.soldiers.length === MENU_SOLDIERS_PER_SIDE * 2 &&
      s1.soldiers.every((m) => m.u >= 0.15 && m.u < 0.35 && (m.side === 0 || m.side === 1)),
    String(s1.soldiers.length),
  );
  const r = menuRandom(1);
  for (let i = 0; i < MENU_MARCH_TICKS; i++) stepMenuScene(s1, r);
  add("march reaches the clash", s1.phase === "clash", s1.phase);
  const clashU = s1.soldiers.map((m) => m.u);
  for (let i = 0; i < MENU_CLASH_TICKS; i++) stepMenuScene(s1, r);
  add("clash grinds in place", s1.phase === "rout" && s1.soldiers.every((m, i) => Math.abs(m.u - clashU[i]) < 0.2), s1.phase);
  add("clash throws bounded sparks", s1.bursts.length <= MENU_MAX_BURSTS, String(s1.bursts.length));
  const winner = s1.winner;
  for (let i = 0; i < MENU_ROUT_TICKS; i++) stepMenuScene(s1, r);
  add("rout resets the lines and alternates the winner", s1.phase === "march" && s1.winner !== winner, s1.phase);
  add("reset lines start home", s1.soldiers.every((m) => m.u >= 0.15 && m.u < 0.35), String(Math.max(...s1.soldiers.map((m) => m.u))));
}

let failed = 0;
for (const c of checks) {
  if (!c.ok) {
    failed++;
    console.error("FAIL " + c.name + (c.detail ? ": " + c.detail : ""));
  }
}
console.log("menu-check: " + (checks.length - failed) + "/" + checks.length + " passed");
if (failed > 0) process.exit(1);
