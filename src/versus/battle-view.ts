/**
 * The versus battle on screen: isometric, voxel, lockstep.
 *
 * This is the story BattleLayer's job done for the versus game only, with the
 * iso camera, the voxel renderer and the iso pen in place of the top-down
 * ones, and nothing a networked match cannot have:
 *
 *   - no pause and no single-step keys. In lockstep a local pause only stalls
 *     the opponent, and stepping the world outside the session forks it;
 *   - the session, not the frame loop, decides when a tick runs. While the
 *     tab is hidden (rAF stops) a worker-driven ticker keeps stepping, so a
 *     backgrounded peer never freezes the other player's match;
 *   - Q and E turn the view; each player starts looking from behind their
 *     own army towards the enemy.
 */

import { onSettings, settings } from "../settings.ts";
import { cue } from "../audio/sound.ts";
import { TICK_DT, TICK_RATE, type World } from "../sim/world.ts";
import type { Outcome } from "../sim/victory.ts";
import { hashWorld } from "../sim/hash.ts";
import { TILE_SIZE } from "../sim/terrain.ts";
import type { AbilityId } from "../content/abilities.ts";
import type { Snapshot } from "../render/renderer.ts";
import { isMoving, presenceOf } from "../render/presence.ts";
import { watchReducedMotion } from "../render/motion.ts";
import { Commander } from "../input/commander.ts";
import { AbilityBar } from "../ui/ability-bar.ts";
import { abilitySlotForCode } from "../ui/keys.ts";
import type { InputContext, KeyInput, KeyVerdict } from "../ui/screen-stack.ts";
import type { FieldedSquad } from "../sim/layers.ts";
import type { OrderBody } from "../sim/orders.ts";
import { battleWorld, distinctAbilities, type BattleConfig } from "../app/battle-config.ts";
import { startTicker, type Ticker } from "../net/ticker.ts";
import { IsoCamera } from "./iso-camera.ts";
import { IsoControls, IsoPen } from "./iso-input.ts";
import { VoxelRenderer } from "./renderer.ts";
import { drawInk } from "./iso-ink.ts";

/** The match session as the view sees it (see BattleNet in app/battle-layer.ts). */
export type VersusNet = {
  emit(body: OrderBody): void;
  canStep(): boolean;
  stepOnce(): void;
  stalled(): boolean;
  markReady(): void;
  /** Extra ground marks while deploying (staged placements). */
  overlay?(ctx: CanvasRenderingContext2D, view: VoxelRenderer, cam: IsoCamera): void;
  /** A line for the HUD about the link ("opponent reconnecting - 14s"), or null. */
  status?(): string | null;
};

export type VersusViewHooks = {
  onOutcome(outcome: Outcome): void;
  requestLeave(): void;
  /** True while a dialog is up: the pen and camera rest, the session still runs. */
  simHeld(): boolean;
};

export type VersusViewEnv = {
  readonly win: Window;
  readonly canvas: HTMLCanvasElement;
  readonly ctx: CanvasRenderingContext2D;
  readonly hud: HTMLElement;
  readonly abilityRoot: HTMLElement;
};

const MAX_STEPS_PER_FRAME = 5;
const BREAK_NOTICE_MS = 4200;
const CLEAR_COLOUR = "#2b2f36";
const COMPASS = ["N", "E", "S", "W"];

export class VersusView {
  readonly config: BattleConfig;
  readonly world: World;
  readonly player: number;
  readonly fielded: readonly (readonly FieldedSquad[])[];
  readonly cam: IsoCamera;
  readonly commander: Commander;
  readonly pen: IsoPen;
  readonly renderer: VoxelRenderer;
  readonly abilityKeys: readonly AbilityId[];
  phase: "built" | "live" | "over" | "torn-down" = "built";
  showDebug = false;

  private readonly net: VersusNet;
  private readonly env: VersusViewEnv;
  private readonly hooks: VersusViewHooks;
  private readonly controls: IsoControls;
  private readonly abilityBar: AbilityBar;
  private readonly prev: Snapshot;
  private readonly myZone: { x: number; y: number; w: number; h: number } | undefined;
  private readonly foeZone: { x: number; y: number; w: number; h: number } | undefined;

