import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import { Db, fail, isResponse } from "@/lib/graffitiServer";
import { Crew, MAX_LOCATIONS_PER_ROUTE, cleanAddress, cleanLocName, cleanNotes, cleanPin, cleanRouteName, parseImportList } from "@/lib/snowDispatch";
import { cleanTime } from "@/lib/snowRouteOrder";
import { LOC_COLS, ROUTE_COLS, dbError, loadPlaces, loadRouteAssignees, noStore, requireDispatch, saveTime, toLocation, toRoute, withPlace } from "@/lib/snowDispatchServer";

export const dynamic = "force-dynamic";

type Ctx = { params: { id: string } };
const routeId = (s: string) => (/^\d+$/.test(s) ? Number(s) : null);

/** Owner: rename / reorder a route, link or unlink its PDF, assign the whole route, or balance it across crew. */
export async function PUT(request: Request, { params }: Ctx) {
  const who = await requireDispatch(true);
  if (isResponse(who)) return who;
  const id = routeId(params.id);
  if (id === null) return fail("Route not found.", 404);

  let body: {
    name?: unknown;
    position?: unknown;
    order?: unknown; // placement ids, first stop first
    start_time?: unknown; // "HH:MM", or null to clear
    assign?: unknown; // Clerk user id, or null to unassign the whole route
    assign_name?: unknown;
    balance?: unknown; // Crew[] to round-robin the route across
    assignees?: unknown; // [{ user_id, name }] — the group assigned to the whole route
  };
  try {
    body = await request.json();
  } catch {
    return fail("Invalid request.", 400);
  }

  const db = getSupabaseAdmin();
  const has = (k: string) => Object.prototype.hasOwnProperty.call(body, k);

  const start = cleanTime(body.start_time);
  if (!start.ok) return fail("That time isn't valid.", 400);

  const patch: Record<string, unknown> = {};
  if (has("name")) {
    const n = cleanRouteName(body.name);
    if (!n.ok) return fail(n.error, 400);
    patch.name = n.name;
  }
  if (has("position") && Number.isFinite(Number(body.position))) patch.position = Math.max(0, Math.round(Number(body.position)));
  if (Object.keys(patch).length) {
    patch.updated_at = new Date().toISOString();
    const up = await db.from("snow_dispatch_routes").update(patch).eq("id", id).select(ROUTE_COLS).single();
    if (up.error) return dbError(up.error.message);
    if (!up.data) return fail("Route not found.", 404);
  }

  if (has("start_time")) {
    const err = await saveTime(db, "route", id, start.time);
    if (err) return dbError(err);
  }

  // the order the spots are plowed in
  if (Array.isArray(body.order)) {
    const err = await saveOrder(db, id, body.order.map(Number));
    if (err) return dbError(err);
  }

  // assign the whole route to one person (or clear it)
  if (has("assign")) {
    const assignTo = typeof body.assign === "string" && body.assign ? body.assign : null;
    const name = assignTo && typeof body.assign_name === "string" ? body.assign_name.slice(0, 120) : null;
    const up = await db
      .from("snow_dispatch_locations")
      .update({ assigned_to: assignTo, assigned_name: name, updated_at: new Date().toISOString() })
      .eq("route_id", id);
    if (up.error) return dbError(up.error.message);
  }

  // round-robin the route across several crew (per-spot pins)
  if (has("balance") && Array.isArray(body.balance)) {
    const crew = (body.balance as unknown[]).filter((c): c is Crew => !!c && typeof (c as Crew).id === "string" && typeof (c as Crew).name === "string");
    const err = await balanceRoute(db, id, crew);
    if (err) return dbError(err);
  }

  // set the route's people (the group assigned to the whole route) — replaces the current set
  if (has("assignees") && Array.isArray(body.assignees)) {
    const seen = new Set<string>();
    const people = (body.assignees as unknown[])
      .map((a) => (a && typeof a === "object" ? (a as Record<string, unknown>) : null))
      .filter((a): a is Record<string, unknown> => !!a && typeof a.user_id === "string" && (a.user_id as string).length > 0)
      .filter((a) => (seen.has(a.user_id as string) ? false : (seen.add(a.user_id as string), true)))
      .map((a) => ({ route_id: id, user_id: String(a.user_id), name: typeof a.name === "string" ? (a.name as string).slice(0, 120) : null }));
    const del = await db.from("snow_dispatch_route_assignees").delete().eq("route_id", id);
    if (del.error) return dbError(del.error.message);
    if (people.length) {
      const ins = await db.from("snow_dispatch_route_assignees").insert(people);
      if (ins.error) return dbError(ins.error.message);
    }
  }

  const [routeRes, locsRes] = await Promise.all([
    db.from("snow_dispatch_routes").select(ROUTE_COLS).eq("id", id).single(),
    db.from("snow_dispatch_locations").select(LOC_COLS).eq("route_id", id).order("position", { ascending: true }).order("id", { ascending: true }),
  ]);
  if (routeRes.error) return dbError(routeRes.error.message);
  const rows = locsRes.data ?? [];
  const places = await loadPlaces(db, Array.from(new Set(rows.map((r) => Number((r as { place_id: unknown }).place_id)))));
  const assignees = (await loadRouteAssignees(db, [id])).get(id) ?? [];
  return NextResponse.json(
    { route: { ...toRoute(routeRes.data), assignees }, locations: rows.map((r) => toLocation(withPlace(r as Record<string, unknown>, places), who.userId)) },
    { headers: noStore },
  );
}

