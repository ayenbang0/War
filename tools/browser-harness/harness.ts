/**
 * The versus game against a second, headless copy of itself in the same page.
 *
 * The page runs the real app (picker, battle, result, rematch) as one player.
 * The other player is the same controller and the same VersusBattle on a
 * fake page: it picks a suggested army, presses Ready in deployment and then
 * stands its ground. The two talk over an in-memory link with a little
 * latency, so the lockstep session, the army exchange and the hash checks
 * all run for real -- only WebRTC and the signalling are left out.
 *
 *   ?seat=guest   play as the guest (default host)
 *   ?map=open-field&mode=objectives&budget=180
 */

import { startVersusApp, type VersusAppDeps } from "../../src/versus/app.ts";
import { mountPicker } from "../../src/versus/picker.ts";
import { VersusBattle } from "../../src/app/versus-battle.ts";
import { versusLobby, type LobbyMatch } from "../../src/ui/versus-lobby.ts";
import { validateVersusSetup } from "../../src/content/versus.ts";
import type { Transport, Unsubscribe, WireMessage } from "../../src/net/transport.ts";

const q = new URLSearchParams(location.search);
const LATENCY = Number(q.get("lag") ?? 40);

class Mem implements Transport {
  peer!: Mem;
  private hs = new Set<(m: WireMessage) => void>();
  private cs = new Set<() => void>();
  readonly selfId: string;
  readonly remoteId: string;
  readonly state = "open" as const;
  readonly reconnectDeadline = null;
  closed = false;
  constructor(selfId: string, remoteId: string) { this.selfId = selfId; this.remoteId = remoteId; }
  send(m: WireMessage): void {
    const p = this.peer;
    const copy = JSON.parse(JSON.stringify(m)) as WireMessage;
    setTimeout(() => { if (!p.closed) for (const h of [...p.hs]) h(copy); }, LATENCY);
  }
  onMessage(h: (m: WireMessage) => void): Unsubscribe { this.hs.add(h); return () => { this.hs.delete(h); }; }
  onClose(h: () => void): Unsubscribe { this.cs.add(h); return () => { this.cs.delete(h); }; }
  onReconnect(): Unsubscribe { return () => {}; }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const h of [...this.cs]) h();
    this.peer.close();
  }
}

const seatGuest = q.get("seat") === "guest";
const host = new Mem("a-host", "b-guest");
const guest = new Mem("b-guest", "a-host");
host.peer = guest;
guest.peer = host;
const mine = seatGuest ? guest : host;
const theirs = seatGuest ? host : guest;

const setup = validateVersusSetup({
  mapId: q.get("map") ?? "proving-ground",
  modeId: q.get("mode") ?? "rout",
  budget: Number(q.get("budget") ?? 140),
  seed: Number(q.get("seed") ?? 12345),
  round: 0,
});

/** A lobby that has already found the match. */
const instantLobby = (t: Transport): VersusAppDeps["lobby"] => (root, onMatch) => {
  let live = true;
  root.textContent = "connecting…";
  setTimeout(() => { if (live) onMatch({ transport: t, setup } as LobbyMatch); }, 50);
  return () => { live = false; };
};

// -- the human's side ---------------------------------------------------------
startVersusApp({ win: window, doc: document }, {
  lobby: (root, onMatch, opts) => (opts?.notice ? versusLobby(root, onMatch, opts) : instantLobby(mine)(root, onMatch, opts)),
  picker: mountPicker,
  battle: (env, t, s, armies, root, hooks) => new VersusBattle(env, t, s, armies, root, hooks),
});

// -- the bot's side: the same app on a page that accepts anything ------------
function fake<T = never>(): T {
  const store: Record<string, unknown> = { style: {}, children: [], hidden: false };
  return new Proxy(function () {}, {
    get(_t, k: string | symbol) {
      if (typeof k === "symbol") return undefined;
      if (k in store) return store[k];
      if (k === "classList") return { add() {}, remove() {}, toggle() {}, contains: () => false };
      if (k === "measureText") return () => ({ width: 10 });
      if (k === "then") return undefined;
      return fake();
    },
    set(_t, k: string | symbol, v) { store[k as string] = v; return true; },
    apply() { return fake(); },
  }) as unknown as T;
}

const botKeys: ((e: KeyboardEvent) => void)[] = [];
const botEls: Record<string, unknown> = {};
const botCanvas = document.createElement("canvas");
Object.defineProperty(botCanvas, "getContext", { value: () => fake() });
botEls.stage = botCanvas;
const botDoc = {
  hidden: false,
  getElementById: (id: string) => (botEls[id] ??= fake()),
  createElement: () => fake(),
  addEventListener() {},
  removeEventListener() {},
  body: fake(),
};
const botWin = {
  document: botDoc,
  crypto: window.crypto,
  devicePixelRatio: 1,
  innerWidth: 800,
  innerHeight: 600,
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  addEventListener(type: string, fn: (e: KeyboardEvent) => void) { if (type === "keydown") botKeys.push(fn); },
  removeEventListener(type: string, fn: (e: KeyboardEvent) => void) {
    const i = botKeys.indexOf(fn);
    if (type === "keydown" && i >= 0) botKeys.splice(i, 1);
  },
  requestAnimationFrame: (fn: FrameRequestCallback) => window.requestAnimationFrame(fn),
  cancelAnimationFrame: (id: number) => window.cancelAnimationFrame(id),
  setInterval: (fn: () => void, ms: number) => window.setInterval(fn, ms),
  clearInterval: (id: number) => window.clearInterval(id),
  setTimeout: (fn: () => void, ms: number) => window.setTimeout(fn, ms),
  clearTimeout: (id: number) => window.clearTimeout(id),
};
const press = (code: string): void => {
  for (const fn of [...botKeys]) fn({ code, repeat: false, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false } as KeyboardEvent);
};

startVersusApp({ win: botWin as unknown as Window, doc: botDoc as unknown as Document }, {
  lobby: instantLobby(theirs),
  picker: (opts) => {
    const t = setTimeout(() => opts.onReady(opts.initial), 600);
    return { setStatus() {}, setTitle() {}, army: () => opts.initial, dispose: () => clearTimeout(t) };
  },
  battle: (env, t, s, armies, root, hooks) => {
    const b = new VersusBattle(env, t, s, armies, root, hooks);
    // Ready in deployment after a moment; a rematch when the round is over.
    setTimeout(() => press("Enter"), 1500);
    const poll = setInterval(() => { if (b.over) { clearInterval(poll); setTimeout(() => hooks.onRematch(), 1500); } }, 500);
    return b;
  },
});

(window as unknown as { harness: unknown }).harness = { mine, theirs, setup };
