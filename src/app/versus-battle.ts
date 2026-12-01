/**
 * The versus battle: deployment handshake into lockstep, over a Transport.
 *
 * Both peers build the identical World from the agreed VersusSetup, then:
 *   1. deploy -- pen strokes stage setup orders in a DeploymentSession. The
 *      orders are invisible to the shared world (it never steps here) and the
 *      player sees their own placements as ghosts drawn over the map;
 *   2. live -- DeploymentSession.start() applies both peers' lists in one
 *      canonical order and returns the LockstepSession, which drives the sim
 *      at 20 Hz. Pen orders go through the commander's session hook: issued
 *      with a delay and broadcast, never applied locally outside the session;
 *   3. over -- a result screen (or opponent-left, or desync), and rematch.
 *
 * The layer is the story BattleLayer, parameterised: this file only owns the
 * session side (the BattleNet) and the versus DOM around it.
 */

import { BattleLayer, type BattleNet } from "./battle-layer.ts";
import { battleWorld, type BattleConfig } from "./battle-config.ts";
import type { World } from "../sim/world.ts";
import type { FieldedSquad } from "../sim/layers.ts";
import { COMMANDERS } from "../content/commanders.ts";
import { versusArmies, versusLevel, validateVersusSetup, type VersusSetup } from "../content/versus.ts";
import type { OrderBody } from "../sim/orders.ts";
import type { Outcome } from "../sim/victory.ts";
import { DeploymentSession, LockstepSession, sendSetup } from "../net/session.ts";
import { isHost, type Transport } from "../net/transport.ts";
import type { Camera } from "../render/camera.ts";

/** The page elements a versus battle draws into. */
export type VersusEnv = {
  readonly win: Window;
  readonly canvas: HTMLCanvasElement;
  readonly ctx: CanvasRenderingContext2D;
  readonly hud: HTMLElement;
  readonly abilityRoot: HTMLElement;
};

type Phase = "deploying" | "live" | "over";

/**
 * The battle a VersusSetup describes. Both peers derive it identically:
 * same level (host seed, mode victory), same point-buy armies, no machine
 * commander on either side.
 */
export function versusConfig(setup: VersusSetup): BattleConfig {
  const validated = validateVersusSetup(setup);
  return {
    mode: "battle",
    level: versusLevel(validated),
    armies: versusArmies(validated.budget),
    commander: COMMANDERS.badger,
    difficulty: "captain",
    abilities: [[], []],
  };
}

/** The same battle, with the world built headless (tests; the live layer builds its own). */
export function versusBattleWorld(setup: VersusSetup): VersusBuilt {
  const config = versusConfig(setup);
  const built = battleWorld(config, { aiPlayers: [] });
  return { config, world: built.world, fielded: built.fielded };
}

/** What one agreed setup builds, identically on both peers: the config and its world. */
export interface VersusBuilt {
  readonly config: BattleConfig;
  readonly world: World;
  readonly fielded: [FieldedSquad[], FieldedSquad[]];
}

export class VersusBattle {
  /** Which seat the local player takes: host is 0, guest is 1. */
  readonly player: number;

  private readonly env: VersusEnv;
  private readonly transport: Transport;
  private setup: VersusSetup;
  private readonly root: HTMLElement;
  private readonly onExit: () => void;

  private phase: Phase = "deploying";
  private layer: BattleLayer | null = null;
  private deployment: DeploymentSession | null = null;
  private session: LockstepSession | null = null;
  /** Setup orders staged locally, in staging order. Place orders among them are drawn as ghosts. */
  private staged: OrderBody[] = [];
  private modal: HTMLElement | null = null;
  private deployBar: HTMLElement | null = null;
  private deployState: HTMLElement | null = null;
  private poll: number | null = null;
  private readonly detachKeys: () => void;
  /** Rematch setups arrive on the transport while a result is showing. */
  private readonly unsubMessage: () => void;
  private gone = false;
  /**
   * Match epoch on this transport: 0 for the lobby's match, +1 per rematch.
   * Both peers rebuild once per setup message, so the counts agree; the
   * sessions drop any other epoch's traffic (the last match's tail).
   */
  private epoch = 0;

  constructor(env: VersusEnv, transport: Transport, setup: VersusSetup, root: HTMLElement, onExit: () => void) {
    this.env = env;
    this.transport = transport;
    this.setup = validateVersusSetup(setup);
    this.root = root;
    this.onExit = onExit;
    this.player = isHost(transport) ? 0 : 1;
    this.unsubMessage = transport.onMessage((msg) => {
      if (msg.t === "setup" && this.phase === "over" && !this.gone) this.acceptRematch(msg.setup);
    });
    this.detachKeys = this.attachKeys();
  }

