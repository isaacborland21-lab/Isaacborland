import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import { isResponse } from "@/lib/graffitiServer";
import { ROUTE_COLS, dbError, loadRouteAssignees, loadSnowType, noStore, requireDispatch, toRoute } from "@/lib/snowDispatchServer";

export const dynamic = "force-dynamic";
export const revalidate = 0;
export const fetchCache = "force-no-store";

/**
 * Everyone's status: each route with its people and how many spots are done / in progress / left for
 * today's storm. Any snow user can read it — it powers the "where is everyone" page.
 */
export async function GET() {
  const who = await requireDispatch();
  if (isResponse(who)) return who;
  const db = getSupabaseAdmin();

  const [routesRes, locsRes, snowType] = await Promise.all([
    db.from("snow_dispatch_routes").select(ROUTE_COLS).order("position", { ascending: true }).order("id", { ascending: true }),
    db.from("snow_dispatch_locations").select("route_id, status, inactive_types"),
    loadSnowType(db),
  ]);
  if (routesRes.error) return dbError(routesRes.error.message);
  if (locsRes.error) return dbError(locsRes.error.message);

  const routes = (routesRes.data ?? []).map(toRoute);
  const assigneesByRoute = await loadRouteAssignees(db, routes.map((r) => r.id));

  const tally = new Map<number, { todo: number; in_progress: number; done: number }>();
  for (const row of locsRes.data ?? []) {
    const r = row as Record<string, unknown>;
    const inactive = Array.isArray(r.inactive_types) ? (r.inactive_types as string[]) : [];
    if (inactive.includes(snowType)) continue; // not plowed in today's storm
    const rid = Number(r.route_id);
    const t = tally.get(rid) ?? tally.set(rid, { todo: 0, in_progress: 0, done: 0 }).get(rid)!;
    const st = String(r.status ?? "todo");
    if (st === "done") t.done++;
    else if (st === "in_progress") t.in_progress++;
    else t.todo++;
  }

  const out = routes.map((r) => {
    const t = tally.get(r.id) ?? { todo: 0, in_progress: 0, done: 0 };
    return { id: r.id, name: r.name, assignees: assigneesByRoute.get(r.id) ?? [], todo: t.todo, in_progress: t.in_progress, done: t.done, total: t.todo + t.in_progress + t.done };
  });

  return NextResponse.json({ snowType, routes: out, me: who.userId }, { headers: noStore });
}
