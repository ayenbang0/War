/**
 * Voxel models: small 3D grids of coloured cubes, built in code.
 *
 * There are no art assets in this project and there still aren't: every
 * soldier, horse, tree and flag is a handful of `box()` calls. A model faces
 * +x (the sim's facing 0 is east), y runs across its body (left to right as it
 * faces), z is up. Cell 0 is empty; any other cell is an index into the
 * model's palette, where two slots are special and recoloured per side:
 * TEAM (the coat) and TEAM_DARK (trim, shadowed cloth).
 */

export const EMPTY = 0;
/** Recoloured to the side's coat colour at raster time. */
export const TEAM = 1;
/** Recoloured to the side's darker trim at raster time. */
export const TEAM_DARK = 2;

export type Rgb = readonly [number, number, number];

export class VoxelModel {
  readonly sx: number;
  readonly sy: number;
  readonly sz: number;
  readonly cells: Uint8Array;
  /** Palette: index 0 unused, 1 and 2 are TEAM / TEAM_DARK placeholders. */
  readonly palette: Rgb[] = [[0, 0, 0], [255, 0, 255], [128, 0, 128]];
  private readonly lookup = new Map<string, number>();
  /** Glowing cells (a mage's staff, a torch) are drawn unshaded. */
  readonly glow = new Set<number>();

  constructor(sx: number, sy: number, sz: number) {
    this.sx = sx;
    this.sy = sy;
    this.sz = sz;
    this.cells = new Uint8Array(sx * sy * sz);
  }

  /** Palette index for a hex colour, or TEAM / TEAM_DARK passed straight through. */
  colour(c: string | number): number {
    if (typeof c === "number") return c;
    let i = this.lookup.get(c);
    if (i !== undefined) return i;
    const n = parseInt(c.slice(1), 16);
    this.palette.push([(n >> 16) & 255, (n >> 8) & 255, n & 255]);
    i = this.palette.length - 1;
    this.lookup.set(c, i);
    return i;
  }

  inside(x: number, y: number, z: number): boolean {
    return x >= 0 && y >= 0 && z >= 0 && x < this.sx && y < this.sy && z < this.sz;
  }

  get(x: number, y: number, z: number): number {
    return this.inside(x, y, z) ? this.cells[x + y * this.sx + z * this.sx * this.sy] : EMPTY;
  }

  set(x: number, y: number, z: number, c: string | number): void {
    if (!this.inside(x, y, z)) return;
    this.cells[x + y * this.sx + z * this.sx * this.sy] = c === EMPTY ? EMPTY : this.colour(c);
  }

  /** Fill the inclusive box [x0..x1] x [y0..y1] x [z0..z1]. */
  box(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, c: string | number): this {
    for (let z = Math.min(z0, z1); z <= Math.max(z0, z1); z++) {
      for (let y = Math.min(y0, y1); y <= Math.max(y0, y1); y++) {
        for (let x = Math.min(x0, x1); x <= Math.max(x0, x1); x++) this.set(x, y, z, c);
      }
    }
    return this;
  }

  /** A single cell, optionally glowing. */
  dot(x: number, y: number, z: number, c: string | number, glow = false): this {
    this.set(x, y, z, c);
    if (glow && this.inside(x, y, z)) this.glow.add(x + y * this.sx + z * this.sx * this.sy);
    return this;
  }

  /** A straight line of cells from a to b (inclusive), for spears, staves and bows. */
  line(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, c: string | number): this {
    const n = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0), Math.abs(z1 - z0), 1);
    for (let i = 0; i <= n; i++) {
      const t = i / n;
      this.set(Math.round(x0 + (x1 - x0) * t), Math.round(y0 + (y1 - y0) * t), Math.round(z0 + (z1 - z0) * t), c);
    }
    return this;
  }

  /** Number of filled cells (tests, and a guard against empty models). */
  filled(): number {
    let n = 0;
    for (const c of this.cells) if (c !== EMPTY) n++;
    return n;
  }
}

/** Mix a colour toward another by t (0..1). */
export function mix(a: Rgb, b: Rgb, t: number): [number, number, number] {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

export function rgbCss(c: readonly number[], k = 1): string {
  return "rgb(" + Math.round(Math.min(255, c[0] * k)) + "," + Math.round(Math.min(255, c[1] * k)) + "," +
    Math.round(Math.min(255, c[2] * k)) + ")";
}