  /** Build the world, stage deployment, and open the frame loop. */
  start(): void {
    this.phase = "deploying";
    this.staged = [];
    const config = versusConfig(this.setup);
    const player = this.player;
    const net: BattleNet = {
      emit: (body) => {
        if (this.phase === "deploying" && this.deployment) {
          this.deployment.deploy(body);
          this.staged.push(body);
          this.updateDeployBar();
        } else if (this.session) {
          this.session.issue(body);
        }
      },
      canStep: () =>
        this.phase === "live" && this.session !== null && !this.session.done &&
        !this.session.desynced && !this.session.failed && !this.session.peerLost && this.session.canAdvance(),
      stepOnce: () => {
        this.session?.step();
      },
      stalled: () =>
        this.phase === "live" && this.session !== null && !this.session.done &&
        !this.session.desynced && !this.session.failed && !this.session.peerLost && !this.session.canAdvance(),
      markReady: () => this.markReady(),
      overlay: (ctx, cam) => this.drawGhosts(ctx, cam),
    };
    this.layer = new BattleLayer(
      config,
      { win: this.env.win, canvas: this.env.canvas, ctx: this.env.ctx, hud: this.env.hud, abilityRoot: this.env.abilityRoot },
      {
        onOutcome: (o) => this.showResult(o),
        requestLeave: () => this.confirmLeave(),
        simHeld: () => this.modal !== null,
      },
      { player, aiPlayers: [], net },
    );
    // The layer builds the world it renders; the session must drive that same object.
    this.deployment = new DeploymentSession(this.transport, this.layer.world, {
      player,
      epoch: this.epoch,
      inputDelay: this.setup.inputDelay,
      onPeerLost: () => this.showLeft(),
      onError: (reason) => this.showFailed(reason),
    });
    this.layer.start();
    this.showDeployBar();
    this.poll = this.env.win.setInterval(() => this.maybeBegin(), 250);
  }

  /** Tear everything down. The transport is closed: leaving ends the match. */
  dispose(): void {
    if (this.gone) return;
    this.gone = true;
    if (this.poll !== null) this.env.win.clearInterval(this.poll);
    this.unsubMessage();
    this.detachKeys();
    this.session?.dispose();
    this.deployment?.dispose();
    this.session = null;
    this.deployment = null;
    this.clearModal();
    this.clearDeployBar();
    this.layer?.teardown();
    this.layer = null;
    try {
      this.transport.close();
    } catch {
      /* already closed */
    }
  }

  // -- deployment -----------------------------------------------------------

  private markReady(): void {
    if (this.phase !== "deploying" || !this.deployment || this.gone) return;
    if (this.deployment.peerLost) {
      this.showLeft();
      return;
    }
    try {
      if (!this.deployment.ready) this.deployment.markReady();
    } catch (err) {
      this.failDeployment(err);
      return;
    }
    this.updateDeployBar();
    this.maybeBegin();
  }

  /** Both lists in: apply them in one canonical order and go live. */
  private maybeBegin(): void {
    if (this.phase !== "deploying" || !this.deployment || !this.layer || this.gone) return;
    if (!this.deployment.ready || !this.deployment.canStart()) {
      this.updateDeployBar();
      return;
    }
    try {
      this.session = this.deployment.start({
        onDesync: (tick, local, remote) => this.showDesync(tick, local, remote),
        onPeerLost: () => this.showLeft(),
        onError: (reason) => this.showFailed(reason),
      });
    } catch (err) {
      this.failDeployment(err);
      return;
    }
    this.deployment = null;
    this.phase = "live";
    this.clearDeployBar();
  }

  /** A deployment step threw: say so on screen and in the console, never swallow it. */
  private failDeployment(err: unknown): void {
    const text = err instanceof Error ? err.message : String(err);
    console.error("versus deployment failed:", err);
    if (this.poll !== null) {
      this.env.win.clearInterval(this.poll);
      this.poll = null;
    }
    if (this.deployState) this.deployState.textContent = "deployment failed: " + text;
  }

  // -- overlays ---------------------------------------------------------------

  private showDeployBar(): void {
    this.clearDeployBar();
    const bar = this.env.win.document.createElement("div");
    bar.className = "versus-bar";
    const state = this.env.win.document.createElement("span");
    state.className = "versus-state";
    const ready = this.env.win.document.createElement("button");
    ready.className = "versus-ready";
    ready.type = "button";
    ready.textContent = "Ready";
    ready.addEventListener("click", () => this.markReady());
    bar.append(state, ready);
    this.root.append(bar);
    this.deployBar = bar;
    this.deployState = state;
    this.updateDeployBar();
  }

