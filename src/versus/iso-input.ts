/**
 * Input for the iso battle: the pen and the camera.
 *
 * The pen is the story's pen with one change: a pointer sample lands on the
 * ground actually under it (hills included), not on a flat plane. The
 * Commander that reads the strokes is the story's, unchanged.
 *
 * The camera: right or middle drag pans, the wheel zooms about the pointer,
 * W/A/S/D and the arrow keys pan along the SCREEN (up is always up), Q and E
 * turn the view a quarter, Z and X zoom (the number row and - = are ability
 * slots), and the pointer at the window's edge pans.
 */

import type { Point } from "../input/gestures.ts";
import type { Commander } from "../input/commander.ts";
import { cue } from "../audio/sound.ts";
import type { IsoCamera } from "./iso-camera.ts";

const MIN_SAMPLE_DISTANCE = 4;
const MAX_POINTS = 600;

export class IsoPen {
  drawing = false;
  points: Point[] = [];
  lastAction = "";
  rejected: { points: Point[]; why: string; at: number } | null = null;

  private readonly canvas: HTMLCanvasElement;
  private readonly cam: IsoCamera;
  private readonly commander: Commander;
  private pointerId: number | null = null;
  private enabled = true;

  constructor(canvas: HTMLCanvasElement, cam: IsoCamera, commander: Commander) {
    this.canvas = canvas;
    this.cam = cam;
    this.commander = commander;
    canvas.addEventListener("pointerdown", this.onDown);
    canvas.addEventListener("pointermove", this.onMove);
    canvas.addEventListener("pointerup", this.onUp);
    canvas.addEventListener("pointercancel", this.onCancel);
  }

  dispose(): void {
    this.cancelStroke();
    this.canvas.removeEventListener("pointerdown", this.onDown);
    this.canvas.removeEventListener("pointermove", this.onMove);
    this.canvas.removeEventListener("pointerup", this.onUp);
    this.canvas.removeEventListener("pointercancel", this.onCancel);
  }

  setEnabled(on: boolean): void {
    if (!on) this.cancelStroke();
    this.enabled = on;
  }

  private toWorld(e: PointerEvent): Point {
    const rect = this.canvas.getBoundingClientRect();
    return this.cam.screenToGround(e.clientX - rect.left, e.clientY - rect.top);
  }

  private onDown = (e: PointerEvent): void => {
    if (e.button !== 0 || !this.enabled) return;
    e.preventDefault();
    this.drawing = true;
    this.pointerId = e.pointerId;
    this.points = [this.toWorld(e)];
    try {
      this.canvas.setPointerCapture(e.pointerId);
    } catch {
      /* not a live pointer; the stroke still works */
    }
    this.commander.update(this.points);
  };

  private onMove = (e: PointerEvent): void => {
    if (!this.drawing || e.pointerId !== this.pointerId) return;
    const p = this.toWorld(e);
    const last = this.points[this.points.length - 1];
    if (Math.hypot(p.x - last.x, p.y - last.y) < MIN_SAMPLE_DISTANCE) return;
    if (this.points.length < MAX_POINTS) this.points.push(p);
    this.commander.update(this.points);
  };

  private onUp = (e: PointerEvent): void => {
    if (!this.drawing || e.pointerId !== this.pointerId) return;
    this.release(e.pointerId);
    const stroke = this.points;
    this.lastAction = this.commander.commit(stroke);
    this.rejected = this.commander.rejected && stroke.length > 1
      ? { points: stroke, why: this.lastAction, at: performance.now() }
      : null;
    cue(this.rejected ? "refused" : stroke.length > 1 ? "stroke" : "click");
    this.points = [];
  };

  private onCancel = (e: PointerEvent): void => {
    if (e.pointerId !== this.pointerId) return;
    this.release(e.pointerId);
    this.points = [];
    this.commander.cancel();
  };

  cancelStroke(): boolean {
    if (!this.drawing) return false;
    if (this.pointerId !== null) this.release(this.pointerId);
    this.drawing = false;
    this.points = [];
    this.commander.cancel();
    this.lastAction = "cancelled";
    return true;
  }

  private release(id: number): void {
    this.drawing = false;
    this.pointerId = null;
    try {
      if (this.canvas.hasPointerCapture(id)) this.canvas.releasePointerCapture(id);
    } catch {
      /* nothing to release */
    }
  }
}

const KEY_PAN_SPEED = 900;
const EDGE_MARGIN = 18;
const EDGE_PAN_SPEED = 700;
const ZOOM_STEP = 1.0015;
const KEY_ZOOM_RATE = 2.6;

const PAN_KEYS: ReadonlySet<string> = new Set([
  "KeyW", "KeyA", "KeyS", "KeyD", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "KeyZ", "KeyX",
]);

export class IsoControls {
  private keys = new Set<string>();
  private pointerX = 0;
  private pointerY = 0;
  private pointerInside = false;
  private drag: { pointerId: number; lastX: number; lastY: number } | null = null;
  private enabled = true;
  /** Called after a quarter turn, so the view can say which way north is. */
  onTurn: () => void = () => {};

  private readonly cam: IsoCamera;
  private readonly canvas: HTMLCanvasElement;