  private raf = 0;
  private last = 0;
  private lastDraw = 0;
  private accumulator = 0;
  private fps = 0;
  private hudTimer = 0;
  private cachedHash = "";
  private lastDust = 0;
  private lastBreak = "";
  private lastBreakAt = 0;
  private breaksSeen = 0;
  private ticker: Ticker | null = null;
  private unSettings: () => void = () => {};
  private unwatchMotion: () => void = () => {};
  private turnNote = "";
  private turnNoteAt = 0;

  constructor(config: BattleConfig, env: VersusViewEnv, hooks: VersusViewHooks, opts: { player: number; net: VersusNet; aiPlayers?: readonly number[] }) {
    this.config = config;
    this.env = env;
    this.hooks = hooks;
    this.player = opts.player;
    this.net = opts.net;
    // Practice seats the machine here; online both seats are human. The bot peer builds with the same list.
    const built = battleWorld(config, { aiPlayers: opts.aiPlayers ?? [] });
    this.world = built.world;
    this.fielded = built.fielded;
    this.abilityKeys = distinctAbilities(config.abilities[this.player]);
    const world = this.world;
    const player = this.player;
    this.myZone = config.level.deployment.find((z) => z.player === player);
    this.foeZone = config.level.deployment.find((z) => z.player !== player);

    this.renderer = new VoxelRenderer(env.ctx, world, player);
    this.cam = new IsoCamera(world.terrain.worldWidth, world.terrain.worldHeight);
    this.cam.heightAt = this.renderer.heightAt;
    this.cam.quarter = this.facingQuarter();
    this.cam.zoom = 1.25;

    this.commander = new Commander(world, player);
    const net = this.net;
    this.commander.emitOrder = (body) => net.emit(body);
    this.commander.stageSetup = true;
    this.commander.placeable = (x, y) => this.inZone(this.myZone, x, y);
    this.controls = new IsoControls(env.canvas, this.cam);
    this.controls.onTurn = () => {
      this.turnNote = "view turned - north is " + this.northWord();
      this.turnNoteAt = performance.now();
    };
    this.pen = new IsoPen(env.canvas, this.cam, this.commander);
    this.controls.setEnabled(false);
    this.pen.setEnabled(false);

    this.prev = {
      x: new Float64Array(world.soldiers.capacity),
      y: new Float64Array(world.soldiers.capacity),
      facing: new Float64Array(world.soldiers.capacity),
    };
    this.snapshotInto(this.prev);
    this.abilityBar = new AbilityBar(env.abilityRoot, this.abilityKeys, this.commander, null);
    this.cachedHash = hashWorld(world);
  }

  /** Attach the page listeners and start the frame loop. */
  start(): void {
    if (this.phase !== "built") throw new Error("battle already started");
    this.phase = "live";
    this.env.win.addEventListener("resize", this.resize);
    this.env.win.document.addEventListener("visibilitychange", this.onVisibility);
    this.unSettings = onSettings(() => this.applyDisplaySettings());
    this.applyDisplaySettings();
    this.frameOwnArmy();
    this.unwatchMotion = watchReducedMotion(this.env.win);
    this.pen.setEnabled(true);
    this.controls.setEnabled(true);
    this.last = performance.now();
    this.raf = this.env.win.requestAnimationFrame(this.frame);
    this.onVisibility();
  }

  /** Stop everything and clear the canvas. */
  teardown(): { outcome: Outcome | null; tick: number; hash: string } {
    const report = { outcome: this.world.outcome, tick: this.world.tick, hash: hashWorld(this.world) };
    if (this.phase === "torn-down") return report;
    this.phase = "torn-down";
    this.env.win.cancelAnimationFrame(this.raf);
    this.env.win.removeEventListener("resize", this.resize);
    this.env.win.document.removeEventListener("visibilitychange", this.onVisibility);
    this.unSettings();
    this.unSettings = () => {};
    this.ticker?.();
    this.ticker = null;
    this.unwatchMotion();
    this.pen.dispose();
    this.controls.dispose();
    this.abilityBar.dispose();
    this.env.hud.textContent = "";
    const { ctx, canvas } = this.env;
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = CLEAR_COLOUR;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.restore();
    return report;
  }

