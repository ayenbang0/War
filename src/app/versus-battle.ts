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
 *   3. over -- a result screen (or opponent-left, or desync). Rematch and
 *      leaving are the controller's (src/versus/app.ts): this class only
 *      reports which the player pressed.
 *
 * Each player's army comes in from the controller, already exchanged and
 * validated, and the match epoch is the setup's `round`.
 *
 * The view is the voxel VersusView (src/versus/battle-view.ts): this file only owns the
 * session side (the BattleNet) and the versus DOM around it.
 */

import { VersusView, type VersusNet } from "../versus/battle-view.ts";
import type { VoxelRenderer } from "../versus/renderer.ts";
import type { IsoCamera } from "../versus/iso-camera.ts";
import { battleWorld, type BattleConfig } from "./battle-config.ts";
import type { World } from "../sim/world.ts";
import type { ArmyList } from "../content/army.ts";
import type { FieldedSquad } from "../sim/layers.ts";
import { DIFFICULTIES, type DifficultyId } from "../content/difficulty.ts";
import { COMMANDERS } from "../content/commanders.ts";
import { versusLevel, validateVersusSetup, validateVersusArmy, type VersusSetup } from "../content/versus.ts";
import type { OrderBody } from "../sim/orders.ts";
import type { Outcome } from "../sim/victory.ts";
import { DeploymentSession, LockstepSession } from "../net/session.ts";
import { isHost, type Transport } from "../net/transport.ts";

/** The page elements a versus battle draws into. */
export type VersusEnv = {
  readonly win: Window;
  readonly canvas: HTMLCanvasElement;
  readonly ctx: CanvasRenderingContext2D;
  readonly hud: HTMLElement;
  readonly abilityRoot: HTMLElement;
};

type Phase = "deploying" | "live" | "over";

/** What the player chose on a closing screen. The controller owns both. */
export type VersusBattleHooks = {
  /** Rematch pressed on the result screen. The battle is still up; the controller disposes it. */
  readonly onRematch: () => void;
  /** Leave / back to lobby. The battle has already disposed itself and closed the transport. */
  readonly onExit: () => void;
};

/**
 * Practice knobs, shared by the live battle and the headless bot so both
 * worlds are built identically. Absent everything: the online game (no
 * machine commander, captain tuning as before).
 */
export type VersusBattleOpts = {
  /** Machine-commander tuning both worlds run with. Default "captain". */
  readonly difficulty?: DifficultyId;
  /** Which seats the machine commands in both worlds. Default []. */
  readonly aiPlayers?: readonly number[];
  /** Set for practice: chrome talks about the machine, never "opponent". */
  readonly practiceName?: string | null;
};

/**
 * The battle a VersusSetup and the two picked armies describe. Both peers
 * derive it identically: same level (host seed, mode victory), player 0's
 * army then player 1's (each with the abilities it bought), no machine
 * commander on either side. Both lists are validated against the budget again
 * here, so no path can build a world from an illegal list.
 */
export function versusConfig(
  setup: VersusSetup,
  armies: readonly [ArmyList, ArmyList],
  opts: { difficulty?: DifficultyId } = {},
): BattleConfig {
  const validated = validateVersusSetup(setup);
  const a = validateVersusArmy(armies[0], validated.budget);
  const b = validateVersusArmy(armies[1], validated.budget);
  const difficulty = opts.difficulty ?? "captain";
  if (!Object.prototype.hasOwnProperty.call(DIFFICULTIES, difficulty)) {
    throw new Error("versus: unknown difficulty " + String(difficulty));
  }
  return {
    mode: "battle",
    level: versusLevel(validated),
    armies: [a, b],
    commander: COMMANDERS.badger,
    difficulty,
    abilities: [a.abilities ?? [], b.abilities ?? []],
  };
}

