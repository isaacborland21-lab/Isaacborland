import { clerkClient } from "@clerk/nextjs/server";
import { currentUser } from "@/lib/currentUser";
import { NextResponse } from "next/server";
import { PublicMetadata } from "@/lib/supabaseAdmin";
import { Db, displayName, fail } from "@/lib/graffitiServer";
import { Crew, DispatchLocation, DispatchRoute, LocationPhoto, PlanGeojson, RouteAssignee, SnowType, canManageDispatch, cleanPlanGeojson, cleanSnowType, cleanSnowTypes } from "@/lib/snowDispatch";
import { SNOW_BUCKET, canSetStorm, canUseSnow } from "@/lib/snow";

// Server-only helpers for the Snow dispatch API routes. Never import from a client component.

// Location reference photos live in the snow Storage bucket (same bucket as the route-map PDFs).
export const SNOW_PHOTO_BUCKET = SNOW_BUCKET;

export const ROUTE_COLS = "id, name, position, pdf_route_id, created_at";
// A location row is now a placement on a route: it carries status/assignment/position + a link to the shared
// place. The place's name/address/pin/notes are loaded separately (loadPlaces) and attached before toLocation;
// the shared map + photos are loaded by place id.
export const LOC_COLS =
  "id, route_id, place_id, label, assigned_to, assigned_name, status, started_at, started_by_name, done_at, done_by_name, position, inactive_types";
export const PLACE_COLS = "id, name, address, lat, lng, notes, created_at";
export const LOC_PHOTO_COLS = "id, location_id, name, position, created_at";
export const PLACE_PHOTO_COLS = "id, place_id, name, position, created_at";

export type PlaceFields = { name: string; address: string | null; lat: number | null; lng: number | null; notes: string | null };

/** The shared spot fields for a set of place ids, to attach to each placement row before toLocation. */
export async function loadPlaces(db: Db, placeIds: number[]): Promise<Map<number, PlaceFields>> {
  const byId = new Map<number, PlaceFields>();
  if (placeIds.length === 0) return byId;
  const res = await db.from("snow_dispatch_places").select(PLACE_COLS).in("id", placeIds);
  if (res.error || !res.data) return byId;
  const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
  for (const row of res.data) {
    const r = row as Record<string, unknown>;
    byId.set(Number(r.id), { name: String(r.name), address: (r.address as string | null) ?? null, lat: num(r.lat), lng: num(r.lng), notes: (r.notes as string | null) ?? null });
  }
  return byId;
}

/** Attach a place's shared fields onto a placement row (so toLocation can read row.place). */
export function withPlace(row: Record<string, unknown>, places: Map<number, PlaceFields>): Record<string, unknown> {
  return { ...row, place: places.get(Number(row.place_id)) ?? null };
}

/** `owner` is Isaac himself; `manage` is the owner or anyone with the "assign & manage snow" switch. */
export type DispatchWho = { userId: string; owner: boolean; manage: boolean; name: string; canSetStorm: boolean };

/** Signed in AND allowed on the Snow tab. With `manage`, only the owner or a snow manager passes (routes, spots, assigning). */
export async function requireDispatch(manage = false): Promise<DispatchWho | NextResponse> {
  // From the session token (see lib/currentUser.ts), not a Clerk lookup per request: the board polls every 15s
  // on every open phone, so a lookup each time would run into Clerk's rate limit on a busy snow day.
  const me = await currentUser();
  if (!me) return fail("Not signed in.", 401);
  const meta = me.meta;
  if (manage ? !canManageDispatch(meta) : !canUseSnow(meta)) {
    return fail(manage ? "Only Isaac or a snow manager can change the dispatch board." : "Not permitted to see the snow list.", 403);
  }
  return { userId: me.userId, owner: meta.owner === true, manage: canManageDispatch(meta), name: me.name, canSetStorm: canSetStorm(meta) };
}

