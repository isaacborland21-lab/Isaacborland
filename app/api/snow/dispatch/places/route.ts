import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import { fail, isResponse } from "@/lib/graffitiServer";
import { MAX_LOCATIONS_PER_ROUTE, SnowType, cleanAddress, cleanLocName, cleanNotes, cleanPin } from "@/lib/snowDispatch";
import { PLACE_COLS, dbError, loadPlanTypes, noStore, requireDispatch } from "@/lib/snowDispatchServer";

export const dynamic = "force-dynamic";
export const revalidate = 0;

/**
 * Owner: the master list of spots. Each spot (place) is listed once with the routes it's currently on and
 * which storm sizes already have a map. The board uses this to add an existing spot to a route.
 */
export async function GET() {
  const who = await requireDispatch(true);
  if (isResponse(who)) return who;
  const db = getSupabaseAdmin();

  const [placesRes, placementsRes] = await Promise.all([
    db.from("snow_dispatch_places").select(PLACE_COLS).order("name", { ascending: true }).order("id", { ascending: true }),
    db.from("snow_dispatch_locations").select("id, place_id, route_id, label, status, assigned_name, position"),
  ]);
  if (placesRes.error) return dbError(placesRes.error.message);
  if (placementsRes.error) return dbError(placementsRes.error.message);

  const places = placesRes.data ?? [];
  const placeIds = places.map((p) => Number((p as { id: unknown }).id));
  const planTypes = await loadPlanTypes(db, placeIds);

  const byPlace = new Map<number, { id: number; route_id: number; label: string | null; status: string; assigned_name: string | null; position: number }[]>();
  for (const row of placementsRes.data ?? []) {
    const r = row as Record<string, unknown>;
    const pid = Number(r.place_id);
    const list = byPlace.get(pid) ?? byPlace.set(pid, []).get(pid)!;
    list.push({ id: Number(r.id), route_id: Number(r.route_id), label: (r.label as string | null) ?? null, status: String(r.status ?? "todo"), assigned_name: (r.assigned_name as string | null) ?? null, position: Number(r.position ?? 0) });
  }

  const out = places.map((p) => {
    const r = p as Record<string, unknown>;
    const id = Number(r.id);
    return {
      id,
      name: String(r.name),
      address: (r.address as string | null) ?? null,
      lat: r.lat === null || r.lat === undefined ? null : Number(r.lat),
      lng: r.lng === null || r.lng === undefined ? null : Number(r.lng),
      notes: (r.notes as string | null) ?? null,
      plan_types: (planTypes.get(id) ?? []) as SnowType[],
      placements: byPlace.get(id) ?? [],
    };
  });
  return NextResponse.json({ places: out }, { headers: noStore });
}

/**
 * Owner: create a spot once and put it on one or more routes in a single step. The spot (its map, pin,
 * photos) is shared across every route picked; each route gets its own placement with its own status.
 * Body: { name, address?, lat?, lng?, notes?, route_ids: number[] }.
 */
export async function POST(request: Request) {
  const who = await requireDispatch(true);
  if (isResponse(who)) return who;

  let body: { name?: unknown; address?: unknown; lat?: unknown; lng?: unknown; notes?: unknown; route_ids?: unknown };
  try {
    body = await request.json();
  } catch {
    return fail("Invalid request.", 400);
  }
  const n = cleanLocName(body.name);
  if (!n.ok) return fail(n.error, 400);
  const pin = cleanPin(body.lat, body.lng);
  if (!pin.ok) return fail(pin.error, 400);
  const routeIds = Array.from(new Set((Array.isArray(body.route_ids) ? body.route_ids : []).map((x) => Number(x)).filter((x) => Number.isInteger(x) && x > 0)));

  const db = getSupabaseAdmin();
  // Every chosen route must exist and have room for one more spot.
  for (const rid of routeIds) {
    const r = await db.from("snow_dispatch_routes").select("id").eq("id", rid).maybeSingle();
    if (r.error) return dbError(r.error.message);
    if (!r.data) return fail("One of those routes no longer exists.", 404);
    const count = await db.from("snow_dispatch_locations").select("id", { count: "exact", head: true }).eq("route_id", rid);
    if ((count.count ?? 0) + 1 > MAX_LOCATIONS_PER_ROUTE) return fail(`A route is already at ${MAX_LOCATIONS_PER_ROUTE} spots.`, 400);
  }

  const place = await db.from("snow_dispatch_places").insert({ name: n.name, address: cleanAddress(body.address), lat: pin.lat, lng: pin.lng, notes: cleanNotes(body.notes) }).select("id").single();
  if (place.error) return dbError(place.error.message);
  const placeId = Number(place.data.id);

  const locationIds: number[] = [];
  for (const rid of routeIds) {
    const last = await db.from("snow_dispatch_locations").select("position").eq("route_id", rid).order("position", { ascending: false }).limit(1);
    const pos = (last.data?.[0]?.position ?? -1) + 1;
    const ins = await db.from("snow_dispatch_locations").insert({ route_id: rid, place_id: placeId, label: n.name, position: pos }).select("id").single();
    if (ins.error) return dbError(ins.error.message);
    locationIds.push(Number(ins.data.id));
  }
  return NextResponse.json({ place_id: placeId, location_ids: locationIds, added: routeIds.length }, { headers: noStore });
}