  setContexts(contexts: readonly InputContext[]): void {
    if (this.phase === "torn-down") return;
    this.pen.setEnabled(contexts.includes("pen"));
    this.controls.setEnabled(contexts.includes("camera"));
  }

  // -- keys -------------------------------------------------------------------

  keyDown(k: KeyInput, contexts: readonly InputContext[]): KeyVerdict {
    if (this.phase === "torn-down") return "pass";
    const pen = contexts.includes("pen");
    const world = this.world;
    if (k.code === "Escape") {
      if (k.repeat) return "handled";
      if (pen && this.pen.cancelStroke()) return "handled";
      if (this.commander.armed !== null) {
        this.commander.arm(this.commander.armed);
        this.pen.lastAction = "put away";
        return "handled";
      }
      this.hooks.requestLeave();
      return "handled";
    }
    if (pen && (k.code === "Enter" || k.code === "NumpadEnter") && world.deploying) {
      if (!k.repeat) {
        this.net.markReady();
        this.pen.lastAction = "ready - waiting for opponent";
      }
      return "handled";
    }
    const slot = abilitySlotForCode(k.code);
    if (slot >= 0) {
      if (!pen || world.deploying || k.repeat) return "handled";
      if (slot < this.abilityKeys.length) this.pen.lastAction = this.commander.arm(this.abilityKeys[slot]);
      return "handled";
    }
    if (k.code === "F2") {
      k.preventDefault();
      if (!k.repeat) this.showDebug = !this.showDebug;
      return "handled";
    }
    if (k.code === "Space" || k.code === "KeyC") {
      // No pause in a match: Space brings the view back to your army instead.
      k.preventDefault();
      if (!k.repeat) this.frameOwnArmy();
      return "handled";
    }
    if (contexts.includes("camera") && this.controls.keyDown(k.code, k.repeat)) {
      k.preventDefault();
      return "handled";
    }
    return "pass";
  }

  keyUp(code: string): void {
    this.controls.keyUp(code);
  }

  releaseAll(): void {
    this.controls.releaseAll();
  }

  // -- view -------------------------------------------------------------------

  private resize = (): void => {
    const { win, canvas, ctx } = this.env;
    // Backing pixels = css pixels * device pixels * the player's detail
    // knob. The camera stays in css pixels (what the pointer reports via
    // getBoundingClientRect), so strokes land where they are drawn at any
    // renderScale: only the transform into backing pixels changes.
    const dpr = Math.min(win.devicePixelRatio || 1, 2) * settings().renderScale;
    const w = win.innerWidth;
    const h = win.innerHeight;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    canvas.style.width = w + "px";
    canvas.style.height = h + "px";
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.cam.setViewport(w, h);
  };

  /** Push the live display settings into the renderer and the canvas. */
  private applyDisplaySettings(): void {
    if (this.phase === "torn-down") return;
    const s = settings();
    this.renderer.effects = s.effects;
    this.renderer.shadows = s.shadows;
    this.resize();
  }


  /** The quarter turn that puts your army at the bottom of the screen, the enemy up it. */
  private facingQuarter(): number {
    const a = this.myZone;
    const b = this.foeZone;
    if (!a || !b) return 0;
    const dx = b.x + b.w / 2 - (a.x + a.w / 2);
    const dy = b.y + b.h / 2 - (a.y + a.h / 2);
    let best = 0;
    let bestScore = -Infinity;
    for (let q = 0; q < 4; q++) {
      const c = [1, 0, -1, 0][q];
      const s = [0, 1, 0, -1][q];
      const u = dx * c + dy * s;
      const v = -dx * s + dy * c;
      // Up the screen is where u + v falls fastest.
      const score = -(u + v);
      if (score > bestScore) {
        bestScore = score;
        best = q;
      }
    }
    return best;
  }

