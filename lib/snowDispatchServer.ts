import { clerkClient } from "@clerk/nextjs/server";
import { currentUser } from "@/lib/currentUser";
import { NextResponse } from "next/server";
import { PublicMetadata } from "@/lib/supabaseAdmin";
import { Db, displayName, fail } from "@/lib/graffitiServer";
import { Crew, DispatchLocation, DispatchRoute, LocationPhoto, PlanGeojson, SnowType, canManageDispatch, cleanPlanGeojson, cleanSnowType, cleanSnowTypes } from "@/lib/snowDispatch";
import { SNOW_BUCKET, canSetStorm, canUseSnow } from "@/lib/snow";

// Server-only helpers for the Snow dispatch API routes. Never import from a client component.

// Location reference photos live in the snow Storage bucket (same bucket as the route-map PDFs).
export const SNOW_PHOTO_BUCKET = SNOW_BUCKET;

export const ROUTE_COLS = "id, name, position, pdf_route_id, created_at";
export const LOC_COLS =
  "id, route_id, name, lat, lng, pdf_page, assigned_to, assigned_name, status, started_at, started_by_name, done_at, done_by_name, position, notes, address, inactive_types";
export const LOC_PHOTO_COLS = "id, location_id, name, position, created_at";

export type DispatchWho = { userId: string; owner: boolean; name: string; canSetStorm: boolean };

/** Signed in AND allowed on the Snow tab. With `manage`, only the owner passes (routes, import, assigning). */
export async function requireDispatch(manage = false): Promise<DispatchWho | NextResponse> {
  // From the session token (see lib/currentUser.ts), not a Clerk lookup per request: the board polls every 15s
  // on every open phone, so a lookup each time would run into Clerk's rate limit on a busy snow day.
  const me = await currentUser();
  if (!me) return fail("Not signed in.", 401);
  const meta = me.meta;
  if (manage ? !canManageDispatch(meta) : !canUseSnow(meta)) {
    return fail(manage ? "Only Isaac can change the dispatch board." : "Not permitted to see the snow list.", 403);
  }
  return { userId: me.userId, owner: meta.owner === true, name: me.name, canSetStorm: canSetStorm(meta) };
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
    const meta = u.publicMetadata as PublicMetadata;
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
  const r = row as unknown as DispatchLocation;
  const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
  return {
    ...r,
    id: Number(r.id),
    route_id: Number(r.route_id),
    lat: num(r.lat),
    lng: num(r.lng),
    pdf_page: num(r.pdf_page),
    position: Number(r.position ?? 0),
    address: (r.address as string | null) ?? null,
    inactive_types: cleanSnowTypes((row as { inactive_types?: unknown }).inactive_types),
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

/** Plans for a set of locations at one snow type (the drawing the crew follows), grouped by location id. */
export async function loadPlans(db: Db, locationIds: number[], type: SnowType): Promise<Map<number, PlanGeojson>> {
  const byLoc = new Map<number, PlanGeojson>();
  if (locationIds.length === 0) return byLoc;
  const res = await db.from("snow_dispatch_location_plans").select("location_id, geojson").in("location_id", locationIds).eq("snow_type", type);
  if (res.error || !res.data) return byLoc;
  for (const row of res.data) byLoc.set(Number((row as Record<string, unknown>).location_id), cleanPlanGeojson((row as Record<string, unknown>).geojson));
  return byLoc;
}

/** Which snow types each location already has a saved plan for, grouped by location id. */
export async function loadPlanTypes(db: Db, locationIds: number[]): Promise<Map<number, SnowType[]>> {
  const byLoc = new Map<number, SnowType[]>();
  if (locationIds.length === 0) return byLoc;
  const res = await db.from("snow_dispatch_location_plans").select("location_id, snow_type").in("location_id", locationIds);
  if (res.error || !res.data) return byLoc;
  for (const row of res.data) {
    const locId = Number((row as Record<string, unknown>).location_id);
    const t = cleanSnowType((row as Record<string, unknown>).snow_type);
    if (!t) continue;
    const list = byLoc.get(locId) ?? byLoc.set(locId, []).get(locId)!;
    list.push(t);
  }
  return byLoc;
}

export function toLocationPhoto(row: Record<string, unknown>): LocationPhoto {
  return { id: Number(row.id), name: String(row.name), position: Number(row.position ?? 0), created_at: String(row.created_at) };
}

/** Photos for a set of locations, grouped by location id (oldest first). Empty map when there are none. */
export async function loadLocationPhotos(db: Db, locationIds: number[]): Promise<Map<number, LocationPhoto[]>> {
  const byLoc = new Map<number, LocationPhoto[]>();
  if (locationIds.length === 0) return byLoc;
  const res = await db
    .from("snow_dispatch_location_photos")
    .select(LOC_PHOTO_COLS)
    .in("location_id", locationIds)
    .order("position", { ascending: true })
    .order("id", { ascending: true });
  if (res.error || !res.data) return byLoc;
  for (const row of res.data) {
    const locId = Number((row as Record<string, unknown>).location_id);
    const list = byLoc.get(locId) ?? byLoc.set(locId, []).get(locId)!;
    list.push(toLocationPhoto(row as Record<string, unknown>));
  }
  return byLoc;
}

/** A friendlier message when the tables haven't been created yet. */
export function dbError(message: string): NextResponse {
  if (/snow_dispatch_/.test(message) && /(does not exist|schema cache|not find)/i.test(message)) {
    return fail("The dispatch tables aren't set up yet. Run supabase/snow_dispatch.sql in the Supabase SQL editor.", 500);
  }
  return fail(message, 500);
}

export const noStore = { "Cache-Control": "no-store, must-revalidate" };
