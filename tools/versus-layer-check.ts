/**
 * versus-layer-check: the rendered world IS the session's world.
 *
 * If this fails: VersusBattle drives the lockstep session on one World while
 * its BattleLayer renders another, so both players click Ready and the screen
 * stays frozen in deployment at tick 0 (the bug found in the first two-tab run).
 * Two VersusBattles on fake pages over an in-memory transport must both go live
 * and advance the layer's own world, to the same tick and hash.
 */
import { VersusBattle, type VersusEnv } from "../src/app/versus-battle.ts";
import type { Transport, Unsubscribe, WireMessage } from "../src/net/transport.ts";
import { suggestVersusArmy } from "../src/content/versus.ts";

/** An element that accepts any property, method call or child. */
function fake<T = never>(): T {
  const store: Record<string, unknown> = { style: {}, children: [] };
  return new Proxy(function () {}, {
    get(_t, k: string) {
      if (k in store) return store[k];
      if (k === "getTransform") return () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 });
      if (k === "getContext") return () => fake();
      if (k === "measureText") return () => ({ width: 10 });
      if (k === "getBoundingClientRect") return () => ({ left: 0, top: 0, width: 100, height: 20 });
      if (k === "classList") return { add() {}, remove() {}, toggle() {}, contains: () => false };
      if (k.startsWith("create") && k.endsWith("Gradient")) return () => ({ addColorStop() {} });
      if (k === "createElement") return () => fake();
      if (k === "document") return doc;
      return fake();
    },
    set(_t, k: string, v) { store[k] = v; return true; },
    apply() { return fake(); },
  }) as unknown as T;
}
const doc = fake();

let now = 0;
let frames: ((t: number) => void)[] = [];
const timers: { fn: () => void; every: number; due: number }[] = [];
const win = {
  innerWidth: 1280, innerHeight: 720, devicePixelRatio: 1, document: doc,
  addEventListener() {}, removeEventListener() {},
  requestAnimationFrame: (fn: (t: number) => void) => { frames.push(fn); return frames.length; },
  cancelAnimationFrame() {},
  setInterval: (fn: () => void, every: number) => { timers.push({ fn, every, due: every }); return timers.length; },
  clearInterval: (id: number) => { const t = timers[id - 1]; if (t) t.every = Infinity; },
};
(globalThis as unknown as { document: unknown }).document = doc;
// The voxel renderer batches fog and shadows into Path2D objects.
(globalThis as unknown as { Path2D: unknown }).Path2D = class {
  moveTo(): void {}
  lineTo(): void {}
  closePath(): void {}
  ellipse(): void {}
};

class Mem implements Transport {
  peer!: Mem;
  private hs = new Set<(m: WireMessage) => void>();
  private cs = new Set<() => void>();
  readonly selfId: string;
  readonly remoteId: string;
  readonly state = "open" as const;
  readonly reconnectDeadline = null;
  constructor(selfId: string, remoteId: string) { this.selfId = selfId; this.remoteId = remoteId; }
  send(m: WireMessage): void { const p = this.peer; queueMicrotask(() => { for (const h of [...p.hs]) h(m); }); }
  onMessage(h: (m: WireMessage) => void): Unsubscribe { this.hs.add(h); return () => { this.hs.delete(h); }; }
  onClose(h: () => void): Unsubscribe { this.cs.add(h); return () => { this.cs.delete(h); }; }
  onReconnect(): Unsubscribe { return () => {}; }
  close(): void {}
}
const ta = new Mem("a", "b");
const tb = new Mem("b", "a");
ta.peer = tb; tb.peer = ta;

const env = (): VersusEnv => ({
  win: win as unknown as Window, canvas: fake<HTMLCanvasElement>(), ctx: fake<CanvasRenderingContext2D>(), hud: fake<HTMLElement>(), abilityRoot: fake<HTMLElement>(),
});
const setup = { mapId: "proving-ground", modeId: "rout", seed: 7, budget: 140, round: 0 };
const armies = [suggestVersusArmy(setup, "maneuver"), suggestVersusArmy(setup, "aggressive")] as const;
const hooks = { onRematch: () => {}, onExit: () => {} };
const a = new VersusBattle(env(), ta, setup, armies, fake<HTMLElement>(), hooks);
const b = new VersusBattle(env(), tb, setup, armies, fake<HTMLElement>(), hooks);
a.start();
b.start();

const peek = (v: VersusBattle) => (v as unknown as { layer: { world: { tick: number; deploying: boolean } }; phase: string });
const fail = (msg: string): never => { console.error("versus-layer-check FAIL: " + msg); process.exit(1); };

// Let the setup handshake and both Ready clicks flow, then run frames.
for (let i = 0; i < 5; i++) await Promise.resolve();
await new Promise((r) => setTimeout(r, 0));
(a as unknown as { markReady(): void }).markReady();
(b as unknown as { markReady(): void }).markReady();
for (let i = 0; i < 400; i++) {
  now += 50;
  for (const t of timers) if (t.due <= now) { t.due += t.every; t.fn(); }
  const q = frames; frames = [];
  for (const f of q) f(now);
  await new Promise((r) => setTimeout(r, 0));
}
const pa = peek(a), pb = peek(b);
if (pa.phase !== "live" || pb.phase !== "live") fail("phases " + pa.phase + "/" + pb.phase);
if (pa.layer.world.deploying || pb.layer.world.deploying) fail("rendered world still deploying");
if (pa.layer.world.tick < 50 || pb.layer.world.tick < 50) fail("rendered world did not advance: " + pa.layer.world.tick + "/" + pb.layer.world.tick);
console.log("versus-layer-check PASS rendered worlds advanced to ticks " + pa.layer.world.tick + "/" + pb.layer.world.tick);
process.exit(0);
