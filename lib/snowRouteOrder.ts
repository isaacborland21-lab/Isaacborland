// Pure logic for the snow Manage tab: what order to plow a route in, and when.
// No database, no Next.js, so the API routes and the browser can share it.
import { metersBetween } from "./snow";

export type OrderSpot = { id: number; lat: number | null; lng: number | null; by_time?: string | null };
type Pinned = { id: number; lat: number; lng: number };

/** "HH:MM" in 24-hour time, or null when blank. `ok: false` for anything else. */
export function cleanTime(v: unknown): { ok: true; time: string | null } | { ok: false } {
  if (v === null || v === undefined || v === "") return { ok: true, time: null };
  if (typeof v !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) return { ok: false };
  return { ok: true, time: v };
}

/** "05:30" -> "5:30 AM" */
export function fmtTime(t: string): string {
  const [h, m] = t.split(":").map(Number);
  return `${h % 12 || 12}:${String(m).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
}

const isPinned = (s: OrderSpot): s is OrderSpot & Pinned => s.lat !== null && s.lng !== null;
const dist = (a: Pinned, b: Pinned) => metersBetween(a.lat, a.lng, b.lat, b.lng);

/** Straight-line metres from stop to stop, in the order given. Spots without a pin are skipped. */
export function pathMeters(spots: OrderSpot[]): number {
  const p = spots.filter(isPinned);
  let m = 0;
  for (let i = 1; i < p.length; i++) m += dist(p[i - 1], p[i]);
  return m;
}

/** Short open path through `stops`, leaving from `from`: nearest next stop, then untangle and shift stops until it stops improving. */
function shortPath(from: Pinned, stops: Pinned[]): Pinned[] {
  const left = [...stops];
  let path: Pinned[] = [from];
  while (left.length) {
    const at = path[path.length - 1];
    let best = 0;
    for (let i = 1; i < left.length; i++) if (dist(at, left[i]) < dist(at, left[best])) best = i;
    path.push(left.splice(best, 1)[0]);
  }
  const len = (p: Pinned[]) => p.reduce((m, x, i) => (i ? m + dist(p[i - 1], x) : 0), 0);
  let cur = len(path);
  // Big lists get fewer passes so a phone never stalls; routes are normally a dozen spots.
  for (let pass = 0, max = path.length > 120 ? 0 : path.length > 40 ? 4 : 30, better = true; better && pass < max; pass++) {
    better = false;
    const consider = (next: Pinned[]) => {
      const l = len(next);
      if (l < cur - 0.5) {
        path = next;
        cur = l;
        better = true;
      }
    };
    for (let i = 1; i < path.length; i++) {
      for (let j = 1; j < path.length; j++) {
        if (j > i) consider([...path.slice(0, i), ...path.slice(i, j + 1).reverse(), ...path.slice(j + 1)]);
        if (j !== i) {
          const next = [...path];
          const [x] = next.splice(i, 1);
          next.splice(j, 0, x);
          consider(next);
        }
      }
    }
  }
  return path.slice(1);
}

/**
 * A shorter order for a route. Spots with a "done by" time go first, earliest time first; within the same time,
 * and for everything after, it picks the shortest straight-line run. With no times set, the current first stop
 * stays first. Spots without a pin keep their order at the end of their group.
 */
export function optimizeOrder(spots: OrderSpot[]): number[] {
  const times = Array.from(new Set(spots.map((s) => s.by_time || ""))).sort((a, b) => (a === "" ? 1 : b === "" ? -1 : a.localeCompare(b)));
  const out: number[] = [];
  let at: Pinned | null = null;
  for (const t of times) {
    const group = spots.filter((s) => (s.by_time || "") === t);
    const pinned: Pinned[] = group.filter(isPinned);
    if (pinned.length) {
      let run: Pinned[];
      if (at) run = shortPath(at, pinned);
      else run = [pinned[0], ...shortPath(pinned[0], pinned.slice(1))];
      out.push(...run.map((p) => p.id));
      at = run[run.length - 1];
    }
    out.push(...group.filter((s) => !isPinned(s)).map((s) => s.id));
  }
  // Never hand back something longer than what they had, unless the times force it.
  const byId = new Map(spots.map((s) => [s.id, s]));
  const timesOk = spots.every((s, i) => i === 0 || (spots[i - 1].by_time || "99") <= (s.by_time || "99"));
  if (timesOk && pathMeters(out.map((id) => byId.get(id)!)) >= pathMeters(spots) - 1) return spots.map((s) => s.id);
  return out;
}