/** Number the route's spots in the order given. Spots the sender didn't know about (just added) go last, in their old order. */
async function saveOrder(db: Db, routeId: number, order: number[]): Promise<string | null> {
  const cur = await db.from("snow_dispatch_locations").select("id, position").eq("route_id", routeId).order("position", { ascending: true }).order("id", { ascending: true });
  if (cur.error) return cur.error.message;
  const rows = (cur.data ?? []).map((r) => ({ id: Number(r.id), position: Number(r.position) }));
  const here = new Set(rows.map((r) => r.id));
  const wanted = Array.from(new Set(order)).filter((x) => here.has(x));
  const known = new Set(wanted);
  const next = [...wanted, ...rows.map((r) => r.id).filter((x) => !known.has(x))];
  const was = new Map(rows.map((r) => [r.id, r.position]));
  const now = new Date().toISOString();
  const moved = next.map((id, position) => ({ id, position })).filter((m) => was.get(m.id) !== m.position);
  for (let i = 0; i < moved.length; i += 20) {
    const done = await Promise.all(moved.slice(i, i + 20).map((m) => db.from("snow_dispatch_locations").update({ position: m.position, updated_at: now }).eq("id", m.id).eq("route_id", routeId)));
    const bad = done.find((d) => d.error);
    if (bad?.error) return bad.error.message;
  }
  return null;
}

async function balanceRoute(db: Db, routeId: number, crew: Crew[]): Promise<string | null> {
  if (crew.length === 0) return null;
  const locs = await db.from("snow_dispatch_locations").select("id, position").eq("route_id", routeId).order("position", { ascending: true }).order("id", { ascending: true });
  if (locs.error) return locs.error.message;
  const buckets = new Map<number, number[]>(); // crew index -> location ids
  (locs.data ?? []).forEach((l, i) => {
    const k = i % crew.length;
    (buckets.get(k) ?? buckets.set(k, []).get(k)!).push(Number(l.id));
  });
  const now = new Date().toISOString();
  for (const [k, ids] of buckets) {
    const up = await db.from("snow_dispatch_locations").update({ assigned_to: crew[k].id, assigned_name: crew[k].name, updated_at: now }).in("id", ids);
    if (up.error) return up.error.message;
  }
  return null;
}

/**
 * Owner: add spots to a route. Three shapes:
 *  - { place_id, label? }        → put an EXISTING shared spot on this route (shares its map).
 *  - { locations: [...] }        → create new shared spots and place them here.
 *  - { text }                    → same, parsed from a pasted list.
 */
