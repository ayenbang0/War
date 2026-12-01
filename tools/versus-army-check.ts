/**
 * versus-army-check: picked armies, the round, and the army exchange.
 *
 * If this fails: a player's own army either never reaches the opponent, is
 * accepted when it breaks the purse or the caps, or lands in the wrong match
 * after a rematch -- and the two peers build different worlds.
 */

import { cost, validate, MAX_SQUADS, type ArmyList } from "../src/content/army.ts";
import { UNIT_TYPES } from "../src/content/unit-types.ts";
import {
  suggestVersusArmy,
  validateVersusArmy,
  validateVersusSetup,
  VERSUS_ROUND_MAX,
} from "../src/content/versus.ts";
import { versusBattleWorld } from "../src/app/versus-battle.ts";
import { hashWorld } from "../src/sim/hash.ts";
import { sendArmy, waitForArmy } from "../src/net/session.ts";
import type { Transport, Unsubscribe, WireMessage } from "../src/net/transport.ts";

type Check = { name: string; ok: boolean; detail: string };
const checks: Check[] = [];
const add = (name: string, ok: boolean, detail = ""): void => {
  checks.push({ name, ok, detail });
};
const throws = (fn: () => unknown): string | null => {
  try {
    fn();
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
};

// -- 1. the round ---------------------------------------------------------------
{
  const base = { mapId: "proving-ground", modeId: "rout", seed: 3, budget: 140 };
  add("round defaults to 0", validateVersusSetup(base).round === 0);
  add("round 7 is kept", validateVersusSetup({ ...base, round: 7 }).round === 7);
  add("negative round refused", throws(() => validateVersusSetup({ ...base, round: -1 })) !== null);
  add("fractional round refused", throws(() => validateVersusSetup({ ...base, round: 1.5 })) !== null);
  add("string round refused", throws(() => validateVersusSetup({ ...base, round: "2" })) !== null);
  add("huge round refused", throws(() => validateVersusSetup({ ...base, round: VERSUS_ROUND_MAX + 1 })) !== null);
}

// -- 2. validateVersusArmy --------------------------------------------------------
{
  const setup = validateVersusSetup({ mapId: "open-field", modeId: "objectives", seed: 9, budget: 140 });
  const good = suggestVersusArmy(setup, "maneuver");
  const ok = validateVersusArmy(JSON.parse(JSON.stringify(good)), 140);
  add("a suggested army passes", ok.squads.length === good.squads.length && cost(ok) === cost(good), cost(ok) + " pts");
  add("the copy is frozen", Object.isFrozen(ok) && Object.isFrozen(ok.squads));
  add(
    "extra fields are dropped",
    !("evil" in validateVersusArmy({ ...good, evil: 1 }, 140)),
  );
  const over: ArmyList = { doctrine: "maneuver", squads: Array(12).fill("line"), abilities: [] };
  add("over budget refused", throws(() => validateVersusArmy(over, 30)) !== null && validate(over, 36).ok, String(throws(() => validateVersusArmy(over, 30))));
  add("unknown unit refused", throws(() => validateVersusArmy({ doctrine: "maneuver", squads: ["line", "dragon"] }, 140)) !== null);
  add("prototype key refused", throws(() => validateVersusArmy({ doctrine: "maneuver", squads: ["toString"] }, 140)) !== null);
  const capped = UNIT_TYPES.mage.maxPerArmy;
  add(
    "too many of one kind refused",
    throws(() => validateVersusArmy({ doctrine: "maneuver", squads: Array(capped + 1).fill("mage") }, 300)) !== null,
  );
  add(
    "too many of one order refused",
    throws(() => validateVersusArmy({ doctrine: "maneuver", squads: ["line"], abilities: ["smoke", "smoke", "smoke"] }, 300)) !== null,
  );
  add("unknown order refused", throws(() => validateVersusArmy({ doctrine: "maneuver", squads: ["line"], abilities: ["nuke"] }, 300)) !== null);
  add("unknown doctrine refused", throws(() => validateVersusArmy({ doctrine: "chaos", squads: ["line"] }, 300)) !== null);
  add("empty army refused", throws(() => validateVersusArmy({ doctrine: "maneuver", squads: [] }, 300)) !== null);
  add(
    "too many companies refused",
    throws(() => validateVersusArmy({ doctrine: "maneuver", squads: Array(MAX_SQUADS + 1).fill("line") }, 300)) !== null,
  );
  let junk = 0;
  const shapes: unknown[] = [null, undefined, 4, "army", [], [1, 2], { squads: "line" }, { doctrine: "maneuver" },
    { doctrine: "maneuver", squads: [1] }, { doctrine: "maneuver", squads: ["line"], abilities: "smoke" }];
  for (const s of shapes) if (throws(() => validateVersusArmy(s, 140)) !== null) junk++;
  add("junk shapes refused", junk === shapes.length, junk + "/" + shapes.length);
  // Every suggestion for every doctrine, at every purse, is legal.
  let legal = 0;
  let total = 0;
  for (const doctrine of ["aggressive", "defensive", "maneuver", "magic", "raiding", "siegecraft", "zealous", "veteran"] as const) {
    for (const budget of [60, 100, 140, 180, 300]) {
      total++;
      const s = validateVersusSetup({ mapId: "high-ground", modeId: "points", seed: 1, budget });
      if (validate(suggestVersusArmy(s, doctrine), budget).ok) legal++;
    }
  }
  add("suggestions are legal for every doctrine and purse", legal === total, legal + "/" + total);
}

// -- 3. two different armies build the same world on both peers -------------------
{
  const setup = validateVersusSetup({ mapId: "proving-ground", modeId: "rout", seed: 77, budget: 100, round: 2 });
  const small: ArmyList = { doctrine: "defensive", squads: ["line", "line", "archer"], abilities: ["shield"] };
  const armies = [suggestVersusArmy(setup, "aggressive"), small] as const;
  const a = versusBattleWorld(setup, armies);
  const b = versusBattleWorld(setup, JSON.parse(JSON.stringify(armies)));
  add("two picked armies build identical worlds", hashWorld(a.world) === hashWorld(b.world));
  const men0 = a.world.soldiersOf(0).length;
  const men1 = a.world.soldiersOf(1).length;
  const want0 = armies[0].squads.reduce((n, id) => n + UNIT_TYPES[id].soldiers, 0);
  const want1 = small.squads.reduce((n, id) => n + UNIT_TYPES[id].soldiers, 0);
  add("each player fields their own list", men0 === want0 && men1 === want1, men0 + "/" + want0 + ", " + men1 + "/" + want1);
  add(
    "an illegal list never builds a world",
    throws(() => versusBattleWorld(setup, [armies[0], { doctrine: "maneuver", squads: Array(40).fill("guard") }])) !== null,
  );
}

// -- 4. the exchange over an in-memory link ---------------------------------------
class Mem implements Transport {
  peer!: Mem;
  private hs = new Set<(m: WireMessage) => void>();
  private cs = new Set<() => void>();
  readonly selfId: string;
  readonly remoteId: string;
  state: "open" | "closed" = "open";
  readonly reconnectDeadline = null;
  constructor(selfId: string, remoteId: string) {
    this.selfId = selfId;
    this.remoteId = remoteId;
  }
  send(m: WireMessage): void {
    if (this.state === "closed") throw new Error("closed");
    const p = this.peer;
    const copy = JSON.parse(JSON.stringify(m)) as WireMessage;
    queueMicrotask(() => {
      for (const h of [...p.hs]) h(copy);
    });
  }
  onMessage(h: (m: WireMessage) => void): Unsubscribe {
    this.hs.add(h);
    return () => {
      this.hs.delete(h);
    };
  }
  onClose(h: () => void): Unsubscribe {
    this.cs.add(h);
    return () => {
      this.cs.delete(h);
    };
  }
  onReconnect(): Unsubscribe {
    return () => {};
  }
  close(): void {
    if (this.state === "closed") return;
    this.state = "closed";
    for (const t of [this, this.peer]) {
      t.state = "closed";
      for (const h of [...t.cs]) h();
    }
  }
}
const pair = (): [Mem, Mem] => {
  const a = new Mem("a", "b");
  const b = new Mem("b", "a");
  a.peer = b;
  b.peer = a;
  return [a, b];
};
const flush = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};
{
  const setup = validateVersusSetup({ mapId: "proving-ground", modeId: "rout", seed: 5, budget: 140 });
  const hostArmy = suggestVersusArmy(setup, "defensive");
  const guestArmy = suggestVersusArmy(setup, "raiding");

  // We send first; the opponent listens only after.
  {
    const [ta, tb] = pair();
    const gotB = waitForArmy(tb, 0);
    sendArmy(ta, 0, hostArmy);
    const raw = await gotB;
    add("we send first: opponent gets our list", JSON.stringify(validateVersusArmy(raw, 140).squads) === JSON.stringify(hostArmy.squads));
  }
  // The opponent sends first, while we are still picking (listening early).
  {
    const [ta, tb] = pair();
    const gotA = waitForArmy(ta, 0);
    sendArmy(tb, 0, guestArmy);
    await flush();
    sendArmy(ta, 0, hostArmy);
    const raw = await gotA;
    add("opponent sends first: we still get their list", JSON.stringify(validateVersusArmy(raw, 140).squads) === JSON.stringify(guestArmy.squads));
  }
  // A list for another round (the last match's, or the next) is never taken.
  {
    const [ta, tb] = pair();
    let got: unknown = null;
    void waitForArmy(ta, 1).then((raw) => {
      got = raw;
    });
    sendArmy(tb, 0, guestArmy);
    sendArmy(tb, 2, guestArmy);
    await flush();
    add("other rounds' lists are ignored", got === null);
    sendArmy(tb, 1, hostArmy);
    await flush();
    add("this round's list is taken", got !== null && JSON.stringify((got as ArmyList).squads) === JSON.stringify(hostArmy.squads));
  }
  // Next round listened for during the battle, before the opponent's rematch pick.
  {
    const [ta, tb] = pair();
    const next = waitForArmy(ta, 1);
    await flush();
    sendArmy(tb, 1, guestArmy);
    const raw = await next;
    add("next round's list listened for early is kept", raw !== null);
  }
  // The opponent leaves while we wait.
  {
    const [ta, tb] = pair();
    const waiting = waitForArmy(ta, 0);
    tb.close();
    const outcome = await waiting.then(() => "resolved", () => "rejected");
    add("opponent leaving ends the wait", outcome === "rejected");
  }
}

let failed = 0;
for (const c of checks) {
  if (!c.ok) failed++;
  console.log((c.ok ? "  ok   " : "  FAIL ") + c.name + (c.detail ? "  (" + c.detail + ")" : ""));
}
console.log("versus-army-check: " + (checks.length - failed) + "/" + checks.length + " passed");
if (failed > 0) process.exit(1);
