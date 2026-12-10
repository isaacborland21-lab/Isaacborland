import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import { fail, isResponse } from "@/lib/graffitiServer";
import { StatusAction, applyStatus, cleanAddress, cleanLocName, cleanNotes, cleanPage, cleanPin, cleanSnowTypes } from "@/lib/snowDispatch";
import { LOC_COLS, dbError, loadRouteNames, loadSnowType, logDispatch, noStore, requireDispatch, toLocation } from "@/lib/snowDispatchServer";

export const dynamic = "force-dynamic";

type Ctx = { params: { id: string } };
const locId = (s: string) => (/^\d+$/.test(s) ? Number(s) : null);
const STATUS_ACTIONS = new Set(["start", "finish", "reopen", "reset"]);

/**
 * PUT with `action` (start / finish / reopen / reset): move the spot's status. The owner, or the crew member
 * it's assigned to, may do this. PUT without `action`: the owner edits the spot (name, pin, page, notes,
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
  if (!cur.data) return fail("Location not found.", 404);
  const location = toLocation(cur.data, who.userId);

  // ---- status change: owner or the assignee ----
  if (typeof body.action === "string" && STATUS_ACTIONS.has(body.action)) {
    if (!who.owner && location.assigned_to !== who.userId) return fail("That spot isn't assigned to you.", 403);
    const res = applyStatus(location, body.action as StatusAction, who.name, new Date().toISOString());
    if (!res.ok) return fail(res.error, 400);
    const up = await db
      .from("snow_dispatch_locations")
      .update({ ...res.patch, updated_at: new Date().toISOString() })
      .eq("id", id)
      .select(LOC_COLS)
      .single();
    if (up.error) return dbError(up.error.message);
    const after = toLocation(up.data, who.userId);
    // the lasting record: a start or finish logs the new times, a reopen or reset logs the ones it cleared
    const action = body.action as StatusAction;
    const [routeNames, snowType] = await Promise.all([loadRouteNames(db, [after.route_id]), loadSnowType(db)]);
    await logDispatch(db, [{ action, spot: action === "start" || action === "finish" ? after : location, routeName: routeNames.get(after.route_id) ?? null }], who, snowType);
    return NextResponse.json({ location: after }, { headers: noStore });
  }

  // ---- edit: owner only ----
  if (!who.owner) return fail("Only Isaac can change a location.", 403);
  const has = (k: string) => Object.prototype.hasOwnProperty.call(body, k);
  const patch: Record<string, unknown> = {};
  if (has("name")) {
    const n = cleanLocName(body.name);
    if (!n.ok) return fail(n.error, 400);
    patch.name = n.name;
  }
  if (has("lat") || has("lng")) {
    const pin = cleanPin(body.lat, body.lng);
    if (!pin.ok) return fail(pin.error, 400);
    patch.lat = pin.lat;
    patch.lng = pin.lng;
  }
  if (has("pdf_page")) patch.pdf_page = cleanPage(body.pdf_page);
  if (has("notes")) patch.notes = cleanNotes(body.notes);
  if (has("address")) patch.address = cleanAddress(body.address);
  if (has("inactive_types")) patch.inactive_types = cleanSnowTypes(body.inactive_types);
  if (has("position") && Number.isFinite(Number(body.position))) patch.position = Math.max(0, Math.round(Number(body.position)));
  if (has("route_id") && Number.isInteger(Number(body.route_id))) patch.route_id = Number(body.route_id);
  if (has("assigned_to")) {
    patch.assigned_to = typeof body.assigned_to === "string" && body.assigned_to ? body.assigned_to : null;
    patch.assigned_name = patch.assigned_to && typeof body.assigned_name === "string" ? body.assigned_name.slice(0, 120) : null;
  }
  if (Object.keys(patch).length === 0) return fail("Nothing to update.", 400);

  // moving to another route: make sure it exists
  if (patch.route_id !== undefined) {
    const r = await db.from("snow_dispatch_routes").select("id").eq("id", patch.route_id).single();
    if (r.error || !r.data) return fail("That route no longer exists.", 404);
  }

  patch.updated_at = new Date().toISOString();
  const up = await db.from("snow_dispatch_locations").update(patch).eq("id", id).select(LOC_COLS).single();
  if (up.error) return dbError(up.error.message);
  return NextResponse.json({ location: toLocation(up.data, who.userId) }, { headers: noStore });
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