  private updateDeployBar(): void {
    if (!this.deployState || !this.deployment) return;
    const d = this.deployment;
    const staged = this.staged.length;
    const me = d.ready ? "you are ready" : "set out your companies";
    const foe = d.canStart() ? "opponent ready" : "waiting for opponent";
    this.deployState.textContent = me + " — " + staged + " staged — " + foe + " (Enter also readies)";
  }

  private clearDeployBar(): void {
    this.deployBar?.parentNode?.removeChild(this.deployBar);
    this.deployBar = null;
    this.deployState = null;
  }

  /** Staged placements, as gold rings where each carried company would land. */
  private drawGhosts(ctx: CanvasRenderingContext2D, cam: Camera): void {
    if (this.phase !== "deploying") return;
    ctx.save();
    ctx.strokeStyle = "rgba(150, 110, 20, 0.85)";
    ctx.lineWidth = 2;
    ctx.setLineDash([6, 4]);
    for (const body of this.staged) {
      if (body.kind !== "place") continue;
      const sx = cam.worldToScreenX(body.x);
      const sy = cam.worldToScreenY(body.y);
      const r = Math.max(10, 26 * cam.zoom);
      ctx.beginPath();
      ctx.arc(sx, sy, r, 0, Math.PI * 2);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(sx - r, sy);
      ctx.lineTo(sx + r, sy);
      ctx.moveTo(sx, sy - r);
      ctx.lineTo(sx, sy + r);
      ctx.stroke();
    }
    ctx.restore();
  }

  private showModal(fill: (box: HTMLElement) => void): void {
    this.clearModal();
    const doc = this.env.win.document;
    const wrap = doc.createElement("div");
    wrap.className = "versus-modal";
    const box = doc.createElement("div");
    box.className = "versus-panel";
    fill(box);
    wrap.append(box);
    this.root.append(wrap);
    this.modal = wrap;
    const first = box.querySelector("button");
    (first as HTMLElement | null)?.focus?.();
  }

  private clearModal(): void {
    this.modal?.parentNode?.removeChild(this.modal);
    this.modal = null;
  }

  private showResult(outcome: Outcome): void {
    if (this.phase === "over" || this.gone) return;
    this.phase = "over";
    const verdict =
      outcome.winner === this.player ? "VICTORY" : outcome.winner < 0 ? "DRAW" : "DEFEAT";
    const host = !isHost(this.transport) ? false : true;
    this.showModal((box) => {
      const doc = this.env.win.document;
      const h = doc.createElement("h2");
      h.className = "versus-verdict";
      h.textContent = verdict;
      const p = doc.createElement("p");
      p.className = "versus-detail";
      p.textContent = outcome.reason + " — " + outcome.detail + " — tick " + (this.layer?.world.tick ?? 0);
      box.append(h, p);
      const row = doc.createElement("div");
      row.className = "versus-row";
      const rematch = doc.createElement("button");
      rematch.type = "button";
      rematch.textContent = "Rematch";
      rematch.addEventListener("click", () => this.rematch());
      const leave = doc.createElement("button");
      leave.type = "button";
      leave.textContent = "Leave";
      leave.addEventListener("click", () => {
        this.dispose();
        this.onExit();
      });
      row.append(rematch, leave);
      box.append(row);
      if (!host) {
        const note = doc.createElement("p");
        note.className = "versus-note";
        note.textContent = "Rematch keeps these settings with a fresh seed; the host starts it.";
        box.append(note);
      }
    });
  }

  private showLeft(): void {
    if (this.phase === "over" || this.gone) return;
    this.phase = "over";
    this.showModal((box) => {
      const doc = this.env.win.document;
      const h = doc.createElement("h2");
      h.className = "versus-verdict";
      h.textContent = "OPPONENT LEFT";
      const p = doc.createElement("p");
      p.className = "versus-detail";
      p.textContent = "The connection closed. The match ends here.";
      const leave = doc.createElement("button");
      leave.type = "button";
      leave.textContent = "Back to lobby";
      leave.addEventListener("click", () => {
        this.dispose();
        this.onExit();
      });
      box.append(h, p, leave);
    });
  }