  /** Which screen direction world north (-y) now points. */
  private northWord(): string {
    const q = this.cam.quarter & 3;
    // World -y in view space: u = -s, v = -c. Screen x = u - v, screen y = (u + v) / 2.
    const c = [1, 0, -1, 0][q];
    const s = [0, 1, 0, -1][q];
    const u = -s;
    const v = -c;
    const sx = u - v;
    const sy = u + v;
    const h = sy < 0 ? "up" : "down";
    const w = sx < 0 ? "left" : "right";
    return h + "-" + w;
  }

  /** Centre the view on your own men, pulled back far enough to see them all. */
  private frameOwnArmy(): void {
    const s = this.world.soldiers;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let i = 0; i < s.count; i++) {
      if (s.alive[i] !== 1 || s.player[i] !== this.player) continue;
      x0 = Math.min(x0, s.x[i]); y0 = Math.min(y0, s.y[i]);
      x1 = Math.max(x1, s.x[i]); y1 = Math.max(y1, s.y[i]);
    }
    const z = this.myZone;
    if (!Number.isFinite(x0)) {
      if (!z) return;
      x0 = z.x * TILE_SIZE; y0 = z.y * TILE_SIZE; x1 = (z.x + z.w) * TILE_SIZE; y1 = (z.y + z.h) * TILE_SIZE;
    }
    const cam = this.cam;
    const span = Math.hypot(x1 - x0, y1 - y0) + 160;
    const fit = Math.min(cam.viewW, cam.viewH * 1.6) / (span * 1.06);
    cam.zoom = Math.max(0.6, Math.min(1.6, fit / 0.75));
    cam.x = (x0 + x1) / 2;
    cam.y = (y0 + y1) / 2;
    cam.setViewport(cam.viewW, cam.viewH);
    // Nudge the army a little below the middle, so the field ahead shows.
    cam.panByScreen(0, cam.viewH * 0.12);
  }

  private inZone(z: { x: number; y: number; w: number; h: number } | undefined, x: number, y: number): boolean {
    if (!z) return false;
    return x >= z.x * TILE_SIZE && x <= (z.x + z.w) * TILE_SIZE && y >= z.y * TILE_SIZE && y <= (z.y + z.h) * TILE_SIZE;
  }

  private snapshotInto(t: Snapshot): void {
    t.x.set(this.world.soldiers.x);
    t.y.set(this.world.soldiers.y);
    t.facing.set(this.world.soldiers.facing);
  }

  // -- stepping ---------------------------------------------------------------

  /** One tick through the session, and the frame-side bookkeeping for it. */
  private stepOnce(nowMs: number): void {
    this.snapshotInto(this.prev);
    this.net.stepOnce();
    this.renderer.ingest(this.world, nowMs / 1000);
  }

  /** Step from the frame loop while the tab is visible. */
  private netFrame(now: number, dtReal: number): void {
    const world = this.world;
    if (world.deploying) this.snapshotInto(this.prev);
    if (world.deploying || world.outcome || this.env.win.document.hidden) {
      this.accumulator = 0;
      return;
    }
    if (!this.net.canStep()) return;
    this.accumulator += dtReal;
    let steps = 0;
    while (this.accumulator >= TICK_DT && steps < MAX_STEPS_PER_FRAME) {
      if (!this.net.canStep()) break;
      this.stepOnce(now);
      this.accumulator -= TICK_DT;
      steps++;
    }
    if (steps === MAX_STEPS_PER_FRAME) this.accumulator = 0;
  }

  /**
   * A hidden tab gets no animation frames. The ticker (a worker clock that is
   * not throttled like page timers) steps the match at 20 Hz instead, so the
   * opponent keeps playing. Nothing is drawn; the outcome is still reported.
   */
  private onVisibility = (): void => {
    const hidden = this.env.win.document.hidden;
    if (hidden && !this.ticker && this.phase === "live") {
      this.ticker = startTicker(() => {
        if (this.phase !== "live" || this.world.deploying || this.world.outcome) return;
        let steps = 0;
        while (steps < 2 && this.net.canStep()) {
          this.stepOnce(performance.now());
          steps++;
        }
        this.checkOutcome();
      });
    } else if (!hidden && this.ticker) {
      this.ticker();
      this.ticker = null;
      this.accumulator = 0;
      this.last = performance.now();
    }
  };

  private checkOutcome(): void {
    const world = this.world;
    if (world.outcome && this.phase === "live") {
      this.phase = "over";
      this.abilityBar.hide();
      this.hooks.onOutcome(world.outcome);
    }
  }

  private frame = (now: number): void => {
    if (this.phase === "torn-down") return;
    const { world, renderer, commander, pen, cam, prev } = this;
    const ctx = this.env.ctx;
    const dtReal = Math.min((now - this.last) / 1000, 0.25);
    this.last = now;
    this.fps += (1 / Math.max(dtReal, 1e-6) - this.fps) * 0.1;

    const held = this.hooks.simHeld();
    if (!held) this.controls.update(dtReal);
    commander.flushPending(now);
    this.netFrame(now, dtReal);

    while (this.breaksSeen < world.breakages.length) {
      const b = world.breakages[this.breaksSeen++];
      const g = world.groupById(b.group);
      if (g) {
        const p = presenceOf(world, g, this.player);
        if (p.n > 0) renderer.ingestBreak(p.x, p.y, g.player, now / 1000);
      }
      if (b.player !== this.player) continue;
      this.lastBreak = b.name + " broke - " + b.cause;
      this.lastBreakAt = now;
      cue("refused");
    }

    this.checkOutcome();
    if ((this.phase as string) === "torn-down") return;

    this.abilityBar.update(world, this.player, commander, TICK_RATE);

    // Frame cap, render only: frames sooner than 1000/maxFps after the last
    // drawn one skip the canvas work below but still stepped the sim above,
    // and the interpolation alpha keeps advancing from the real clock.
    const cap = settings().maxFps;
    let drawFrame = true;
    if (cap > 0) {
      if (now - this.lastDraw < 1000 / cap - 0.25) drawFrame = false;
      else this.lastDraw = now;
    }
    if (drawFrame) {
      const alpha = world.deploying || world.outcome ? 1 : Math.min(this.accumulator / TICK_DT, 1);
      const clock = now / 1000;
      renderer.draw(world, cam, prev, alpha, commander.selected, clock, (c, view) => {
        if (world.deploying) this.drawZone(c);
        this.net.overlay?.(c, view, cam);
      });
      if (now - this.lastDust > 70 && !world.deploying) {
        this.lastDust = now;
        for (const g of world.groups) {
          if (g.stance !== "move" && g.stance !== "attack" && g.stance !== "retreat") continue;
          const p = presenceOf(world, g, this.player, prev);
          if (!isMoving(p)) continue;
          renderer.kickDust(p.x, p.y, clock, Math.max(18, Math.min(g.radius, p.spread * 2 + 8)), g.id);
        }
      }
      drawInk(ctx, renderer.ground(cam), pen.points, commander.ghost, commander.pendingRail, pen.rejected, now);
      this.drawCompass(ctx);
    }

    this.hudTimer += dtReal;
    if (this.hudTimer > 0.5) {
      this.hudTimer = 0;
      if (this.showDebug) this.cachedHash = hashWorld(world);
    }
    this.drawHud();
    this.raf = this.env.win.requestAnimationFrame(this.frame);
  };

  /** Your deployment ground, outlined on the terrain while you set out. */
  private drawZone(ctx: CanvasRenderingContext2D): void {
    const z = this.myZone;
    if (!z) return;
    const proj = this.renderer.ground(this.cam);
    const T = TILE_SIZE;
    const pts: [number, number][] = [];
    const edge = (x0: number, y0: number, x1: number, y1: number): void => {
      const n = Math.max(1, Math.round(Math.hypot(x1 - x0, y1 - y0) / (T / 2)));
      for (let i = 0; i < n; i++) pts.push(proj.at(x0 + ((x1 - x0) * i) / n, y0 + ((y1 - y0) * i) / n));
    };
    const X0 = z.x * T + 1, Y0 = z.y * T + 1, X1 = (z.x + z.w) * T - 1, Y1 = (z.y + z.h) * T - 1;
    edge(X0, Y0, X1, Y0); edge(X1, Y0, X1, Y1); edge(X1, Y1, X0, Y1); edge(X0, Y1, X0, Y0);
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
    ctx.closePath();
    ctx.fillStyle = "rgba(255, 244, 200, 0.10)";
    ctx.fill();
    ctx.strokeStyle = "rgba(255, 236, 170, 0.9)";
    ctx.lineWidth = 2.5;
    ctx.setLineDash([10, 6]);
    ctx.stroke();
    ctx.restore();
  }

  /** A small voxel-styled compass in the corner: which way north is now. */
  private drawCompass(ctx: CanvasRenderingContext2D): void {
    const cx = this.cam.viewW - 46;
    const cy = 46;
    ctx.save();
    ctx.fillStyle = "rgba(30, 26, 20, 0.45)";
    ctx.fillRect(cx - 30 + 3, cy - 30 + 3, 60, 60);
    ctx.fillStyle = "rgba(246, 238, 216, 0.92)";
    ctx.fillRect(cx - 30, cy - 30, 60, 60);
    ctx.font = "700 12px ui-monospace, Menlo, monospace";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    for (let i = 0; i < 4; i++) {
      // World direction i (N, E, S, W) on screen.
      const wx = [0, 1, 0, -1][i];
      const wy = [-1, 0, 1, 0][i];
      const a = this.cam.project(this.cam.x + wx * 100, this.cam.y + wy * 100, this.cam.focusZ);
      const ang = Math.atan2(a.sy - this.cam.viewH / 2, a.sx - this.cam.viewW / 2);
      ctx.fillStyle = i === 0 ? "#a3362a" : "#3b3024";
      ctx.fillText(COMPASS[i], cx + Math.cos(ang) * 19, cy + Math.sin(ang) * 19);
    }
    ctx.fillStyle = "#3b3024";
    ctx.fillRect(cx - 2, cy - 2, 4, 4);
    ctx.restore();
  }

  private drawHud(): void {
    const { world, pen, cam } = this;
    const t = world.tick / TICK_RATE;
    const left = Math.max(0, world.duration - t);
    const men = world.soldiersOf(this.player).length;
    const morale = world.armyMorale(this.player);
    const clock = String(Math.floor(left / 60)).padStart(2, "0") + ":" + String(Math.floor(left % 60)).padStart(2, "0");
    const bars = 20;
    const filled = Math.round(morale * bars);
    const lines: string[] = [];
    const status = this.net.status?.() ?? null;
    if (status) lines.push(status, "");
    else if (this.net.stalled() && !world.deploying && !world.outcome) lines.push("waiting for opponent…", "");
    lines.push(clock + "   " + men + " men", "█".repeat(filled) + "░".repeat(bars - filled) + " " + (morale * 100).toFixed(0) + "%");
    const v = world.victory;
    if (v.mode === "objectives") {
      lines.push("holding " + world.pointsHeldBy(this.player) + "/" + world.controlPoints.length + "   " +
        Math.floor(world.holdSeconds[this.player]) + "s of " + v.holdToWin + "s");
    } else if (v.mode === "points") {
      lines.push(Math.floor(world.points[this.player]) + " / " + v.target + " pts   holding " +
        world.pointsHeldBy(this.player) + "/" + world.controlPoints.length);
    }
    if (world.deploying) {
      lines.push("", "loop men to pick them up - drag to place", "glyph to form up - Q/E turn the view", "READY when set out");
    } else if (world.outcome) {
      lines.push("", world.outcome.winner === this.player ? "VICTORY" : world.outcome.winner < 0 ? "DRAW" : "DEFEAT");
    } else if (this.lastBreak && performance.now() - this.lastBreakAt < BREAK_NOTICE_MS) {
      lines.push("", this.lastBreak);
    } else if (this.turnNote && performance.now() - this.turnNoteAt < 2500) {
      lines.push("", this.turnNote);
    } else if (pen.lastAction) lines.push("", pen.lastAction);
    if (this.showDebug) {
      lines.push("", "tick " + world.tick + "  " + this.cachedHash, "groups " + world.groups.length + "  fps " + this.fps.toFixed(0),
        "zoom " + cam.zoom.toFixed(2) + "  turn " + cam.quarter);
    }
    this.env.hud.textContent = lines.join("\n");
  }
}
