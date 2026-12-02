/**
 * versus-app-check: two versus controllers against each other, headless.
 *
 * If this fails: the flow between the lobby, the army picker and the battle
 * breaks -- an army is lost, a battle opens with the two sides' lists in
 * different seats on the two machines, or a rematch lands the peers in
 * different rounds (the old epoch drift).
 *
 * The lobby, picker and battle are stand-ins (the controller takes them as
 * deps); the transport is an in-memory pair; everything else is the real
 * controller in src/versus/app.ts.
 */

import { startVersusApp, type VersusAppDeps, type VersusBattleLike } from "../src/versus/app.ts";
import { practiceBotArmy } from "../src/versus/practice.ts";
import type { PickerOptions } from "../src/versus/picker.ts";
import type { LobbyMatch, LobbyOptions } from "../src/ui/versus-lobby.ts";
import type { VersusBattleHooks } from "../src/app/versus-battle.ts";
import type { ArmyList } from "../src/content/army.ts";
import { validateVersusSetup, type VersusSetup } from "../src/content/versus.ts";
import type { Transport, Unsubscribe, WireMessage } from "../src/net/transport.ts";
import { sendArmy } from "../src/net/session.ts";
// -- a page that accepts anything ---------------------------------------------
function fake<T = never>(): T {
  const store: Record<string, unknown> = { style: {}, children: [] };
  return new Proxy(function () {}, {
    get(_t, k: string) {
      if (k in store) return store[k];
      if (k === "classList") return { add() {}, remove() {}, toggle() {}, contains: () => false };
      return fake();
    },
    set(_t, k: string, v) {
      store[k] = v;
      return true;
    },
    apply() {
      return fake();
    },
  }) as unknown as T;
}
// The canvas check in the controller is `instanceof HTMLCanvasElement`; a fake is a function.
(globalThis as unknown as { HTMLCanvasElement: unknown }).HTMLCanvasElement = Function;
// The settings gear mounts on the global document; a fake accepts the mount.
(globalThis as unknown as { document: unknown }).document = { createElement: () => fake(), addEventListener() {} };
const makePage = () => {
  const els: Record<string, unknown> = {};
  const doc = {
    getElementById: (id: string) => (els[id] ??= fake()),
    createElement: () => fake(),
    body: fake(),
  };
  const win = {
    document: doc,
    crypto: globalThis.crypto,
    addEventListener() {},
    removeEventListener() {},
    requestAnimationFrame: () => 0,
    cancelAnimationFrame() {},
  };
  return { win: win as unknown as Window, doc: doc as unknown as Document };
};

// -- in-memory link ------------------------------------------------------------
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
      if (p.state === "closed") return;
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
    for (const t of [this, this.peer]) t.state = "closed";
    for (const t of [this, this.peer]) for (const h of [...t.cs]) h();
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
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

// -- one player: the controller with stand-in screens -----------------------
type FakeBattle = VersusBattleLike & {
  setup: VersusSetup;
  armies: readonly [ArmyList, ArmyList];
  hooks: VersusBattleHooks;
  notes: string[];
  disposed: boolean | "kept";
  over: boolean;
};
type Player = {
  lobbies: { onMatch: (m: LobbyMatch) => void; opts: LobbyOptions; disposed: boolean }[];
  pickers: { opts: PickerOptions; status: string; title: string; disposed: boolean }[];
  battles: FakeBattle[];
  dispose: () => void;
};
const player = (): Player => {
  const p: Player = { lobbies: [], pickers: [], battles: [], dispose: () => {} };
  const deps: VersusAppDeps = {
    lobby: (_root, onMatch, opts = {}) => {
      const rec = { onMatch, opts, disposed: false };
      p.lobbies.push(rec);
      return () => {
        rec.disposed = true;
      };
    },
    picker: (opts) => {
      const rec = { opts, status: "", title: opts.title, disposed: false };
      p.pickers.push(rec);
      return {
        setStatus: (t: string) => {
          rec.status = t;
        },
        setTitle: (t: string) => {
          rec.title = t;
        },
        army: () => opts.initial,
        dispose: () => {
          rec.disposed = true;
        },
      };
    },
    battle: (_env, _t, setup, armies, _root, hooks) => {
      const b: FakeBattle = {
        setup, armies, hooks, notes: [], disposed: false, over: false,
        start() {},
        dispose(keep?: boolean) {
          b.disposed = keep ? "kept" : true;
        },
        setResultNote(text: string) {
          b.notes.push(text);
        },
      };
      p.battles.push(b);
      return b;
    },
  };
  p.dispose = startVersusApp(makePage(), deps);
  return p;
};
const lastPicker = (p: Player) => p.pickers[p.pickers.length - 1];
const lastBattle = (p: Player) => p.battles[p.battles.length - 1];
const lastLobby = (p: Player) => p.lobbies[p.lobbies.length - 1];

type Check = { name: string; ok: boolean; detail: string };
const checks: Check[] = [];
const add = (name: string, ok: boolean, detail = ""): void => {
  checks.push({ name, ok, detail });
};
const same = (x: unknown, y: unknown): boolean => JSON.stringify(x) === JSON.stringify(y);

