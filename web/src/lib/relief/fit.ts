/**
 * Get any relief STL ready to carve without asking the user anything:
 *  - the thinnest side becomes the carving depth (Z), with the carved face pointing up;
 *  - it starts at the STL's own size (1 unit = 1 mm), turned 90° on the board only when it needs to be;
 *  - "fit to board" respects the board's width, length and thickness.
 */

import { bboxFromVertices } from "../stl";

/** Room kept clear around the design: saw groove (1.5 mm) + a little wood to hold. */
export const EDGE_ALLOWANCE_MM = 4.5;
/** Extra cut below the design for the saw groove + skim (see reliefCam floorBelow/topSkim). */
export const EXTRA_DEPTH_MM = 0.6;
/** Wood that must stay under the deepest cut. */
export const MIN_FLOOR_MM = 1.5;

export type Oriented = {
  /** Mesh with min corner at the origin, relief facing +Z (native units/scale). */
  vertices: Float32Array;
  size: { x: number; y: number; z: number };
  /** What was done, in plain words, if anything. */
  note: string | null;
};

function permute(v: Float32Array, order: [number, number, number], flip: boolean): Float32Array {
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i += 3) {
    const x = v[i + order[0]],
      y = v[i + order[1]],
      z = v[i + order[2]];
    out[i] = x;
    out[i + 1] = flip ? -y : y;
    out[i + 2] = flip ? -z : z;
  }
  return out;
}

/** Area-weighted sum of triangle normals along Z: > 0 means the surface mostly faces up. */
function upFacing(v: Float32Array): number {
  let s = 0;
  for (let t = 0; t + 8 < v.length; t += 9) {
    const ax = v[t + 3] - v[t],
      ay = v[t + 4] - v[t + 1];
    const bx = v[t + 6] - v[t],
      by = v[t + 7] - v[t + 1];
    s += ax * by - ay * bx; // 2 × projected area, signed by facing
  }
  return s;
}

function normalize(v: Float32Array): { vertices: Float32Array; size: Oriented["size"] } {
  const bb = bboxFromVertices(v);
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i += 3) {
    out[i] = v[i] - bb.min[0];
    out[i + 1] = v[i + 1] - bb.min[1];
    out[i + 2] = v[i + 2] - bb.min[2];
  }
  return {
    vertices: out,
    size: { x: bb.max[0] - bb.min[0], y: bb.max[1] - bb.min[1], z: bb.max[2] - bb.min[2] },
  };
}

/**
 * How flat each side of a solid is: the share of its outline (0 to 1) that sits at one height,
 * seen from above and from below. A flat back is close to 1; a carved face is much lower.
 */
export function flatShares(v: Float32Array): { top: number; bottom: number } {
  const { min, max } = bboxFromVertices(v);
  const depth = max[2] - min[2];
  const res = Math.max(max[0] - min[0], max[1] - min[1]) / 300;
  if (!(depth > 0) || !(res > 0)) return { top: 1, bottom: 1 };
  const w = Math.floor((max[0] - min[0]) / res) + 1;
  const h = Math.floor((max[1] - min[1]) / res) + 1;
  const hi = new Float32Array(w * h).fill(-Infinity);
  const lo = new Float32Array(w * h).fill(Infinity);
  // Sample at pixel centres only, so side walls and stray edges don't count as surface.
  for (let t = 0; t + 8 < v.length; t += 9) {
    const ax = (v[t] - min[0]) / res - 0.5,
      ay = (v[t + 1] - min[1]) / res - 0.5,
      az = v[t + 2];
    const bx = (v[t + 3] - min[0]) / res - 0.5,
      by = (v[t + 4] - min[1]) / res - 0.5,
      bz = v[t + 5];
    const cx = (v[t + 6] - min[0]) / res - 0.5,
      cy = (v[t + 7] - min[1]) / res - 0.5,
      cz = v[t + 8];
    const i0 = Math.max(0, Math.ceil(Math.min(ax, bx, cx)));
    const i1 = Math.min(w - 1, Math.floor(Math.max(ax, bx, cx)));
    const j0 = Math.max(0, Math.ceil(Math.min(ay, by, cy)));
    const j1 = Math.min(h - 1, Math.floor(Math.max(ay, by, cy)));
    if (i0 > i1 || j0 > j1) continue;
    const area = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
    if (Math.abs(area) < 1e-12) continue;
    for (let j = j0; j <= j1; j++) {
      for (let i = i0; i <= i1; i++) {
        const w0 = ((bx - i) * (cy - j) - (by - j) * (cx - i)) / area;
        const w1 = ((cx - i) * (ay - j) - (cy - j) * (ax - i)) / area;
        const w2 = 1 - w0 - w1;
        if (w0 < -1e-6 || w1 < -1e-6 || w2 < -1e-6) continue;
        const z = w0 * az + w1 * bz + w2 * cz;
        const k = j * w + i;
        if (z > hi[k]) hi[k] = z;
        if (z < lo[k]) lo[k] = z;
      }
    }
  }
  const share = (side: Float32Array) => {
    const bins = new Uint32Array(202); // each 0.5% of the depth, plus a spare at the end
    let n = 0;
    for (const z of side) {
      if (!Number.isFinite(z)) continue;
      bins[Math.max(0, Math.min(200, Math.floor(((z - min[2]) / depth) * 200)))]++;
      n++;
    }
    // Two neighbouring bins together, so a flat side on the line between them still counts.
    let best = 0;
    for (let b = 0; b <= 200; b++) best = Math.max(best, bins[b] + bins[b + 1]);
    return n > 0 ? best / n : 1;
  };
  return { top: share(hi), bottom: share(lo) };
}

