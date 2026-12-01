/**
 * Drawing on the ground in the iso view. Every overlay -- a pen stroke, an
 * order's path, a selection ring, a ghost -- is a set of world points that
 * belong ON the terrain, so each is projected at the height of the ground
 * under it, not on a flat plane that would drift off every hill.
 */

import type { IsoCamera } from "./iso-camera.ts";
import { ISO_K } from "./iso-camera.ts";

const SQRT2 = Math.SQRT2;

export class GroundProj {
  readonly cam: IsoCamera;
  private readonly heightAt: (x: number, y: number) => number;

  constructor(cam: IsoCamera, heightAt: (x: number, y: number) => number) {
    this.cam = cam;
    this.heightAt = heightAt;
  }

  /** Pixels per world unit along the ground at the current zoom. */
  get k(): number {
    return ISO_K * this.cam.zoom;
  }

  /** The old camera's zoom, for code that sized marks by it. */
  get zoom(): number {
    return this.cam.zoom;
  }

  /** A world point on the ground, in screen pixels, offset by (ox, oy) px. */
  at(x: number, y: number, ox = 0, oy = 0): [number, number] {
    const p = this.cam.project(x, y, this.heightAt(x, y));
    return [p.sx + ox, p.sy + oy];
  }

  /** A world point `z` above the ground under it. */
  above(x: number, y: number, z: number): [number, number] {
    const p = this.cam.project(x, y, this.heightAt(x, y) + z);
    return [p.sx, p.sy];
  }

  ground(x: number, y: number): number {
    return this.heightAt(x, y);
  }

  /**
   * Add a circle of world radius r lying on the ground at (x, y) to the
   * current path: an ellipse twice as wide as it is tall, whatever the turn.
   * `minPx` keeps it legible when zoomed far out.
   */
  ring(ctx: CanvasRenderingContext2D, x: number, y: number, r: number, minPx = 0): void {
    const [sx, sy] = this.at(x, y);
    const rx = Math.max(minPx, r * this.k * SQRT2);
    ctx.moveTo(sx + rx, sy);
    ctx.ellipse(sx, sy, rx, rx / 2, 0, 0, Math.PI * 2);
  }

  /** Is a screen point inside the view, with a margin? */
  onScreen(sx: number, sy: number, margin = 64): boolean {
    return sx > -margin && sy > -margin && sx < this.cam.viewW + margin && sy < this.cam.viewH + margin;
  }
}
