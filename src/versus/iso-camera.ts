/**
 * The isometric camera for the versus battle.
 *
 * World space is the sim's: x east, y south, in world units (a tile is
 * TILE_SIZE = 32), plus a height z in the same units. The view is a classic
 * 2:1 isometric projection, turned in quarter steps (Q / E) so a player can
 * look round a hill or behind a wood.
 *
 *   (u, v) = world (x, y) rotated by the camera's yaw about the map centre
 *   screen x = (u - v)           * K * zoom
 *   screen y = ((u + v) / 2 - z) * K * zoom
 *
 * On the ground plane (z fixed) that is an affine map, so it inverts exactly:
 * the pen converts every pointer sample back to the ground, then corrects for
 * the hill under it (screenToGround) so a stroke drawn on a ridge lands where
 * it was drawn.
 */

export const ISO_K = 0.75;
export const ISO_MIN_ZOOM = 0.45;
export const ISO_MAX_ZOOM = 3.2;

/** A point on the ground plane, in world units. */
export type GroundPoint = { x: number; y: number };

export class IsoCamera {
  /** World point at the centre of the view (on the ground plane, z = focusZ). */
  x = 0;
  y = 0;
  /** Height of the ground at the focus, so the view centres on a hilltop properly. */
  focusZ = 0;
  zoom = 1;
  /** Quarter turns, 0..3. */
  quarter = 0;
  viewW = 1;
  viewH = 1;

  private readonly worldW: number;
  private readonly worldH: number;
  /** Height of the ground at a world point; used to land screen points on hills. */
  heightAt: (x: number, y: number) => number = () => 0;

  constructor(worldW: number, worldH: number) {
    this.worldW = worldW;
    this.worldH = worldH;
  }

  setViewport(w: number, h: number): void {
    this.viewW = w;
    this.viewH = h;
    this.clamp();
  }

  /** cos/sin of the yaw. Quarter turns keep these exact (0, 1, -1). */
  private cs(): [number, number] {
    switch (this.quarter & 3) {
      case 0: return [1, 0];
      case 1: return [0, 1];
      case 2: return [-1, 0];
      default: return [0, -1];
    }
  }

  /** The yaw in radians: what to subtract from a world facing to get a screen-relative one. */
  get yaw(): number {
    return (this.quarter & 3) * (Math.PI / 2);
  }

  private get scale(): number {
    return ISO_K * this.zoom;
  }

  /** World (x, y, z) to screen pixels. */
  project(x: number, y: number, z = 0): { sx: number; sy: number } {
    const [c, s] = this.cs();
    const dx = x - this.x;
    const dy = y - this.y;
    const u = dx * c + dy * s;
    const v = -dx * s + dy * c;
    const k = this.scale;
    return {
      sx: (u - v) * k + this.viewW / 2,
      sy: ((u + v) / 2 - (z - this.focusZ)) * k + this.viewH / 2,
    };
  }

  /** Depth key for painter's order: larger is nearer the viewer. */
  depth(x: number, y: number, z = 0): number {
    const [c, s] = this.cs();
    const u = x * c + y * s;
    const v = -x * s + y * c;
    return u + v + z * 0.01;
  }

  /** Screen pixels to the ground plane at height z (exact inverse of project). */
  screenToPlane(sx: number, sy: number, z = 0): GroundPoint {
    const k = this.scale;
    const a = (sx - this.viewW / 2) / k; // u - v
    const b = (sy - this.viewH / 2) / k + (z - this.focusZ); // (u + v) / 2
    const u = b + a / 2;
    const v = b - a / 2;
    const [c, s] = this.cs();
    // Inverse rotation.
    return { x: u * c - v * s + this.x, y: u * s + v * c + this.y };
  }

