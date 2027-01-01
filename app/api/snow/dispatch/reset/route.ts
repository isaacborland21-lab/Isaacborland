import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import { fail, isResponse } from "@/lib/graffitiServer";
import { LOC_COLS, dbError, loadPlaces, loadRouteNames, loadSnowType, logDispatch, noStore, requireDispatch, toLocation, withPlace } from "@/lib/snowDispatchServer";

export const dynamic = "force-dynamic";

/**
 * POST — reset every spot on the board back to "to do", clearing who started/finished it. Who is assigned to
 * each route and spot stays as it is, so crew keep their routes and maps from storm to storm; change those in
 * the Assign tab. Owner or snow manager only. Who started and finished each spot is copied to the plow log
 * first, so the reset never loses the record of the work.
 */
export async function POST() {
  const who = await requireDispatch();
  if (isResponse(who)) return who;
  if (!who.manage) return fail("Only Isaac or a snow manager can reset the board.", 403);

  const db = getSupabaseAdmin();
  const before = await db.from("snow_dispatch_locations").select(LOC_COLS).neq("status", "todo");
  if (before.error) return dbError(before.error.message);
  const beforeRows = before.data ?? [];
  const places = await loadPlaces(db, Array.from(new Set(beforeRows.map((r) => Number((r as Record<string, unknown>).place_id)))));
  const worked = beforeRows.map((r) => toLocation(withPlace(r as Record<string, unknown>, places), who.userId));
  if (worked.length > 0) {
    const [routeNames, snowType] = await Promise.all([loadRouteNames(db, Array.from(new Set(worked.map((l) => l.route_id)))), loadSnowType(db)]);
    const saved = await logDispatch(db, worked.map((l) => ({ action: "board_reset" as const, spot: l, routeName: routeNames.get(l.route_id) ?? null })), who, snowType);
    if (!saved) return fail("Couldn't save the plow log, so the board wasn't reset. Nothing was cleared; try again.", 500);
  }

  const now = new Date().toISOString();
  const up = await db
    .from("snow_dispatch_locations")
    .update({ status: "todo", started_at: null, started_by_name: null, done_at: null, done_by_name: null, updated_at: now })
    .neq("status", "todo")
    .select("id");
  if (up.error) return dbError(up.error.message);

  return NextResponse.json({ reset: up.data?.length ?? 0 }, { headers: noStore });
}