// The crew list only changes when someone's switches change in Admin, so one lookup a minute (per server
// instance) is plenty; requests that arrive together share it.
const CREW_TTL_MS = 60_000;
let crewCache: { at: number; crew: Crew[] } | null = null;
let crewInFlight: Promise<Crew[]> | null = null;

/** Everyone who can be given snow locations: the owner and anyone with the snow (or graffiti crew) switch. */
export async function loadCrew(): Promise<Crew[]> {
  if (crewCache && Date.now() - crewCache.at < CREW_TTL_MS) return crewCache.crew;
  if (crewInFlight) return crewInFlight;
  crewInFlight = fetchCrew();
  try {
    const crew = await crewInFlight;
    crewCache = { at: Date.now(), crew };
    return crew;
  } finally {
    crewInFlight = null;
  }
}

async function fetchCrew(): Promise<Crew[]> {
  const client = await clerkClient();
  const list = await client.users.getUserList({ limit: 100 });
  const crew: Crew[] = [];
  for (const u of list.data) {
    const meta = u.publicMetadata as PublicMetadata & { linkedTo?: string | null };
    if (meta.linkedTo) continue; // merged into another account (Admin -> Merge accounts): the main account stands for them
    if (canUseSnow(meta)) crew.push({ id: u.id, name: displayName(u) });
  }
  crew.sort((a, b) => a.name.localeCompare(b.name));
  return crew;
}

export function toRoute(row: Record<string, unknown>): DispatchRoute {
  const r = row as unknown as DispatchRoute;
  return { id: Number(r.id), name: String(r.name), position: Number(r.position ?? 0), pdf_route_id: (r.pdf_route_id as string | null) ?? null, created_at: String(r.created_at) };
}

export function toLocation(
  row: Record<string, unknown>,
  userId: string,
  photos: LocationPhoto[] = [],
  plan: PlanGeojson | null = null,
  plan_types: SnowType[] = [],
): DispatchLocation {
  const r = row as Record<string, unknown>;
  const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
  // Supabase embeds the FK target as an object (or array on some clients); normalise to one place.
  const pRaw = (r.place ?? null) as Record<string, unknown> | Record<string, unknown>[] | null;
  const place = (Array.isArray(pRaw) ? pRaw[0] : pRaw) ?? {};
  const placeName = (place.name as string | null) ?? "";
  const label = (r.label as string | null) ?? null;
  return {
    id: Number(r.id),
    route_id: Number(r.route_id),
    place_id: Number(r.place_id),
    place_name: placeName,
    name: label || placeName,
    lat: num(place.lat),
    lng: num(place.lng),
    pdf_page: null,
    assigned_to: (r.assigned_to as string | null) ?? null,
    assigned_name: (r.assigned_name as string | null) ?? null,
    status: (r.status as DispatchLocation["status"]) ?? "todo",
    started_at: (r.started_at as string | null) ?? null,
    started_by_name: (r.started_by_name as string | null) ?? null,
    done_at: (r.done_at as string | null) ?? null,
    done_by_name: (r.done_by_name as string | null) ?? null,
    position: Number(r.position ?? 0),
    notes: (place.notes as string | null) ?? null,
    address: (place.address as string | null) ?? null,
    inactive_types: cleanSnowTypes(r.inactive_types),
    mine: !!r.assigned_to && r.assigned_to === userId,
    photos,
    plan,
    plan_types,
  };
}

/** The day's current snow type (owner-set). Defaults to "light" when unset. */
export async function loadSnowType(db: Db): Promise<SnowType> {
  const res = await db.from("snow_dispatch_settings").select("value").eq("key", "current_snow_type").maybeSingle();
  return (!res.error && cleanSnowType(res.data?.value)) || "light";
}

// Route start times and "done by" times are kept in snow_dispatch_settings, one row each:
// time_route_<route id> and time_spot_<placement id>, value "HH:MM". No row = no time set.
export type TimeKind = "route" | "spot";
const timeKey = (kind: TimeKind, id: number) => `time_${kind}_${id}`;

