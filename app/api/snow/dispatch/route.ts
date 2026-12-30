import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import { fail, isResponse } from "@/lib/graffitiServer";
import { ROUTE_ID_RE } from "@/lib/snow";
import { cleanRouteName } from "@/lib/snowDispatch";
import { LOC_COLS, ROUTE_COLS, dbError, loadCrew, loadLocationPhotos, loadPlaces, loadPlanTypes, loadPlans, loadRouteAssignees, loadSnowType, loadTimes, noStore, requireDispatch, toLocation, toRoute, withPlace } from "@/lib/snowDispatchServer";

export const dynamic = "force-dynamic";
export const revalidate = 0;
export const fetchCache = "force-no-store";

/** The dispatch board. Owner: every route + location, plus the crew list for assigning. Crew: only the spots assigned to them. */
export async function GET() {
  const who = await requireDispatch();
  if (isResponse(who)) return who;
  const db = getSupabaseAdmin();

  const [routesRes, locsRes, times] = await Promise.all([
    db.from("snow_dispatch_routes").select(ROUTE_COLS).order("position", { ascending: true }).order("id", { ascending: true }),
    db.from("snow_dispatch_locations").select(LOC_COLS).order("position", { ascending: true }).order("id", { ascending: true }),
    loadTimes(db),
  ]);
  if (routesRes.error) return dbError(routesRes.error.message);
  if (locsRes.error) return dbError(locsRes.error.message);

  const baseRoutes = (routesRes.data ?? []).map(toRoute);
  const rows = locsRes.data ?? [];

  // A route is assigned to a group of people; attach each route's people.
  const assigneesByRoute = await loadRouteAssignees(db, baseRoutes.map((r) => r.id));
  const allRoutes = baseRoutes.map((r) => ({ ...r, start_time: times.route.get(r.id) ?? null, assignees: assigneesByRoute.get(r.id) ?? [] }));
  const myRoutes = new Set<number>();
  for (const [rid, people] of assigneesByRoute) if (people.some((p) => p.user_id === who.userId)) myRoutes.add(rid);

  const snowType = await loadSnowType(db);
  // Crew see every spot on the routes they're on (plus any spot pinned straight to them), for today's storm.
  // The owner and snow managers see everything.
  const inToday = (r: Record<string, unknown>) => !(Array.isArray(r.inactive_types) ? r.inactive_types : []).includes(snowType);
  const visible = who.manage
    ? rows
    : rows.filter((r) => inToday(r) && (myRoutes.has(Number((r as { route_id: unknown }).route_id)) || (r as { assigned_to?: string }).assigned_to === who.userId));
  // Spot name/pin/notes + map + photos are shared per place, so load them by place id and hand each
  // placement its place's data.
  const placeIds = Array.from(new Set(visible.map((r) => Number((r as { place_id: unknown }).place_id))));
  const [places, photos, plans, planTypes] = await Promise.all([loadPlaces(db, placeIds), loadLocationPhotos(db, placeIds), loadPlans(db, placeIds, snowType), loadPlanTypes(db, placeIds)]);
  const toLoc = (r: Record<string, unknown>) => {
    const pid = Number(r.place_id);
    return { ...toLocation(withPlace(r, places), who.userId, photos.get(pid) ?? [], plans.get(pid) ?? null, planTypes.get(pid) ?? []), by_time: times.spot.get(Number(r.id)) ?? null };
  };

  if (who.manage) {
    const crew = await loadCrew();
    return NextResponse.json({ routes: allRoutes, locations: rows.map(toLoc), crew, owner: true, canManage: true, canSetStorm: who.canSetStorm, snowType, me: who.userId }, { headers: noStore });
  }
  const mine = visible.map(toLoc);
  const routeIds = new Set<number>([...mine.map((l) => l.route_id), ...myRoutes]);
  return NextResponse.json({ routes: allRoutes.filter((r) => routeIds.has(r.id)), locations: mine, crew: [], owner: false, canManage: false, canSetStorm: who.canSetStorm, snowType, me: who.userId }, { headers: noStore });
}

/** Owner: create a dispatch route (a named group of locations), optionally tied to a route PDF. */
export async function POST(request: Request) {
  const who = await requireDispatch(true);
  if (isResponse(who)) return who;

  let body: { name?: unknown; pdf_route_id?: unknown };
  try {
    body = await request.json();
  } catch {
    return fail("Invalid request.", 400);
  }
  const name = cleanRouteName(body.name);
  if (!name.ok) return fail(name.error, 400);
  const pdfRouteId = typeof body.pdf_route_id === "string" && ROUTE_ID_RE.test(body.pdf_route_id) ? body.pdf_route_id : null;

  const db = getSupabaseAdmin();
  const last = await db.from("snow_dispatch_routes").select("position").order("position", { ascending: false }).limit(1);
  if (last.error) return dbError(last.error.message);
  const position = (last.data?.[0]?.position ?? -1) + 1;

  const ins = await db.from("snow_dispatch_routes").insert({ name: name.name, pdf_route_id: pdfRouteId, position }).select(ROUTE_COLS).single();
  if (ins.error) return dbError(ins.error.message);
  return NextResponse.json({ route: toRoute(ins.data) }, { headers: noStore });
}
