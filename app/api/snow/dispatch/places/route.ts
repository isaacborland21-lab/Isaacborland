import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import { isResponse } from "@/lib/graffitiServer";
import { SnowType } from "@/lib/snowDispatch";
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
