// Eraser geometry for the plow plan drawing tool.
// Works in screen pixels (so "how close is the finger" matches what you see) while carrying each point's
// map coordinates along, so the parts of a stroke that survive keep their exact original positions.

/** A point on screen (x, y in container pixels) plus where it sits on the map (lng, lat). */
export type ErasePt = { x: number; y: number; lng: number; lat: number };
type XY = { x: number; y: number };

const dist = (a: XY, b: XY) => Math.hypot(a.x - b.x, a.y - b.y);

/** Shortest distance from p to the segment a-b. */
export function distToSegment(p: XY, a: XY, b: XY): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return dist(p, a);
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

/**
 * Erase the part of a line that lies within `reach` pixels of `p`.
 * Returns null when the line isn't touched (keep it as is). Otherwise returns the pieces that are left,
 * each with at least two points; an empty list means the whole line was erased.
 * Segments near the eraser are split into small steps first, so even a long straight line can be cut in
 * the middle instead of only at its ends.
 */
export function eraseLine(pts: ErasePt[], p: XY, reach: number, step = 3): ErasePt[][] | null {
  if (pts.length === 0) return null;
  let hit = dist(p, pts[0]) <= reach;
  for (let i = 1; !hit && i < pts.length; i++) hit = distToSegment(p, pts[i - 1], pts[i]) <= reach;
  if (!hit) return null;

  const dense: ErasePt[] = [pts[0]];
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1];
    const b = pts[i];
    const len = dist(a, b);
    if (len > step && distToSegment(p, a, b) <= reach) {
      const n = Math.ceil(len / step);
      for (let k = 1; k < n; k++) {
        const t = k / n;
        dense.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, lng: a.lng + (b.lng - a.lng) * t, lat: a.lat + (b.lat - a.lat) * t });
      }
    }
    dense.push(b);
  }

  const pieces: ErasePt[][] = [];
  let cur: ErasePt[] = [];
  const flush = () => {
    if (cur.length >= 2) pieces.push(cur);
    cur = [];
  };
  for (const q of dense) {
    if (dist(p, q) <= reach) flush();
    else cur.push(q);
  }
  flush();
  return pieces;
}

/** True when `p` is inside the ring or within `reach` pixels of its edge (boxes and ovals erase whole). */
export function polygonHit(ring: XY[], p: XY, reach: number): boolean {
  if (ring.length === 0) return false;
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[i];
    const b = ring[j];
    if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
    if (distToSegment(p, a, b) <= reach) return true;
  }
  return inside;
}
