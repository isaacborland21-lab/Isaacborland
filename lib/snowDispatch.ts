// Pure logic for Snow dispatch: assigning plow locations to crew and tracking what's done.
// No database, no Next.js — the API routes, the Snow tab and the tests all share this file, so keep it
// safe to load in the browser.
//
// A dispatch ROUTE is a named group of locations, optionally tied to a route PDF already uploaded in the
// Snow tab (pdf_route_id). A LOCATION is one spot the crew clears; it belongs to a route, can be assigned
// to a crew member, and moves todo -> in_progress -> done. The owner assigns (a whole route at once, or a
// single spot to balance the load); any snow crew can move a status on a spot assigned to them.

export const DISPATCH_STATUSES = ["todo", "in_progress", "done"] as const;
export type DispatchStatus = (typeof DISPATCH_STATUSES)[number];
export const STATUS_LABEL: Record<DispatchStatus, string> = { todo: "To do", in_progress: "In progress", done: "Done" };

// Snow conditions drive which plow plan the crew sees. The owner sets the current one for the day.
export const SNOW_TYPES = ["light", "heavy", "deep"] as const;
export type SnowType = (typeof SNOW_TYPES)[number];
export const SNOW_TYPE_LABEL: Record<SnowType, string> = { light: "Light", heavy: "Heavy", deep: '4"+' };
export function cleanSnowType(v: unknown): SnowType | null {
  return typeof v === "string" && (SNOW_TYPES as readonly string[]).includes(v) ? (v as SnowType) : null;
}

/** Sanitize a list of snow types (deduped, valid only). Used for the "skip this spot in these storms" set. */
export function cleanSnowTypes(v: unknown): SnowType[] {
  if (!Array.isArray(v)) return [];
  const out: SnowType[] = [];
  for (const x of v) {
    const t = cleanSnowType(x);
    if (t && !out.includes(t)) out.push(t);
  }
  return out;
}

/** Is this spot plowed in the given storm type? (Skipped only when the type is in its inactive list.) */
export function isActiveForType(loc: { inactive_types?: SnowType[] }, type: SnowType): boolean {
  return !(loc.inactive_types ?? []).includes(type);
}

// A plow plan is a GeoJSON FeatureCollection of lines/polygons drawn on the aerial map, each carrying a
// stroke color. Kept small and sanitized so a stored plan can't carry anything unexpected.
export type PlanFeature = {
  type: "Feature";
  geometry: { type: "LineString"; coordinates: [number, number][] } | { type: "Polygon"; coordinates: [number, number][][] };
  properties: { color: string; width: number };
};
export type PlanGeojson = { type: "FeatureCollection"; features: PlanFeature[] };
export const EMPTY_PLAN: PlanGeojson = { type: "FeatureCollection", features: [] };
export const PLOW_COLORS = ["#ff3b30", "#ffcc00", "#34c759", "#0a84ff", "#ffffff", "#000000"] as const;
// Highlighter brush: translucent so the lot shows through, rounded so swipes read as a highlight, not a pen.
export const PLOW_OPACITY = 0.5;
export const PLOW_WIDTHS = [10, 20, 34] as const; // brush sizes in screen px, used only while drawing
export const DEFAULT_PLOW_WIDTH = 20; // default brush, screen px
// A stroke's stored width is a GROUND width in metres, not pixels, so the highlight stays locked to the
// lot and scales as you zoom (a 6 m plow path always covers 6 m of ground).
export const DEFAULT_PLOW_METERS = 4;
export const MIN_PLOW_METERS = 0.3;
export const MAX_PLOW_METERS = 150;
export const MAX_PLAN_FEATURES = 60;
export const MAX_PLAN_POINTS = 2000; // per feature

function cleanWidth(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(MAX_PLOW_METERS, Math.max(MIN_PLOW_METERS, n)) : DEFAULT_PLOW_METERS;
}