export async function POST(request: Request, { params }: Ctx) {
  const who = await requireDispatch(true);
  if (isResponse(who)) return who;
  const id = routeId(params.id);
  if (id === null) return fail("Route not found.", 404);

  let body: { text?: unknown; locations?: unknown; place_id?: unknown; label?: unknown };
  try {
    body = await request.json();
  } catch {
    return fail("Invalid request.", 400);
  }

  const db = getSupabaseAdmin();
  const routeRes = await db.from("snow_dispatch_routes").select(ROUTE_COLS).eq("id", id).single();
  if (routeRes.error) return dbError(routeRes.error.message);
  if (!routeRes.data) return fail("Route not found.", 404);

  const roomFor = async (n: number): Promise<string | null> => {
    const existing = await db.from("snow_dispatch_locations").select("id", { count: "exact", head: true }).eq("route_id", id);
    if ((existing.count ?? 0) + n > MAX_LOCATIONS_PER_ROUTE) return `That would be over ${MAX_LOCATIONS_PER_ROUTE} spots on one route.`;
    return null;
  };
  const nextPos = async (): Promise<number> => {
    const last = await db.from("snow_dispatch_locations").select("position").eq("route_id", id).order("position", { ascending: false }).limit(1);
    return (last.data?.[0]?.position ?? -1) + 1;
  };

  // --- add an existing shared spot to this route (placement only) ---
  if (body.place_id !== undefined && body.place_id !== null) {
    const placeId = Number(body.place_id);
    if (!Number.isFinite(placeId)) return fail("Bad spot.", 400);
    const place = await db.from("snow_dispatch_places").select("id, name").eq("id", placeId).maybeSingle();
    if (place.error) return dbError(place.error.message);
    if (!place.data) return fail("That spot no longer exists.", 404);
    const dup = await db.from("snow_dispatch_locations").select("id").eq("route_id", id).eq("place_id", placeId).maybeSingle();
    if (!dup.error && dup.data) return fail("That spot is already on this route.", 400);
    const over = await roomFor(1);
    if (over) return fail(over, 400);
    const label = cleanLocName(body.label);
    const row = { route_id: id, place_id: placeId, label: label.ok ? label.name : String((place.data as { name: string }).name), position: await nextPos() };
    const ins = await db.from("snow_dispatch_locations").insert(row).select(LOC_COLS);
    if (ins.error) return dbError(ins.error.message);
    const places = await loadPlaces(db, [placeId]);
    return NextResponse.json({ added: 1, locations: (ins.data ?? []).map((r) => toLocation(withPlace(r as Record<string, unknown>, places), who.userId)) }, { headers: noStore });
  }

  // --- create new shared spots and place them on this route ---
  let incoming: { name: string; lat?: number | null; lng?: number | null; address?: string | null; notes?: string | null }[] = [];
  if (typeof body.text === "string") {
    const parsed = parseImportList(body.text);
    if (!parsed.ok) return fail(parsed.error, 400);
    incoming = parsed.locations.map((l) => ({ name: l.name }));
  } else if (Array.isArray(body.locations)) {
    for (const raw of body.locations) {
      if (!raw || typeof raw !== "object") continue;
      const o = raw as Record<string, unknown>;
      const n = cleanLocName(o.name);
      if (!n.ok) return fail(n.error, 400);
      const pin = cleanPin(o.lat, o.lng);
      if (!pin.ok) return fail(pin.error, 400);
      incoming.push({ name: n.name, lat: pin.lat, lng: pin.lng, address: cleanAddress(o.address), notes: cleanNotes(o.notes) });
    }
  }
  if (incoming.length === 0) return fail("No spots to add.", 400);
  const over = await roomFor(incoming.length);
  if (over) return fail(over, 400);

  let pos = await nextPos();
  const made: Record<string, unknown>[] = [];
  for (const l of incoming) {
    const place = await db.from("snow_dispatch_places").insert({ name: l.name, address: l.address ?? null, lat: l.lat ?? null, lng: l.lng ?? null, notes: l.notes ?? null }).select("id").single();
    if (place.error) return dbError(place.error.message);
    const ins = await db.from("snow_dispatch_locations").insert({ route_id: id, place_id: Number(place.data.id), label: l.name, position: pos++ }).select(LOC_COLS).single();
    if (ins.error) return dbError(ins.error.message);
    made.push(ins.data as Record<string, unknown>);
  }
  const places = await loadPlaces(db, Array.from(new Set(made.map((r) => Number(r.place_id)))));
  return NextResponse.json({ added: made.length, locations: made.map((r) => toLocation(withPlace(r, places), who.userId)) }, { headers: noStore });
}

/** Owner: delete a route and all its locations. */
export async function DELETE(_request: Request, { params }: Ctx) {
  const who = await requireDispatch(true);
  if (isResponse(who)) return who;
  const id = routeId(params.id);
  if (id === null) return fail("Route not found.", 404);
  const db = getSupabaseAdmin();
  const del = await db.from("snow_dispatch_routes").delete().eq("id", id).select("id").single();
  if (del.error) return dbError(del.error.message);
  return NextResponse.json({ ok: true }, { headers: noStore });
}