/** Every time that's set. A failed read just means no times are shown. */
export async function loadTimes(db: Db): Promise<{ route: Map<number, string>; spot: Map<number, string> }> {
  const out = { route: new Map<number, string>(), spot: new Map<number, string>() };
  const res = await db.from("snow_dispatch_settings").select("key, value").like("key", "time_%");
  if (res.error || !res.data) return out;
  for (const row of res.data as { key: string; value: string }[]) {
    const m = /^time_(route|spot)_(\d+)$/.exec(row.key);
    if (m) out[m[1] as TimeKind].set(Number(m[2]), row.value);
  }
  return out;
}

/** Set or clear one time. Returns an error message, or null when saved. */
export async function saveTime(db: Db, kind: TimeKind, id: number, time: string | null): Promise<string | null> {
  const key = timeKey(kind, id);
  const res = time
    ? await db.from("snow_dispatch_settings").upsert({ key, value: time, updated_at: new Date().toISOString() }, { onConflict: "key" })
    : await db.from("snow_dispatch_settings").delete().eq("key", key);
  return res.error ? res.error.message : null;
}

/** Shared plans for a set of places at one snow type (the drawing the crew follows), grouped by place id. */
export async function loadPlans(db: Db, placeIds: number[], type: SnowType): Promise<Map<number, PlanGeojson>> {
  const byPlace = new Map<number, PlanGeojson>();
  if (placeIds.length === 0) return byPlace;
  const res = await db.from("snow_dispatch_place_plans").select("place_id, geojson").in("place_id", placeIds).eq("snow_type", type);
  if (res.error || !res.data) return byPlace;
  for (const row of res.data) byPlace.set(Number((row as Record<string, unknown>).place_id), cleanPlanGeojson((row as Record<string, unknown>).geojson));
  return byPlace;
}

/** Which snow types each place already has a saved plan for, grouped by place id. */
export async function loadPlanTypes(db: Db, placeIds: number[]): Promise<Map<number, SnowType[]>> {
  const byPlace = new Map<number, SnowType[]>();
  if (placeIds.length === 0) return byPlace;
  const res = await db.from("snow_dispatch_place_plans").select("place_id, snow_type").in("place_id", placeIds);
  if (res.error || !res.data) return byPlace;
  for (const row of res.data) {
    const placeId = Number((row as Record<string, unknown>).place_id);
    const t = cleanSnowType((row as Record<string, unknown>).snow_type);
    if (!t) continue;
    const list = byPlace.get(placeId) ?? byPlace.set(placeId, []).get(placeId)!;
    list.push(t);
  }
  return byPlace;
}

export function toLocationPhoto(row: Record<string, unknown>): LocationPhoto {
  return { id: Number(row.id), name: String(row.name), position: Number(row.position ?? 0), created_at: String(row.created_at) };
}

/** Shared photos for a set of places, grouped by place id (oldest first). Empty map when there are none. */
export async function loadLocationPhotos(db: Db, placeIds: number[]): Promise<Map<number, LocationPhoto[]>> {
  const byPlace = new Map<number, LocationPhoto[]>();
  if (placeIds.length === 0) return byPlace;
  const res = await db
    .from("snow_dispatch_place_photos")
    .select(PLACE_PHOTO_COLS)
    .in("place_id", placeIds)
    .order("position", { ascending: true })
    .order("id", { ascending: true });
  if (res.error || !res.data) return byPlace;
  for (const row of res.data) {
    const placeId = Number((row as Record<string, unknown>).place_id);
    const list = byPlace.get(placeId) ?? byPlace.set(placeId, []).get(placeId)!;
    list.push(toLocationPhoto(row as Record<string, unknown>));
  }
  return byPlace;
}

/** A friendlier message when the tables haven't been created yet. */
export function dbError(message: string): NextResponse {
  if (/snow_dispatch_/.test(message) && /(does not exist|schema cache|not find)/i.test(message)) {
    return fail("The dispatch tables aren't set up yet. Run supabase/snow_dispatch.sql in the Supabase SQL editor.", 500);
  }
  return fail(message, 500);
}