  private showDesync(tick: number, local: number, remote: number): void {
    if (this.phase === "over" || this.gone) return;
    this.phase = "over";
    const toHex = (n: number): string => (n >>> 0).toString(16).padStart(8, "0");
    this.showModal((box) => {
      const doc = this.env.win.document;
      const h = doc.createElement("h2");
      h.className = "versus-verdict versus-desync";
      h.textContent = "DESYNC";
      const p = doc.createElement("p");
      p.className = "versus-detail";
      p.textContent = "The two battles forked at tick " + tick + ": " + toHex(local) + " vs " + toHex(remote) + ".";
      const leave = doc.createElement("button");
      leave.type = "button";
      leave.textContent = "Back to lobby";
      leave.addEventListener("click", () => {
        this.dispose();
        this.onExit();
      });
      box.append(h, p, leave);
    });
  }

  /** The peer broke the protocol (a session's onError): the match cannot go on. */
  private showFailed(reason: string): void {
    if (this.phase === "over" || this.gone) return;
    this.phase = "over";
    console.error("versus: match halted:", reason);
    this.showModal((box) => {
      const doc = this.env.win.document;
      const h = doc.createElement("h2");
      h.className = "versus-verdict versus-desync";
      h.textContent = "CONNECTION ERROR";
      const p = doc.createElement("p");
      p.className = "versus-detail";
      p.textContent = "The match stopped: " + reason + ".";
      const leave = doc.createElement("button");
      leave.type = "button";
      leave.textContent = "Back to lobby";
      leave.addEventListener("click", () => {
        this.dispose();
        this.onExit();
      });
      box.append(h, p, leave);
    });
  }

  private confirmLeave(): void {
    if (this.modal || this.gone) return;
    this.showModal((box) => {
      const doc = this.env.win.document;
      const h = doc.createElement("h2");
      h.className = "versus-verdict";
      h.textContent = "LEAVE MATCH?";
      const p = doc.createElement("p");
      p.className = "versus-detail";
      p.textContent = "Leaving ends the match for both players.";
      const row = doc.createElement("div");
      row.className = "versus-row";
      const stay = doc.createElement("button");
      stay.type = "button";
      stay.textContent = "Stay";
      stay.addEventListener("click", () => this.clearModal());
      const go = doc.createElement("button");
      go.type = "button";
      go.textContent = "Leave";
      go.addEventListener("click", () => {
        this.dispose();
        this.onExit();
      });
      row.append(stay, go);
      box.append(h, p, row);
    });
  }

  // -- rematch ------------------------------------------------------------------

  /** Host only: fresh seed, same settings, straight back to deployment. */
  private rematch(): void {
    if (!isHost(this.transport)) return;
    const doc = this.env.win.document;
    const seed = (doc.defaultView?.crypto?.getRandomValues(new Uint32Array(1))[0] ?? ((Math.random() * 0x100000000) >>> 0));
    const next: VersusSetup = { ...this.setup, seed };
    try {
      sendSetup(this.transport, next);
    } catch {
      return;
    }
    this.rebuild(next);
  }

  /** Guest: the host's rematch setup arrives while the result shows. */
  private acceptRematch(raw: unknown): void {
    let next: VersusSetup;
    try {
      next = validateVersusSetup(raw);
    } catch {
      return;
    }
    this.rebuild(next);
  }

  /**
   * Back to deployment on the same transport, one epoch on. A peer still
   * finishing the old match can keep sending its batches after we rebuild;
   * they carry the old epoch, so the new sessions drop them.
   */
  private rebuild(next: VersusSetup): void {
    if (this.poll !== null) this.env.win.clearInterval(this.poll);
    this.session?.dispose();
    this.deployment?.dispose();
    this.session = null;
    this.deployment = null;
    this.clearModal();
    this.clearDeployBar();
    this.layer?.teardown();
    this.layer = null;
    this.setup = next;
    this.epoch++;
    this.start();
  }

  // -- keys ---------------------------------------------------------------------

  private attachKeys(): () => void {
    const down = (e: KeyboardEvent): void => {
      this.layer?.keyDown(
        {
          code: e.code,
          repeat: e.repeat,
          ctrl: e.ctrlKey,
          meta: e.metaKey,
          alt: e.altKey,
          shift: e.shiftKey,
          preventDefault() {},
        },
        ["pen", "camera", "ui"],
      );
    };
    const up = (e: KeyboardEvent): void => {
      this.layer?.keyUp(e.code);
    };
    this.env.win.addEventListener("keydown", down);
    this.env.win.addEventListener("keyup", up);
    return () => {
      this.env.win.removeEventListener("keydown", down);
      this.env.win.removeEventListener("keyup", up);
      this.layer?.releaseAll();
    };
  }
}
