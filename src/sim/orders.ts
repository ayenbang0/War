/**
 * Orders are the only way anything mutates the world from outside the sim.
 *
 * They are plain serializable data stamped with the tick they take effect on,
 * which is what makes three things possible at once: recorded replays, headless
 * regression tests, and (Phase 10) lockstep netplay where both peers apply an
 * identical order stream. Nothing in render/ or input/ may touch world state
 * directly -- it emits an Order instead.
 *
 * The six bodies map one-to-one onto the six pen gestures in spec section 5.2.
 * The recognizer in input/gestures.ts produces exactly these and nothing else,
 * so the gesture vocabulary and the simulation's command vocabulary cannot
 * drift apart.
 */

import type { FormationShape } from "./formations.ts";
import type { AbilityId } from "../content/abilities.ts";

/**
 * Where group tokens live. A token names a company that has been ordered into
 * existence but whose order has not applied yet, so the pen can select it and
 * give it orders before the sim has assigned it a real group id.
 *
 * Tokens are negative and far below every other handle: loose-soldier handles
 * are -(soldier + 1), so they sit in [-capacity, -1], and group ids and the
 * "no company" squad (-1, used by ground-targeted abilities) are above that.
 * A new token must be strictly smaller than every token its player has used
 * before -- the commander keeps a per-player decreasing counter -- so two
 * tokens from one player never collide, and tokens from different players
 * never meet because every order is stamped with its player.
 */
export const GROUP_TOKEN_BASE = -1000000;

/** True for a squad handle that is a group token rather than a real id. */
export function isGroupToken(squad: number): boolean {
  return squad <= GROUP_TOKEN_BASE;
}
export type OrderBody =
  /** Walk the route. Paths are world-space [x0, y0, x1, y1, ...]. */
  | { kind: "move"; squad: number; path: readonly number[] }
  /** Close on an enemy squad and engage it. */
  | { kind: "attack"; squad: number; target: number; path: readonly number[] }
  /** Occupy an area and stand: no pursuit beyond radius. */
  | { kind: "hold"; squad: number; x: number; y: number; radius: number }
  /** Re-form into a different shape in place. */
  | { kind: "formation"; squad: number; shape: FormationShape }
  /** Disengage and fall back along the route. */
  | { kind: "retreat"; squad: number; path: readonly number[] }
  /** Walk the circuit forever, reversing at the ends of an open route. */
  | { kind: "patrol"; squad: number; path: readonly number[] }
  /** Stand down, close ranks, regain morale and hit points. */
  | { kind: "recover"; squad: number }
  /** Lie in wait: hold fire, keep still, and strike whoever walks into it. */
  | { kind: "ambush"; squad: number }
  /** Advance the route, wait to be seen, then withdraw the way you came. */
  | { kind: "feint"; squad: number; path: readonly number[] }
  /**
   * Spend a commander's ability on a patch of ground.
   *
   * `squad` is the company it attaches to for the ones that need one (a charge
   * is given TO somebody), or -1 for the ones that simply land somewhere.
   */
  | { kind: "ability"; squad: number; ability: AbilityId; x: number; y: number }
  /**
   * Set a company down with its centre on (x, y), keeping its shape.
   *
   * A SETUP order: it means something only while the board is being set out
   * (World.deploying), and is dropped once the battle has begun -- picking men
   * up and putting them down mid-battle would be teleporting. It exists so the
   * deployment drag goes through the order stream like everything else (audit
   * PC-05), rather than the frame loop writing soldier positions directly,
   * which no replay or lockstep peer could ever reproduce.
   */
  | { kind: "place"; squad: number; x: number; y: number }
  /**
   * K10: swing the gates of the walls this player holds, open or shut. No
   * squad: a gate is the garrison's, not a company's. Refused for a player
   * who does not hold the walls; a gate with anyone standing in it does not
   * shut (World.applyGates, docs/PROVISIONAL.md K10.1). Not a gesture -- the
   * pen vocabulary stays as it is -- but a key, named on the HUD (K10.15).
   */
  | { kind: "gates"; open: boolean }
  /**
   * Form a company from the listed soldiers, and bind it to `token` for
   * this player. Later orders from the same player may name the token as
   * their squad -- even in the same tick, since the queue applies orders in
   * (tick, player, seq) order and the group order is always issued first.
   * An order naming an unknown token (never issued, or issued for men who
   * were all dead or never yours) is ignored: a documented no-op. It cannot
   * desync, because both peers ignore the same order the same way.
   */
  | { kind: "group"; men: number[]; token: number };

export type OrderKind = OrderBody["kind"];

export const ORDER_KINDS: readonly OrderKind[] = [
  "move", "attack", "hold", "formation", "retreat", "patrol", "recover",
  "ambush", "feint", "ability", "place", "gates", "group",
];

/**
 * Orders that arrange the board rather than command a battle. They are the
 * only ones the world applies while deploying; see World.step. "group" is
 * one of them: drawing a loop while setting out raises the company at once,
 * so its dressing and placing orders -- stamped for the same held tick --
 * resolve against a company that already exists.
 */
export const SETUP_ORDER_KINDS: readonly OrderKind[] = ["place", "formation", "group"];

export type Order = OrderBody & {
  /** Tick at which this order takes effect. */
  readonly tick: number;
  /** Issuing player. */
  readonly player: number;
  /** Per-player monotonic counter, breaks ties deterministically. */
  readonly seq: number;
};

/**
 * Holds orders until their tick arrives.
 *
 * Ordering is (tick, player, seq) -- never insertion order and never the order
 * they arrived over a network, both of which vary between peers.
 */
export class OrderQueue {
  private pending: Order[] = [];
  private seqByPlayer = new Map<number, number>();

  /** Stamp and enqueue an order for tick. Returns the stamped order. */
  issue(body: OrderBody, player: number, tick: number): Order {
    const seq = (this.seqByPlayer.get(player) ?? 0) + 1;
    this.seqByPlayer.set(player, seq);
    const order: Order = { ...body, tick, player, seq };
    this.pending.push(order);
    return order;
  }

  /** Re-enqueue an already-stamped order. Used when replaying a recorded log. */
  push(order: Order): void {
    this.pending.push(order);
  }

  /** Remove and return every order due at or before tick, in canonical order. */
  drain(tick: number): Order[] {
    if (this.pending.length === 0) return [];
    const due: Order[] = [];
    const rest: Order[] = [];
    for (const o of this.pending) {
      if (o.tick <= tick) due.push(o);
      else rest.push(o);
    }
    this.pending = rest;
    due.sort((a, b) => a.tick - b.tick || a.player - b.player || a.seq - b.seq);
    return due;
  }

  /**
   * Remove and return only the due orders of the given kinds, in canonical
   * order, leaving every other order queued. Deployment uses this: setup
   * orders apply while the clock is held at tick 0, and anything else (a
   * march order a peer stamped for tick 0) waits for the battle as before.
   */
  drainKinds(tick: number, kinds: readonly OrderKind[]): Order[] {
    if (this.pending.length === 0) return [];
    const due: Order[] = [];
    const rest: Order[] = [];
    for (const o of this.pending) {
      if (o.tick <= tick && kinds.includes(o.kind)) due.push(o);
      else rest.push(o);
    }
    this.pending = rest;
    due.sort((a, b) => a.tick - b.tick || a.player - b.player || a.seq - b.seq);
    return due;
  }

  get size(): number {
    return this.pending.length;
  }
}