/** The same battle, with the world built headless (tests; the live layer builds its own). */
export function versusBattleWorld(
  setup: VersusSetup,
  armies: readonly [ArmyList, ArmyList],
  opts: VersusBattleOpts = {},
): VersusBuilt {
  const config = versusConfig(setup, armies, { difficulty: opts.difficulty });
  const built = battleWorld(config, { aiPlayers: opts.aiPlayers ?? [] });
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
  private readonly setup: VersusSetup;
  private readonly armies: readonly [ArmyList, ArmyList];
  private readonly root: HTMLElement;
  private readonly hooks: VersusBattleHooks;
  /** Machine seats in the built world; the bot builds its world with the same list. */
  private readonly aiPlayers: readonly number[];
  /** Difficulty both worlds run the machine at. */
  private readonly difficulty: DifficultyId;
  /** Set for practice: chrome talks about the machine, never "opponent". Null online. */
  private readonly practiceName: string | null;

  private phase: Phase = "deploying";
  private layer: VersusView | null = null;
  private deployment: DeploymentSession | null = null;
  private session: LockstepSession | null = null;
  /** Setup orders staged locally, in staging order. Place orders among them are drawn as ghosts. */
  private staged: OrderBody[] = [];
  private modal: HTMLElement | null = null;
  private deployBar: HTMLElement | null = null;
  private deployState: HTMLElement | null = null;
  private poll: number | null = null;
  private readonly detachKeys: () => void;
  private gone = false;
  /**
   * Match epoch on this transport: the setup's round (0 for the lobby's match,
   * +1 per rematch). Both peers read it from the same setup message, so they
   * always agree; the sessions drop any other epoch's traffic (the last
   * match's tail).
   */
  private readonly epoch: number;
  /** A line under the result, e.g. "Your opponent wants a rematch." */
  private resultNote: HTMLElement | null = null;

  /**
   * `armies` is player 0's then player 1's (host first). The controller has
   * already exchanged and validated them; the epoch is `setup.round`.
   * `opts` carries practice: the difficulty and machine seats both worlds
   * are built with, and the name the chrome shows. Absent: the online game.
   */
  constructor(
    env: VersusEnv,
    transport: Transport,
    setup: VersusSetup,
    armies: readonly [ArmyList, ArmyList],
    root: HTMLElement,
    hooks: VersusBattleHooks,
    opts: VersusBattleOpts = {},
  ) {
    this.env = env;
    this.transport = transport;
    this.setup = validateVersusSetup(setup);
    this.armies = armies;
    this.root = root;
    this.hooks = hooks;
    this.aiPlayers = opts.aiPlayers ?? [];
    this.difficulty = opts.difficulty ?? "captain";
    this.practiceName = opts.practiceName ?? null;
    this.epoch = this.setup.round ?? 0;
    this.player = isHost(transport) ? 0 : 1;
    this.detachKeys = this.attachKeys();
  }

  /** Build the world, stage deployment, and open the frame loop. */
  start(): void {
    this.phase = "deploying";
    this.staged = [];
    const config = versusConfig(this.setup, this.armies, { difficulty: this.difficulty });
    const player = this.player;
    const net: VersusNet = {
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
      overlay: (ctx, view, cam) => this.drawGhosts(ctx, view, cam),
      status: () => this.linkStatus(),
    };
    this.layer = new VersusView(
      config,
      { win: this.env.win, canvas: this.env.canvas, ctx: this.env.ctx, hud: this.env.hud, abilityRoot: this.env.abilityRoot },
      {
        onOutcome: (o) => this.showResult(o),
        requestLeave: () => this.confirmLeave(),
        simHeld: () => this.modal !== null,
      },
      { player, net, aiPlayers: this.aiPlayers },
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

  /**
   * Tear everything down. By default the transport is closed too: leaving
   * ends the match. A rematch keeps it (`keepTransport`), because the next
   * round runs over the same link.
   */
  dispose(keepTransport = false): void {
    if (this.gone) return;
    this.gone = true;
    if (this.poll !== null) this.env.win.clearInterval(this.poll);
    this.detachKeys();
    this.session?.dispose();
    this.deployment?.dispose();
    this.session = null;
    this.deployment = null;
    this.clearModal();
    this.clearDeployBar();
    this.layer?.teardown();
    this.layer = null;
    this.resultNote = null;
    if (keepTransport) return;
    try {
      this.transport.close();
    } catch {
      /* already closed */
    }
  }

  /** The match is over (result, opponent gone, desync or failure). */
  get over(): boolean {
    return this.phase === "over";
  }

  /** Say something under the result, e.g. that the opponent wants a rematch. */
  setResultNote(text: string): void {
    if (this.resultNote) this.resultNote.textContent = text;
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
    const foe = this.practiceName !== null
      ? d.canStart() ? "machine ready" : "waiting for the machine"
      : d.canStart() ? "opponent ready" : "waiting for opponent";
    this.deployState.textContent = me + " — " + staged + " staged — " + foe + " (Enter also readies)";
  }

  private clearDeployBar(): void {
    this.deployBar?.parentNode?.removeChild(this.deployBar);
    this.deployBar = null;
    this.deployState = null;
  }

  /** Staged placements, as gold rings where each carried company would land. */
  /**
   * Staged placements, drawn where the company will stand once both sides
   * are ready: each man as a pale voxel figure at his new place, with a line
   * from where the company is now. The shared world has not moved them yet.
   */
  private drawGhosts(ctx: CanvasRenderingContext2D, view: VoxelRenderer, cam: IsoCamera): void {
    if (this.phase !== "deploying" || !this.layer) return;
    const world = this.layer.world;
    const s = world.soldiers;
    // The last placement of each company wins, as it will when applied.
    const last = new Map<number, { x: number; y: number }>();
    for (const body of this.staged) if (body.kind === "place") last.set(body.squad, { x: body.x, y: body.y });
    const proj = view.ground(cam);
    for (const [squad, to] of last) {
      const g = world.groupById(squad);
      if (!g || g.player !== this.player) continue;
      let cx = 0;
      let cy = 0;
      let n = 0;
      for (const m of g.members) {
        if (s.alive[m] !== 1) continue;
        cx += s.x[m];
        cy += s.y[m];
        n++;
      }
      if (n === 0) continue;
      cx /= n;
      cy /= n;
      const dx = to.x - cx;
      const dy = to.y - cy;
      ctx.save();
      ctx.strokeStyle = "rgba(255, 236, 170, 0.9)";
      ctx.lineWidth = 2;
      ctx.setLineDash([6, 5]);
      ctx.beginPath();
      ctx.moveTo(...proj.at(cx, cy));
      ctx.lineTo(...proj.at(to.x, to.y));
      ctx.stroke();
      ctx.beginPath();
      proj.ring(ctx, to.x, to.y, g.radius + 8, 10);
      ctx.stroke();
      ctx.restore();
      for (const m of g.members) {
        if (s.alive[m] !== 1) continue;
        view.drawFigure(cam, world.typeOf(m), s.x[m] + dx, s.y[m] + dy, s.facing[m], true, 0.55);
      }
    }
  }

  /**
   * A line for the HUD about the match: practice names the machine, online
   * stays silent unless the link is down and being mended.
   */
  private linkStatus(): string | null {
    const s = this.session ?? this.deployment;
    if (s && s.reconnecting) {
      const left = s.reconnectSecondsLeft;
      return "connection lost - reconnecting" + (left !== null ? " (" + left + "s)" : "");
    }
    return this.practiceName !== null ? "Practice vs " + this.practiceName : null;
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
    this.showModal((box) => {
      const doc = this.env.win.document;
      const h = doc.createElement("h2");
      h.className = "versus-verdict";
      h.textContent = verdict;
      const p = doc.createElement("p");
      p.className = "versus-detail";
      p.textContent = outcome.reason + " — " + outcome.detail;
      box.append(h, p);
      const row = doc.createElement("div");
      row.className = "versus-row";
      const rematch = doc.createElement("button");
      rematch.type = "button";
      rematch.className = "versus-primary";
      rematch.textContent = "Rematch";
      rematch.addEventListener("click", () => {
        if (!this.gone) this.hooks.onRematch();
      });
      const leave = doc.createElement("button");
      leave.type = "button";
      leave.textContent = "Leave";
      leave.addEventListener("click", () => this.exit());
      row.append(rematch, leave);
      box.append(row);
      const note = doc.createElement("p");
      note.className = "versus-note";
      note.textContent = "A rematch keeps the map and mode, with fresh ground. You pick your army again.";
      box.append(note);
      this.resultNote = note;
    });
  }

  /** Leave for good: close everything, then hand back to the controller. */
  private exit(): void {
    this.dispose();
    this.hooks.onExit();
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
      leave.addEventListener("click", () => this.exit());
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
      leave.addEventListener("click", () => this.exit());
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
      leave.addEventListener("click", () => this.exit());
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
      p.textContent = this.practiceName !== null ? "Leaving ends the practice match." : "Leaving ends the match for both players.";
      const row = doc.createElement("div");
      row.className = "versus-row";
      const stay = doc.createElement("button");
      stay.type = "button";
      stay.textContent = "Stay";
      stay.addEventListener("click", () => this.clearModal());
      const go = doc.createElement("button");
      go.type = "button";
      go.textContent = "Leave";
      go.addEventListener("click", () => this.exit());
      row.append(stay, go);
      box.append(h, p, row);
    });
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
