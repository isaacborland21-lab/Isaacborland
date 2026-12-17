import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import { isResponse } from "@/lib/graffitiServer";
import { isActiveForType } from "@/lib/snowDispatch";
import {
  LOC_COLS,
  ROUTE_COLS,
  dbError,
  loadPlaces,
  loadRouteAssignees,
  loadSnowType,
  noStore,
  requireDispatch,
  toLocation,
  toRoute,
  withPlace,
} from "@/lib/snowDispatchServer";

export const dynamic = "force-dynamic";
export const revalidate = 0;
export const fetchCache = "force-no-store";

/**
 * Everyone's status: each route with its people and how many spots are done / in progress / left, plus a
 * per-spot list (name, route, status, who started/finished it and when) so the "By person" view can show
 * where each person is now and which spots they've finished and how long each took. Any snow user can read it.
 */
export async function GET() {
  const who = await requireDispatch();
  if (isResponse(who)) return who;
  const db = getSupabaseAdmin();

  const [routesRes, locsRes, snowType] = await Promise.all([
    db.from("snow_dispatch_routes").select(ROUTE_COLS).order("position", { ascending: true }).order("id", { ascending: true }),
    db.from("snow_dispatch_locations").select(LOC_COLS).order("position", { ascending: true }).order("id", { ascending: true }),
    loadSnowType(db),
  ]);
  if (routesRes.error) return dbError(routesRes.error.message);
  if (locsRes.error) return dbError(locsRes.error.message);

  const routes = (routesRes.data ?? []).map(toRoute);
  const routeName = new Map<number, string>(routes.map((r) => [r.id, r.name]));
  const assigneesByRoute = await loadRouteAssignees(db, routes.map((r) => r.id));

  const rows = (locsRes.data ?? []) as Record<string, unknown>[];
  const placeIds = Array.from(new Set(rows.map((r) => Number(r.place_id)).filter((n) => Number.isFinite(n))));
  const places = await loadPlaces(db, placeIds);
  const allLocs = rows.map((row) => toLocation(withPlace(row, places), who.userId));
  // Storm sizes are parked (snowType defaults to "light", no spot has inactive_types), so this is a no-op
  // today — kept so the backend stays correct if storm sizes come back.
  const active = allLocs.filter((l) => isActiveForType(l, snowType));

  const tally = new Map<number, { todo: number; in_progress: number; done: number }>();
  for (const l of active) {
    const t = tally.get(l.route_id) ?? tally.set(l.route_id, { todo: 0, in_progress: 0, done: 0 }).get(l.route_id)!;
    if (l.status === "done") t.done++;
    else if (l.status === "in_progress") t.in_progress++;
    else t.todo++;
  }

  const outRoutes = routes.map((r) => {
    const t = tally.get(r.id) ?? { todo: 0, in_progress: 0, done: 0 };
    return { id: r.id, name: r.name, assignees: assigneesByRoute.get(r.id) ?? [], todo: t.todo, in_progress: t.in_progress, done: t.done, total: t.todo + t.in_progress + t.done };
  });

  const locations = active.map((l) => ({
    id: l.id,
    route_id: l.route_id,
    route_name: routeName.get(l.route_id) ?? "",
    name: l.name,
    status: l.status,
    assigned_name: l.assigned_name,
    started_at: l.started_at,
    started_by_name: l.started_by_name,
    done_at: l.done_at,
    done_by_name: l.done_by_name,
  }));

  return NextResponse.json({ snowType, routes: outRoutes, locations, me: who.userId }, { headers: noStore });
}