const COLOR_RE = /^#[0-9a-fA-F]{6}$/;
function cleanCoord(c: unknown): [number, number] | null {
  if (!Array.isArray(c) || c.length < 2) return null;
  const lng = Number(c[0]);
  const lat = Number(c[1]);
  if (!Number.isFinite(lng) || !Number.isFinite(lat) || lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
  return [lng, lat];
}

/** Validate and trim a drawn plan to a safe shape. Returns EMPTY_PLAN for anything unusable. */
export function cleanPlanGeojson(v: unknown): PlanGeojson {
  const fc = v as { type?: unknown; features?: unknown };
  if (!fc || fc.type !== "FeatureCollection" || !Array.isArray(fc.features)) return EMPTY_PLAN;
  const out: PlanFeature[] = [];
  for (const raw of fc.features.slice(0, MAX_PLAN_FEATURES)) {
    const f = raw as { geometry?: { type?: unknown; coordinates?: unknown }; properties?: { color?: unknown; width?: unknown } };
    const color = typeof f?.properties?.color === "string" && COLOR_RE.test(f.properties.color) ? f.properties.color : "#ff3b30";
    const width = cleanWidth(f?.properties?.width);
    const gt = f?.geometry?.type;
    if (gt === "LineString") {
      const pts = (Array.isArray(f.geometry!.coordinates) ? f.geometry!.coordinates : []).slice(0, MAX_PLAN_POINTS).map(cleanCoord).filter((p): p is [number, number] => p !== null);
      if (pts.length >= 2) out.push({ type: "Feature", geometry: { type: "LineString", coordinates: pts }, properties: { color, width } });
    } else if (gt === "Polygon") {
      const ring0 = Array.isArray(f.geometry!.coordinates) ? (f.geometry!.coordinates as unknown[])[0] : null;
      const pts = (Array.isArray(ring0) ? ring0 : []).slice(0, MAX_PLAN_POINTS).map(cleanCoord).filter((p): p is [number, number] => p !== null);
      if (pts.length >= 3) out.push({ type: "Feature", geometry: { type: "Polygon", coordinates: [pts] }, properties: { color, width } });
    }
  }
  return { type: "FeatureCollection", features: out };
}

export const MAX_ROUTE_NAME = 80;
export const MAX_LOC_NAME = 160;
export const MAX_NOTES = 500;
export const MAX_ADDRESS = 200;
export const MAX_PHOTOS_PER_LOCATION = 8;
export const MAX_LOCATIONS_PER_ROUTE = 500;
export const MAX_IMPORT_LINES = 500;

/** One owner-added reference photo on a location. `name` is the object in the snow Storage bucket. */
export type LocationPhoto = { id: number; name: string; position: number; created_at: string };

/** A person assigned to a whole route. A route can have several; it's a group. */
export type RouteAssignee = { user_id: string; name: string | null };

export type DispatchRoute = {
  id: number;
  name: string;
  position: number;
  pdf_route_id: string | null;
  created_at: string;
  /** When the crew starts this route, "HH:MM" (attached by the board loader). */
  start_time?: string | null;
  /** Everyone assigned to this route (attached by the board loader). */
  assignees?: RouteAssignee[];
};

export type DispatchLocation = {
  id: number;
  route_id: number;
  /** The shared spot this placement points at. Many route-spots can share one place (one map, separate statuses). */
  place_id: number;
  /** The shared spot's name (the master-list name). */
  place_name: string;
  /** What this spot is called on this route (e.g. "Warbler lot"). Falls back to the place name. */
  name: string;
  lat: number | null;
  lng: number | null;
  pdf_page: number | null;
  assigned_to: string | null;
  assigned_name: string | null;
  status: DispatchStatus;
  started_at: string | null;
  started_by_name: string | null;
  done_at: string | null;
  done_by_name: string | null;
  position: number;
  notes: string | null;
  address: string | null;
  /** Snow types this spot is skipped for; empty means it's plowed in every storm. */
  inactive_types: SnowType[];
  /** When this spot has to be done by on this route, "HH:MM" (attached by the board loader). */
  by_time?: string | null;
  /** Set by the server: true when the location is assigned to the signed-in person. */
  mine?: boolean;
  /** Owner reference photos (oldest first). Missing = none loaded. */
  photos?: LocationPhoto[];
  /** The plow plan for the board's current snow type (the drawing the crew should follow). */
  plan?: PlanGeojson | null;
  /** Which snow types already have a saved plan, so the UI can show which are set. */
  plan_types?: SnowType[];
};

export type Crew = { id: string; name: string };

type Ok<T> = { ok: true } & T;
type Fail = { ok: false; error: string };

type Meta = { owner?: boolean; tabAdmin?: Record<string, boolean | undefined> } | null | undefined;

/**
 * Managing dispatch — routes, spots, plow plans, assigning crew, the plow log and reset: the owner, and anyone
 * the owner gives the "assign & manage snow" switch in Admin. The switch only counts alongside the snow tab.
 */
export function canManageDispatch(meta: Meta): boolean {
  if (!meta) return false;
  if (meta.owner === true) return true;
  return meta.tabAdmin?.snow === true && meta.tabAdmin?.snowManage === true;
}

export function isDispatchStatus(v: unknown): v is DispatchStatus {
  return typeof v === "string" && (DISPATCH_STATUSES as readonly string[]).includes(v);
}

// ---------- cleaning ----------

export function cleanRouteName(v: unknown): Ok<{ name: string }> | Fail {
  const s = typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "";
  if (!s) return { ok: false, error: "Give the route a name, like Route 3 or Downtown." };
  if (s.length > MAX_ROUTE_NAME) return { ok: false, error: `Keep the route name under ${MAX_ROUTE_NAME} characters.` };
  return { ok: true, name: s };
}

export function cleanLocName(v: unknown): Ok<{ name: string }> | Fail {
  const s = typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "";
  if (!s) return { ok: false, error: "Give the location a name." };
  return { ok: true, name: s.slice(0, MAX_LOC_NAME) };
}

export function cleanNotes(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const s = v.trim().slice(0, MAX_NOTES);
  return s || null;
}

export function cleanAddress(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const s = v.replace(/\s+/g, " ").trim().slice(0, MAX_ADDRESS);
  return s || null;
}

export function cleanPin(lat: unknown, lng: unknown): Ok<{ lat: number | null; lng: number | null }> | Fail {
  const blank = (v: unknown) => v === null || v === undefined || v === "";
  if (blank(lat) && blank(lng)) return { ok: true, lat: null, lng: null };
  if (blank(lat) || blank(lng)) return { ok: false, error: "That pin isn't valid. Place it again." };
  const a = Number(lat);
  const b = Number(lng);
  if (!Number.isFinite(a) || !Number.isFinite(b) || Math.abs(a) > 90 || Math.abs(b) > 180) {
    return { ok: false, error: "That pin isn't valid. Place it again." };
  }
  return { ok: true, lat: Math.round(a * 1e6) / 1e6, lng: Math.round(b * 1e6) / 1e6 };
}

export function cleanPage(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= 2000 ? n : null;
}

// ---------- import ----------

export type NewLocation = { name: string; pdf_page: number | null };

/**
 * Turns a pasted list (one location per line, the way the owner reads it off a screenshot) into locations.
 * Blank lines and a leading list number / bullet are dropped. A trailing "p3" / "#3" / "(page 3)" becomes the
 * PDF page for that spot. Duplicates (same name, case-insensitive) are kept once.
 */
export function parseImportList(text: unknown): Ok<{ locations: NewLocation[] }> | Fail {
  if (typeof text !== "string") return { ok: false, error: "Nothing to import." };
  const out: NewLocation[] = [];
  const seen = new Set<string>();
  const lines = text.split(/\r?\n/);
  if (lines.length > MAX_IMPORT_LINES * 2) return { ok: false, error: `That's too many lines at once (limit ${MAX_IMPORT_LINES}).` };
  for (const raw of lines) {
    let line = raw.replace(/\s+/g, " ").trim();
    if (!line) continue;
    line = line.replace(/^\s*(?:\d{1,3}[.)]|[-*•·▪◦])\s+/, ""); // list number or bullet
    let page: number | null = null;
    const pageM = line.match(/[\s(]*(?:#|p(?:g|age)?\.?\s*)(\d{1,4})\)?\s*$/i);
    if (pageM) {
      const p = cleanPage(pageM[1]);
      if (p !== null) {
        page = p;
        line = line.slice(0, pageM.index).trim().replace(/[-–—,|]\s*$/, "").trim();
      }
    }
    const name = cleanLocName(line);
    if (!name.ok) continue;
    const key = name.name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ name: name.name, pdf_page: page });
    if (out.length >= MAX_LOCATIONS_PER_ROUTE) break;
  }
  if (out.length === 0) return { ok: false, error: "No locations found. Put one location on each line." };
  return { ok: true, locations: out };
}

/** Loose key for matching a location name to a PDF stop title ("Tinworks Art" ~ "tinworks art"). */
export function matchKey(s: string): string {
  return s
    .toLowerCase()
    .split("·")
    .pop()!
    .replace(/\([^)]*\)/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

// Generic words that don't identify a place, so they shouldn't drive a page match. A location like
// "Tinworks lot" and a page titled "Tinworks Art" should still meet on "tinworks".
const MATCH_STOPWORDS = new Set([
  "lot", "lots", "sidewalk", "sidewalks", "driveway", "driveways", "parking", "snow", "route", "storage",
  "location", "the", "and", "of", "inside", "out", "outside", "public", "community", "center", "centre",
  "way", "apartments", "apartment", "apt", "apts", "ln", "lane", "st", "ave", "avenue", "rd", "road", "dr",
  "drive", "blvd", "shop", "hit", "just", "main", "not", "spots", "spot", "park", "place", "square", "pocket",
  "chair",
]);

/** The words in a name that actually identify the place: lower-cased, no punctuation, generic words dropped. */
export function distinctiveTokens(s: string): Set<string> {
  const out = new Set<string>();
  for (const t of s.toLowerCase().replace(/[^a-z0-9]+/g, " ").split(" ")) {
    if (t.length > 1 && !MATCH_STOPWORDS.has(t)) out.add(t);
  }
  return out;
}

/** The page whose heading best matches a location name, or null when nothing distinctive lines up. */
export function matchPageFor(name: string, stops: { page: number; title: string }[]): number | null {
  const want = distinctiveTokens(name);
  if (want.size === 0) return null;
  let bestPage: number | null = null;
  let bestScore = 0;
  for (const st of stops) {
    const have = distinctiveTokens(st.title);
    let score = 0;
    for (const t of want) if (have.has(t)) score++;
    if (score > bestScore || (score === bestScore && score > 0 && bestPage !== null && st.page < bestPage)) {
      bestScore = score;
      bestPage = st.page;
    }
  }
  return bestScore > 0 ? bestPage : null;
}

/** Fill each location's pdf_page from a PDF route's stops by name. `overwrite` replaces pages already set. */
export function matchPages<T extends { name: string; pdf_page: number | null }>(
  locations: T[],
  stops: { page: number; title: string }[],
  overwrite = false,
): T[] {
  return locations.map((l) => {
    if (l.pdf_page !== null && !overwrite) return l;
    const page = matchPageFor(l.name, stops);
    return page !== null ? { ...l, pdf_page: page } : overwrite ? { ...l, pdf_page: null } : l;
  });
}

// ---------- status transitions ----------

export type StatusAction = "start" | "finish" | "reopen" | "reset";

export type StatusPatch = {
  status: DispatchStatus;
  started_at?: string | null;
  started_by_name?: string | null;
  done_at?: string | null;
  done_by_name?: string | null;
};

/**
 * What a status button does to a location, given who tapped it and when.
 *   start  : todo/done -> in_progress, stamps who started and when (keeps an existing start time)
 *   finish : -> done, stamps who finished and when; also stamps a start if it never had one
 *   reopen : done -> in_progress (clears the done stamp)
 *   reset  : anything -> todo (clears both stamps)
 */
export function applyStatus(cur: DispatchLocation, action: StatusAction, who: string, nowIso: string): Ok<{ patch: StatusPatch }> | Fail {
  switch (action) {
    case "start":
      if (cur.status === "in_progress") return { ok: false, error: "Already in progress." };
      return { ok: true, patch: { status: "in_progress", started_at: cur.started_at ?? nowIso, started_by_name: cur.started_by_name ?? who, done_at: null, done_by_name: null } };
    case "finish":
      if (cur.status === "done") return { ok: false, error: "Already done." };
      return {
        ok: true,
        patch: { status: "done", started_at: cur.started_at ?? nowIso, started_by_name: cur.started_by_name ?? who, done_at: nowIso, done_by_name: who },
      };
    case "reopen":
      if (cur.status !== "done") return { ok: false, error: "This spot isn't done." };
      return { ok: true, patch: { status: "in_progress", done_at: null, done_by_name: null } };
    case "reset":
      if (cur.status === "todo") return { ok: false, error: "Already to do." };
      return { ok: true, patch: { status: "todo", started_at: null, started_by_name: null, done_at: null, done_by_name: null } };
    default:
      return { ok: false, error: "Unknown action." };
  }
}

// ---------- assignment ----------

/** Round-robin a route's locations across the given crew, in position order, to even out the load. */
export function balanceAssignments(locations: DispatchLocation[], crew: Crew[]): Map<number, Crew> {
  const out = new Map<number, Crew>();
  if (crew.length === 0) return out;
  const ordered = [...locations].sort((a, b) => a.position - b.position || a.id - b.id);
  ordered.forEach((loc, i) => out.set(loc.id, crew[i % crew.length]));
  return out;
}

// ---------- progress ----------

export type Progress = { total: number; todo: number; in_progress: number; done: number; pct: number };

export function progressOf(locations: DispatchLocation[]): Progress {
  const total = locations.length;
  let todo = 0;
  let inProg = 0;
  let done = 0;
  for (const l of locations) {
    if (l.status === "done") done++;
    else if (l.status === "in_progress") inProg++;
    else todo++;
  }
  return { total, todo, in_progress: inProg, done, pct: total ? Math.round((done / total) * 100) : 0 };
}

/** Format a span of milliseconds as a short label: "<1m", "12m", "1h 5m". Empty for bad input. */
export function fmtDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "";
  const mins = Math.round(ms / 60000);
  if (mins < 1) return "<1m";
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m ? `${h}h ${m}m` : `${h}h`;
}

/**
 * How long a spot took, in ms, or null if we can't say yet.
 * - done: done_at − started_at (the real worked time)
 * - in progress: now − started_at (live, still counting)
 * Pass `nowMs` so the caller controls the clock (and live rows re-render on a tick).
 */
export function spotElapsedMs(loc: DispatchLocation, nowMs: number): number | null {
  if (!loc.started_at) return null;
  const start = new Date(loc.started_at).getTime();
  if (!Number.isFinite(start)) return null;
  if (loc.status === "done" && loc.done_at) {
    const end = new Date(loc.done_at).getTime();
    return Number.isFinite(end) ? end - start : null;
  }
  if (loc.status === "in_progress") return nowMs - start;
  return null;
}

/** Total worked time across finished spots, in ms (for a route or the whole board). */
export function totalDoneMs(locations: DispatchLocation[]): number {
  let ms = 0;
  for (const l of locations) {
    const e = spotElapsedMs(l, 0);
    if (l.status === "done" && e !== null && e > 0) ms += e;
  }
  return ms;
}

/** Count of locations assigned to each crew id (for the "who has how many" readout). */
export function loadByCrew(locations: DispatchLocation[]): Map<string, Progress> {
  const by = new Map<string, DispatchLocation[]>();
  for (const l of locations) {
    if (!l.assigned_to) continue;
    (by.get(l.assigned_to) ?? by.set(l.assigned_to, []).get(l.assigned_to)!).push(l);
  }
  const out = new Map<string, Progress>();
  by.forEach((ls, id) => out.set(id, progressOf(ls)));
  return out;
}

const statusOrder: Record<DispatchStatus, number> = { in_progress: 0, todo: 1, done: 2 };

/** Crew order: in progress first, then to do, then done; each by position. */
export function sortForCrew(locations: DispatchLocation[]): DispatchLocation[] {
  return [...locations].sort((a, b) => statusOrder[a.status] - statusOrder[b.status] || a.position - b.position || a.id - b.id);
}

export function sortByPosition<T extends { position: number; id: number }>(rows: T[]): T[] {
  return [...rows].sort((a, b) => a.position - b.position || a.id - b.id);
}