  /**
   * Screen pixels to the ground actually under them, hills included. A few
   * fixed-point rounds: guess the point at the last height, read the height
   * there, project again. Converges in two or three on this terrain.
   */
  screenToGround(sx: number, sy: number): GroundPoint {
    let z = this.focusZ;
    let p = this.screenToPlane(sx, sy, z);
    for (let i = 0; i < 4; i++) {
      const nz = this.heightAt(
        Math.min(this.worldW - 1, Math.max(0, p.x)),
        Math.min(this.worldH - 1, Math.max(0, p.y)),
      );
      if (Math.abs(nz - z) < 0.5) break;
      z = nz;
      p = this.screenToPlane(sx, sy, z);
    }
    return p;
  }

  /** Canvas transform that draws ground-plane world coordinates (at height z) in iso. */
  groundMatrix(z = 0): [number, number, number, number, number, number] {
    const [c, s] = this.cs();
    const k = this.scale;
    // screen = M * (x, y) + t, with u = c x + s y, v = -s x + c y.
    const a = (c + s) * k; // d sx / dx
    const b = (c - s) / 2 * k; // d sy / dx
    const cc = (s - c) * k; // d sx / dy
    const d = (s + c) / 2 * k; // d sy / dy
    const o = this.project(0, 0, z);
    return [a, b, cc, d, o.sx, o.sy];
  }

  panByScreen(dxScreen: number, dyScreen: number): void {
    const a = this.screenToPlane(this.viewW / 2, this.viewH / 2, this.focusZ);
    const b = this.screenToPlane(this.viewW / 2 + dxScreen, this.viewH / 2 + dyScreen, this.focusZ);
    this.x -= b.x - a.x;
    this.y -= b.y - a.y;
    this.clamp();
  }

  panByWorld(dx: number, dy: number): void {
    this.x += dx;
    this.y += dy;
    this.clamp();
  }

  /** Pan by keyboard in SCREEN directions (arrow up is always up the screen). */
  panScreenDir(dx: number, dy: number, worldUnits: number): void {
    const len = Math.hypot(dx, dy);
    if (len === 0) return;
    this.panByScreen((-dx / len) * worldUnits * this.scale, (-dy / len) * worldUnits * this.scale);
  }

  zoomAt(sx: number, sy: number, factor: number): void {
    const before = this.screenToPlane(sx, sy, this.focusZ);
    const next = Math.min(ISO_MAX_ZOOM, Math.max(ISO_MIN_ZOOM, this.zoom * factor));
    if (next === this.zoom) return;
    this.zoom = next;
    const after = this.screenToPlane(sx, sy, this.focusZ);
    this.x += before.x - after.x;
    this.y += before.y - after.y;
    this.clamp();
  }

  /** Turn a quarter about the centre of the view. */
  rotate(dir: 1 | -1): void {
    this.quarter = (this.quarter + dir + 4) & 3;
  }

  /** World-space bounding box of everything on screen (for culling), with a margin for tall things. */
  bounds(margin = 96): { x0: number; y0: number; x1: number; y1: number } {
    const pts = [
      this.screenToPlane(0, 0, -40), this.screenToPlane(this.viewW, 0, -40),
      this.screenToPlane(0, this.viewH, 140), this.screenToPlane(this.viewW, this.viewH, 140),
      this.screenToPlane(0, 0, 140), this.screenToPlane(this.viewW, this.viewH, -40),
    ];
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const p of pts) {
      x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y);
      x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y);
    }
    return { x0: x0 - margin, y0: y0 - margin, x1: x1 + margin, y1: y1 + margin };
  }

  /** Keep the focus on the map. Iso views always show some sky at the corners; that is fine. */
  private clamp(): void {
    this.x = Math.min(this.worldW, Math.max(0, this.x));
    this.y = Math.min(this.worldH, Math.max(0, this.y));
    this.focusZ = this.heightAt(
      Math.min(this.worldW - 1, Math.max(0, this.x)),
      Math.min(this.worldH - 1, Math.max(0, this.y)),
    );
  }
}