export const noStore = { "Cache-Control": "no-store, must-revalidate" };

// ---------- plow log ----------
// The board only shows the current storm, and "Reset all spots" wipes who did each spot. Every status change
// also adds a row to snow_dispatch_log (see supabase/snow_dispatch_log.sql), which is never changed or wiped:
// that is the record of who plowed what and when.

export type LogAction = "start" | "finish" | "reopen" | "reset" | "board_reset";

export const LOG_COLS =
  "id, at, action, location_id, location_name, route_id, route_name, address, lat, lng, snow_type, by_name, started_at, started_by_name, done_at, done_by_name";

type LoggedSpot = {
  id: number;
  route_id: number;
  name: string;
  address?: string | null;
  lat?: number | null;
  lng?: number | null;
  started_at?: string | null;
  started_by_name?: string | null;
  done_at?: string | null;
  done_by_name?: string | null;
};

/**
 * Add log rows. `spot` holds the start/finish values to record: the new ones after a start or finish, the
 * cleared ones before a reopen or reset. Returns false when the write failed. A failed log write never blocks
 * the crew's tap (it is reported in the server logs), but Reset all spots checks it and stops, so a reset
 * never clears the board without saving who did what.
 */
export async function logDispatch(
  db: Db,
  entries: { action: LogAction; spot: LoggedSpot; routeName: string | null }[],
  who: { userId: string; name: string },
  snowType: SnowType | null,
): Promise<boolean> {
  if (entries.length === 0) return true;
  const at = new Date().toISOString();
  const rows = entries.map(({ action, spot, routeName }) => ({
    at,
    action,
    location_id: spot.id,
    location_name: spot.name,
    route_id: spot.route_id,
    route_name: routeName,
    address: spot.address ?? null,
    lat: spot.lat ?? null,
    lng: spot.lng ?? null,
    snow_type: snowType,
    by_user: who.userId,
    by_name: who.name,
    started_at: spot.started_at ?? null,
    started_by_name: spot.started_by_name ?? null,
    done_at: spot.done_at ?? null,
    done_by_name: spot.done_by_name ?? null,
  }));
  try {
    const res = await db.from("snow_dispatch_log").insert(rows);
    if (res.error) {
      console.error(`snow_dispatch_log insert failed: ${res.error.message}`);
      return false;
    }
    return true;
  } catch (e) {
    console.error(`snow_dispatch_log insert failed: ${(e as Error).message}`);
    return false;
  }
}

/** Everyone assigned to each route, grouped by route id. A route is a group — it can have several people. */
export async function loadRouteAssignees(db: Db, routeIds: number[]): Promise<Map<number, RouteAssignee[]>> {
  const byRoute = new Map<number, RouteAssignee[]>();
  if (routeIds.length === 0) return byRoute;
  const res = await db.from("snow_dispatch_route_assignees").select("route_id, user_id, name").in("route_id", routeIds).order("name", { ascending: true });
  if (res.error || !res.data) return byRoute;
  for (const row of res.data) {
    const r = row as Record<string, unknown>;
    const rid = Number(r.route_id);
    const list = byRoute.get(rid) ?? byRoute.set(rid, []).get(rid)!;
    list.push({ user_id: String(r.user_id), name: (r.name as string | null) ?? null });
  }
  return byRoute;
}

/** Route names by id, for copying onto log rows (null when the lookup fails). */
export async function loadRouteNames(db: Db, ids: number[]): Promise<Map<number, string>> {
  const names = new Map<number, string>();
  if (ids.length === 0) return names;
  const res = await db.from("snow_dispatch_routes").select("id, name").in("id", ids);
  if (res.error || !res.data) return names;
  for (const r of res.data as { id: unknown; name: unknown }[]) names.set(Number(r.id), String(r.name));
  return names;
}
