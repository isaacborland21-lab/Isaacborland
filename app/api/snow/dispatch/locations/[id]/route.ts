import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import { fail, isResponse } from "@/lib/graffitiServer";
import { StatusAction, applyStatus, cleanAddress, cleanLocName, cleanNotes, cleanPin, cleanSnowTypes } from "@/lib/snowDispatch";
import { cleanTime } from "@/lib/snowRouteOrder";
import { LOC_COLS, dbError, loadPlaces, loadRouteNames, loadSnowType, logDispatch, noStore, requireDispatch, saveTime, toLocation, withPlace } from "@/lib/snowDispatchServer";
import { recordPush } from "@/lib/snowInvoiceServer";

export const dynamic = "force-dynamic";

type Ctx = { params: { id: string } };
const locId = (s: string) => (/^\d+$/.test(s) ? Number(s) : null);
const STATUS_ACTIONS = new Set(["start", "finish", "reopen", "reset"]);

/**
 * PUT with `action` (start / finish / reopen / reset): move the spot's status. The owner, the crew member
 * it's assigned to, or anyone assigned to its route may do this. PUT without `action`: the owner edits the spot (name, pin, page, notes,
 * who it's assigned to, which route it's in, order).
 */
export async function PUT(request: Request, { params }: Ctx) {
  const who = await requireDispatch();
  if (isResponse(who)) return who;
  const id = locId(params.id);
  if (id === null) return fail("Location not found.", 404);

  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return fail("Invalid request.", 400);
  }

  const db = getSupabaseAdmin();
  const cur = await db.from("snow_dispatch_locations").select(LOC_COLS).eq("id", id).single();
  if (cur.error) return dbError(cur.error.message);
  if (!cur.data) return fail("Spot not found.", 404);
  const places = await loadPlaces(db, [Number((cur.data as Record<string, unknown>).place_id)]);
  const location = toLocation(withPlace(cur.data as Record<string, unknown>, places), who.userId);

  // ---- status change: owner or the assignee ----
  if (typeof body.action === "string" && STATUS_ACTIONS.has(body.action)) {
    if (!who.manage && location.assigned_to !== who.userId) {
      // Crew put on the whole route (Assign tab) see every spot on it in their Work view, so they may work any
      // of them, not only the spots pinned to them by name. Same rule as the list in GET /api/snow/dispatch.
      const onRoute = await db
        .from("snow_dispatch_route_assignees")
        .select("user_id")
        .eq("route_id", location.route_id)
        .eq("user_id", who.userId)
        .limit(1);
      if (onRoute.error) return dbError(onRoute.error.message);
      if (!onRoute.data || onRoute.data.length === 0) return fail("That spot isn't on your route.", 403);
    }
    const res = applyStatus(location, body.action as StatusAction, who.name, new Date().toISOString());
    if (!res.ok) return fail(res.error, 400);
    const up = await db
      .from("snow_dispatch_locations")
      .update({ ...res.patch, updated_at: new Date().toISOString() })
      .eq("id", id)
      .select(LOC_COLS)
      .single();
    if (up.error) return dbError(up.error.message);
    const after = toLocation(withPlace(up.data as Record<string, unknown>, places), who.userId);
    // the lasting record: a start or finish logs the new times, a reopen or reset logs the ones it cleared
    const action = body.action as StatusAction;
    const [routeNames, snowType] = await Promise.all([loadRouteNames(db, [after.route_id]), loadSnowType(db)]);
    await logDispatch(db, [{ action, spot: action === "start" || action === "finish" ? after : location, routeName: routeNames.get(after.route_id) ?? null }], who, snowType);
    // snow invoicing: a Finish adds a billing line for this push, a Reopen takes it back (never blocks the tap)
    await recordPush(db, action, location, after, routeNames.get(after.route_id) ?? null, snowType);
    return NextResponse.json({ location: after }, { headers: noStore });
  }

  // ---- edit: owner or a snow manager ----
  if (!who.manage) return fail("Only Isaac or a snow manager can change a spot.", 403);
  const has = (k: string) => Object.prototype.hasOwnProperty.call(body, k);
  if (has("by_time")) {
    const t = cleanTime(body.by_time);
    if (!t.ok) return fail("That time isn't valid.", 400);
    const err = await saveTime(db, "spot", id, t.time);
    if (err) return dbError(err);
    return NextResponse.json({ location: { ...location, by_time: t.time } }, { headers: noStore });
  }
  // Split the edit: name/pin/address/notes belong to the SHARED place; everything else is this placement.
  const patch: Record<string, unknown> = {}; // placement (per route)
  const placePatch: Record<string, unknown> = {}; // shared spot (every route it's on)
  if (has("name")) {
    const n = cleanLocName(body.name);
    if (!n.ok) return fail(n.error, 400);
    patch.label = n.name; // the per-route label
  }
  if (has("place_name")) {
    const n = cleanLocName(body.place_name);
    if (!n.ok) return fail(n.error, 400);
    placePatch.name = n.name; // the shared master-list name
  }
  if (has("lat") || has("lng")) {
    const pin = cleanPin(body.lat, body.lng);
    if (!pin.ok) return fail(pin.error, 400);
    placePatch.lat = pin.lat;
    placePatch.lng = pin.lng;
  }
  if (has("notes")) placePatch.notes = cleanNotes(body.notes);
  if (has("address")) placePatch.address = cleanAddress(body.address);
  if (has("inactive_types")) patch.inactive_types = cleanSnowTypes(body.inactive_types);
  if (has("position") && Number.isFinite(Number(body.position))) patch.position = Math.max(0, Math.round(Number(body.position)));
  if (has("route_id") && Number.isInteger(Number(body.route_id))) patch.route_id = Number(body.route_id);
  if (has("assigned_to")) {
    patch.assigned_to = typeof body.assigned_to === "string" && body.assigned_to ? body.assigned_to : null;
    patch.assigned_name = patch.assigned_to && typeof body.assigned_name === "string" ? body.assigned_name.slice(0, 120) : null;
  }
  if (Object.keys(patch).length === 0 && Object.keys(placePatch).length === 0) return fail("Nothing to update.", 400);

  // moving to another route: make sure it exists, and isn't a route this spot is already on
  if (patch.route_id !== undefined) {
    const r = await db.from("snow_dispatch_routes").select("id").eq("id", patch.route_id).single();
    if (r.error || !r.data) return fail("That route no longer exists.", 404);
    const dup = await db.from("snow_dispatch_locations").select("id").eq("route_id", patch.route_id).eq("place_id", location.place_id).neq("id", id).maybeSingle();
    if (!dup.error && dup.data) return fail("That spot is already on that route.", 400);
  }

  const now = new Date().toISOString();
  if (Object.keys(placePatch).length) {
    placePatch.updated_at = now;
    const pu = await db.from("snow_dispatch_places").update(placePatch).eq("id", location.place_id).select("id").single();
    if (pu.error) return dbError(pu.error.message);
  }
  if (Object.keys(patch).length) {
    patch.updated_at = now;
    const up = await db.from("snow_dispatch_locations").update(patch).eq("id", id).select("id").single();
    if (up.error) return dbError(up.error.message);
  }
  const fresh = await db.from("snow_dispatch_locations").select(LOC_COLS).eq("id", id).single();
  if (fresh.error) return dbError(fresh.error.message);
  // Reload the place since the edit may have changed its shared fields.
  const freshPlaces = await loadPlaces(db, [Number((fresh.data as Record<string, unknown>).place_id)]);
  return NextResponse.json({ location: toLocation(withPlace(fresh.data as Record<string, unknown>, freshPlaces), who.userId) }, { headers: noStore });
}

/** Owner: delete one location. */
export async function DELETE(_request: Request, { params }: Ctx) {
  const who = await requireDispatch(true);
  if (isResponse(who)) return who;
  const id = locId(params.id);
  if (id === null) return fail("Location not found.", 404);
  const db = getSupabaseAdmin();
  const del = await db.from("snow_dispatch_locations").delete().eq("id", id).select("id").single();
  if (del.error) return dbError(del.error.message);
  return NextResponse.json({ ok: true }, { headers: noStore });
}