const armyA: ArmyList = { doctrine: "aggressive", squads: ["line", "line", "horse", "archer"], abilities: ["charge"] };
const armyB: ArmyList = { doctrine: "defensive", squads: ["line", "pike", "crossbow"], abilities: ["shield"] };
const armyA2: ArmyList = { doctrine: "maneuver", squads: ["scout", "skirmisher", "line"], abilities: [] };
const armyB2: ArmyList = { doctrine: "magic", squads: ["mage", "line", "line"], abilities: ["levy"] };

// -- a full session: match, both rematch orders, a leave ----------------------
{
  const host = player();
  const guest = player();
  add("both open on the lobby, the first one joining a shared link", host.lobbies.length === 1 && lastLobby(host).opts.autoJoin === true);
  const [ta, tb] = pair();
  const setup0 = validateVersusSetup({ mapId: "proving-ground", modeId: "rout", seed: 11, budget: 100 });
  lastLobby(host).onMatch({ transport: ta, setup: setup0 });
  lastLobby(guest).onMatch({ transport: tb, setup: setup0 });
  add("a match opens the picker on both", host.pickers.length === 1 && guest.pickers.length === 1);
  add("the picker gets the purse", lastPicker(host).opts.budget === 100);

  // Guest picks first; host second.
  lastPicker(guest).opts.onReady(armyB);
  await flush();
  add("no battle until both have picked", host.battles.length === 0 && guest.battles.length === 0);
  add("the guest is told it waits for the opponent", /opponent/i.test(lastPicker(guest).status), lastPicker(guest).status);
  lastPicker(host).opts.onReady(armyA);
  await flush();
  const h0 = lastBattle(host);
  const g0 = lastBattle(guest);
  add("both battles open once both armies are in", !!h0 && !!g0);
  add("round 0: host's army is player 0 on both machines", same(h0.armies, [armyA, armyB]) && same(g0.armies, [armyA, armyB]));
  add("round 0: same setup on both", same(h0.setup, g0.setup) && h0.setup.round === 0);
  add("the picker is gone once the battle opens", lastPicker(host).disposed && lastPicker(guest).disposed);

  // Rematch, guest first: picks before the host has even pressed Rematch.
  h0.over = true;
  g0.over = true;
  g0.hooks.onRematch();
  add("guest rematch keeps the link", g0.disposed === "kept");
  add("guest is back on the picker, waiting for the host", guest.pickers.length === 2 && /host/i.test(lastPicker(guest).title), lastPicker(guest).title);
  add("the rematch starts from the guest's last army", same(lastPicker(guest).opts.initial, armyB));
  lastPicker(guest).opts.onReady(armyB2);
  await flush();
  add("host hears the guest wants a rematch", h0.notes.some((n) => /rematch/i.test(n)), h0.notes.join(" | "));
  h0.hooks.onRematch();
  await flush();
  add("guest learns the ground when the host's setup arrives", !/waiting for the host/i.test(lastPicker(guest).title), lastPicker(guest).title);
  add("no battle until the host picks too", host.battles.length === 1 && guest.battles.length === 1);
  lastPicker(host).opts.onReady(armyA2);
  await flush();
  const h1 = lastBattle(host);
  const g1 = lastBattle(guest);
  add("round 1 battles open on both", host.battles.length === 2 && guest.battles.length === 2);
  add("round 1: both in round 1 with the same fresh seed", h1.setup.round === 1 && same(h1.setup, g1.setup) && h1.setup.seed !== setup0.seed);
  add("round 1: each side's new army, same seats", same(h1.armies, [armyA2, armyB2]) && same(g1.armies, [armyA2, armyB2]));

  // Rematch, host first.
  h1.over = true;
  g1.over = true;
  h1.hooks.onRematch();
  await flush();
  add("guest hears the host wants a rematch", g1.notes.some((n) => /rematch/i.test(n)), g1.notes.join(" | "));
  add("guest stays on the result until it presses Rematch", guest.pickers.length === 2);
  lastPicker(host).opts.onReady(armyA);
  await flush();
  g1.hooks.onRematch();
  add("guest's picker knows the ground at once", !/waiting for the host/i.test(lastPicker(guest).title), lastPicker(guest).title);
  lastPicker(guest).opts.onReady(armyB);
  await flush();
  const h2 = lastBattle(host);
  const g2 = lastBattle(guest);
  add("round 2 battles open on both", host.battles.length === 3 && guest.battles.length === 3);
  add("round 2: same setup, round 2", h2.setup.round === 2 && same(h2.setup, g2.setup));
  add("round 2: right armies", same(h2.armies, [armyA, armyB]) && same(g2.armies, [armyA, armyB]));

  // The opponent leaves while we pick.
  h2.over = true;
  g2.over = true;
  h2.hooks.onRematch();
  await flush();
  g2.hooks.onRematch();
  lastPicker(guest).opts.onLeave();
  await flush();
  add("leaving from the picker returns that player to the lobby", guest.lobbies.length === 2 && lastLobby(guest).opts.autoJoin === false);
  add("the other player is told the opponent left", host.lobbies.length === 2 && /left/i.test(lastLobby(host).opts.notice ?? ""), lastLobby(host).opts.notice);
  add("the link is closed", ta.state === "closed" && tb.state === "closed");
}