  constructor(canvas: HTMLCanvasElement, cam: IsoCamera) {
    this.cam = cam;
    this.canvas = canvas;
    canvas.addEventListener("pointerdown", this.onPointerDown);
    canvas.addEventListener("pointermove", this.onPointerMove);
    canvas.addEventListener("pointerup", this.onPointerUp);
    canvas.addEventListener("pointercancel", this.onPointerUp);
    canvas.addEventListener("pointerleave", this.onPointerLeave);
    canvas.addEventListener("wheel", this.onWheel, { passive: false });
    canvas.addEventListener("contextmenu", this.onContextMenu);
  }

  dispose(): void {
    this.endDrag();
    this.releaseAll();
    const c = this.canvas;
    c.removeEventListener("pointerdown", this.onPointerDown);
    c.removeEventListener("pointermove", this.onPointerMove);
    c.removeEventListener("pointerup", this.onPointerUp);
    c.removeEventListener("pointercancel", this.onPointerUp);
    c.removeEventListener("pointerleave", this.onPointerLeave);
    c.removeEventListener("wheel", this.onWheel);
    c.removeEventListener("contextmenu", this.onContextMenu);
  }

  setEnabled(on: boolean): void {
    if (!on) {
      this.releaseAll();
      this.endDrag();
      this.pointerInside = false;
    }
    this.enabled = on;
  }

  /** A key for the camera? Q and E turn at once; the rest are held. */
  keyDown(code: string, repeat: boolean): boolean {
    if (!this.enabled) return false;
    if (code === "KeyQ" || code === "KeyE") {
      if (!repeat) {
        this.turn(code === "KeyQ" ? -1 : 1);
      }
      return true;
    }
    if (!PAN_KEYS.has(code)) return false;
    this.keys.add(code);
    return true;
  }

  /** Turn the view a quarter about the point in the middle of the screen. */
  turn(dir: 1 | -1): void {
    const mid = this.cam.screenToGround(this.cam.viewW / 2, this.cam.viewH / 2);
    this.cam.rotate(dir);
    this.cam.x = mid.x;
    this.cam.y = mid.y;
    this.cam.setViewport(this.cam.viewW, this.cam.viewH);
    this.onTurn();
  }

  keyUp(code: string): void {
    this.keys.delete(code);
  }

  releaseAll(): void {
    this.keys.clear();
  }

  private onPointerDown = (e: PointerEvent): void => {
    if (e.button !== 1 && e.button !== 2) return;
    if (!this.enabled) return;
    e.preventDefault();
    this.drag = { pointerId: e.pointerId, lastX: e.clientX, lastY: e.clientY };
    this.canvas.classList.add("panning");
    try {
      this.canvas.setPointerCapture(e.pointerId);
    } catch {
      /* synthetic pointer */
    }
  };

  private onPointerMove = (e: PointerEvent): void => {
    this.pointerX = e.clientX;
    this.pointerY = e.clientY;
    this.pointerInside = this.enabled;
    const d = this.drag;
    if (!d || e.pointerId !== d.pointerId) return;
    this.cam.panByScreen(e.clientX - d.lastX, e.clientY - d.lastY);
    d.lastX = e.clientX;
    d.lastY = e.clientY;
  };

  private onPointerUp = (e: PointerEvent): void => {
    if (this.drag && e.pointerId === this.drag.pointerId) this.endDrag();
  };

  private onPointerLeave = (): void => {
    this.pointerInside = false;
  };

  private onContextMenu = (e: Event): void => {
    e.preventDefault();
  };

  private endDrag(): void {
    const d = this.drag;
    if (!d) return;
    this.drag = null;
    this.canvas.classList.remove("panning");
    try {
      if (this.canvas.hasPointerCapture(d.pointerId)) this.canvas.releasePointerCapture(d.pointerId);
    } catch {
      /* nothing to release */
    }
  }

  private onWheel = (e: WheelEvent): void => {
    e.preventDefault();
    if (!this.enabled) return;
    const rect = this.canvas.getBoundingClientRect();
    this.cam.zoomAt(e.clientX - rect.left, e.clientY - rect.top, Math.pow(ZOOM_STEP, -e.deltaY));
  };

  update(dt: number): void {
    if (!this.enabled) return;
    const k = this.keys;
    let dx = 0;
    let dy = 0;
    if (k.has("KeyA") || k.has("ArrowLeft")) dx -= 1;
    if (k.has("KeyD") || k.has("ArrowRight")) dx += 1;
    if (k.has("KeyW") || k.has("ArrowUp")) dy -= 1;
    if (k.has("KeyS") || k.has("ArrowDown")) dy += 1;
    let zoom = 0;
    if (k.has("KeyZ")) zoom += 1;
    if (k.has("KeyX")) zoom -= 1;
    if (zoom !== 0) this.cam.zoomAt(this.cam.viewW / 2, this.cam.viewH / 2, Math.pow(KEY_ZOOM_RATE, zoom * dt));
    if (dx !== 0 || dy !== 0) this.cam.panScreenDir(dx, dy, (KEY_PAN_SPEED * dt) / this.cam.zoom);
    if (this.pointerInside && !this.drag) {
      let ex = 0;
      let ey = 0;
      if (this.pointerX < EDGE_MARGIN) ex -= 1;
      if (this.pointerX > this.cam.viewW - EDGE_MARGIN) ex += 1;
      if (this.pointerY < EDGE_MARGIN) ey -= 1;
      if (this.pointerY > this.cam.viewH - EDGE_MARGIN) ey += 1;
      if (ex !== 0 || ey !== 0) this.cam.panScreenDir(ex, ey, (EDGE_PAN_SPEED * dt) / this.cam.zoom);
    }
  }
}