/** The top must be at least this flat, and the underside at most this flat, to flip a solid. */
const FLAT_BACK = 0.9;
const CARVED_FACE = 0.75;

export function orientForCarving(raw: Float32Array): Oriented {
  const bb = bboxFromVertices(raw);
  const ext = [bb.max[0] - bb.min[0], bb.max[1] - bb.min[1], bb.max[2] - bb.min[2]];
  const thin = ext.indexOf(Math.min(...ext));
  // Cyclic permutations keep the model from being mirrored.
  const order: [number, number, number] = thin === 2 ? [0, 1, 2] : thin === 0 ? [1, 2, 0] : [2, 0, 1];
  let v = permute(raw, order, false);
  let note: string | null = thin === 2 ? null : "Turned the model so its carved face points up.";
  // A one-sided relief has a clear facing. A closed solid sums to ~0 (front and back cancel out),
  // so look for its flat back instead, and leave it as is unless that is clearly on top.
  const facing = upFacing(v);
  let total = 0;
  for (let t = 0; t + 8 < v.length; t += 9) {
    const ax = v[t + 3] - v[t],
      ay = v[t + 4] - v[t + 1];
    const bx = v[t + 6] - v[t],
      by = v[t + 7] - v[t + 1];
    total += Math.abs(ax * by - ay * bx);
  }
  let faceDown = total > 0 && facing < -0.2 * total;
  if (total > 0 && Math.abs(facing) <= 0.2 * total) {
    const flat = flatShares(v);
    faceDown = flat.top >= FLAT_BACK && flat.bottom <= CARVED_FACE;
  }
  if (faceDown) {
    v = permute(v, [0, 1, 2], true);
    note = "Flipped the model so its carved face points up.";
  }
  const n = normalize(v);
  return { ...n, note };
}

/** Turn the design 90° on the board (around Z). */
export function rotate90(o: Oriented): Oriented {
  const v = o.vertices;
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i += 3) {
    out[i] = -v[i + 1];
    out[i + 1] = v[i];
    out[i + 2] = v[i + 2];
  }
  return { ...normalize(out), note: o.note };
}

/**
 * Turn the design over, like turning a page: the other side faces up, the top stays at the top,
 * and nothing is mirrored. `turned` says whether `o` is shown turned 90° (see rotate90), so the
 * page turns around the board's front-to-back line either way. Flipping twice undoes it.
 */
export function flipOver(o: Oriented, turned: boolean): Oriented {
  const out = new Float32Array(o.vertices.length);
  for (let i = 0; i < out.length; i += 3) {
    out[i] = turned ? o.vertices[i] : -o.vertices[i];
    out[i + 1] = turned ? -o.vertices[i + 1] : o.vertices[i + 1];
    out[i + 2] = -o.vertices[i + 2];
  }
  return { ...normalize(out), note: "You flipped the model over." };
}

export type Board = { widthMm: number; lengthMm: number; thicknessMm: number };

/** Largest uniform scale that fits the board (or 0 if it can't fit at all). */
export function largestScale(size: Oriented["size"], board: Board): number {
  const w = board.widthMm - 2 * EDGE_ALLOWANCE_MM;
  const l = board.lengthMm - 2 * EDGE_ALLOWANCE_MM;
  const t = board.thicknessMm - MIN_FLOOR_MM - EXTRA_DEPTH_MM;
  if (w <= 0 || l <= 0 || t <= 0) return 0;
  return Math.min(w / size.x, l / size.y, size.z > 1e-6 ? t / size.z : Infinity);
}

/** Problems with carving at this scale, in plain words (empty = fits). */
export function fitProblems(size: Oriented["size"], scale: number, board: Board, fmt: (mm: number) => string): string[] {
  const out: string[] = [];
  const w = size.x * scale + 2 * EDGE_ALLOWANCE_MM;
  const l = size.y * scale + 2 * EDGE_ALLOWANCE_MM;
  const d = size.z * scale + EXTRA_DEPTH_MM + MIN_FLOOR_MM;
  if (w > board.widthMm + 1e-6) out.push(`It needs a board at least ${fmt(w)} wide.`);
  if (l > board.lengthMm + 1e-6) out.push(`It needs a board at least ${fmt(l)} long.`);
  if (d > board.thicknessMm + 1e-6) out.push(`It needs a board at least ${fmt(d)} thick.`);
  return out;
}

/**
 * Whether to start with the design turned 90°. At its own size it is turned only if it doesn't
 * fit the board as it is and does fit turned. If it fits neither way it has to be made smaller,
 * so it is turned when that lets it be carved bigger.
 */
export function shouldStartTurned(base: Oriented["size"], turned: Oriented["size"], board: Board): boolean {
  const asIs = largestScale(base, board),
    onSide = largestScale(turned, board);
  if (asIs >= 1) return false;
  if (onSide >= 1) return true;
  return onSide > asIs * 1.02;
}

/** 3018-PROVer travel; anything bigger can't be carved in one go. */
export const MACHINE_TRAVEL = { xMm: 300, yMm: 180 };