// -- an illegal army from the other side is refused ------------------------------
{
  const host = player();
  const guest = player();
  const [ta, tb] = pair();
  const setup = validateVersusSetup({ mapId: "open-field", modeId: "points", seed: 4, budget: 60 });
  lastLobby(host).onMatch({ transport: ta, setup });
  lastLobby(guest).onMatch({ transport: tb, setup });
  // Our own picker never sends an illegal list: it is refused before it leaves.
  const before = guest.pickers.length;
  lastPicker(guest).opts.onReady({ doctrine: "maneuver", squads: Array(12).fill("guard") });
  await flush();
  add("an illegal list of our own is never sent", guest.pickers.length === before + 1 && /rules/i.test(lastPicker(guest).status), lastPicker(guest).status);
  add("...and the opponent waits on", host.battles.length === 0 && host.lobbies.length === 1);
  // A hand-edited client sending far more than the purse, straight onto the wire.
  lastPicker(host).opts.onReady(armyA);
  sendArmy(tb, 0, { doctrine: "maneuver", squads: Array(12).fill("guard") });
  await flush();
  add("an illegal army from the other side never opens a battle", host.battles.length === 0);
  add("the player is told why", /rules/i.test(lastLobby(host).opts.notice ?? ""), lastLobby(host).opts.notice);
  add("the other side is told the match ended", /left/i.test(lastLobby(guest).opts.notice ?? ""), lastLobby(guest).opts.notice);
}

// -- leaving mid-battle and the opponent leaving on the result --------------------
{
  const host = player();
  const guest = player();
  const [ta, tb] = pair();
  const setup = validateVersusSetup({ mapId: "high-ground", modeId: "objectives", seed: 8, budget: 140 });
  lastLobby(host).onMatch({ transport: ta, setup });
  lastLobby(guest).onMatch({ transport: tb, setup });
  lastPicker(host).opts.onReady(armyA);
  lastPicker(guest).opts.onReady(armyB);
  await flush();
  const h = lastBattle(host);
  const g = lastBattle(guest);
  h.over = true;
  g.over = true;
  tb.close();
  await flush();
  add("the opponent leaving on the result screen is shown there", h.notes.some((n) => /left/i.test(n)), h.notes.join(" | "));
  h.hooks.onRematch();
  add("rematch after the opponent left goes to the lobby", host.lobbies.length === 2 && /left/i.test(lastLobby(host).opts.notice ?? ""));
  void g;
}

// -- practice: the lobby offers it, the bot answers, leaving is clean ---------
{
  // The lobby offers practice only when the controller passes onPractice; a
  // harness standing the lobby in headless passes nothing and hides the key.
  const solo = player();
  add("the lobby offers practice", typeof lastLobby(solo).opts.onPractice === "function");
  const setup = validateVersusSetup({ mapId: "proving-ground", modeId: "rout", seed: 11, budget: 100 });
  lastLobby(solo).opts.onPractice?.({ setup, difficulty: "sergeant" });
  add("practice opens the picker on the purse", solo.pickers.length === 1 && lastPicker(solo).opts.budget === 100);
  lastPicker(solo).opts.onReady(armyA);
  await flush();
  // The bot answers immediately, so the battle opens with our list as player
  // 0 (the human is always the host) and the machine's deterministic list.
  const b0 = lastBattle(solo);
  const want = practiceBotArmy(setup);
  add("the machine commander answers and the battle opens",
    solo.battles.length === 1 && !!b0 && same(b0.armies, [armyA, want]), JSON.stringify(b0?.armies));
  b0.over = true;
  b0.hooks.onRematch();
  await flush();
  // The host's rematch sends a new setup over the same bot link; the bot
  // handles it and the next picker opens at round 1.
  add("practice rematch re-picks at round 1", solo.pickers.length === 2, solo.pickers.length + " pickers");
  lastPicker(solo).opts.onReady(armyA2);
  await flush();
  const b1 = lastBattle(solo);
  add("practice round 1 opens with fresh armies",
    solo.battles.length === 2 && !!b1 && b1.setup.round === 1 && same(b1.armies, [armyA2, practiceBotArmy(b1.setup)]));
  b1.over = true;
  solo.dispose();
  await flush();
  add("practice dispose ends the battle", b1.disposed === true);
}

let failed = 0;
for (const c of checks) {
  if (!c.ok) failed++;
  console.log((c.ok ? "  ok   " : "  FAIL ") + c.name + (c.detail ? "  (" + c.detail + ")" : ""));
}
console.log("versus-app-check: " + (checks.length - failed) + "/" + checks.length + " passed");
if (failed > 0) process.exit(1);
