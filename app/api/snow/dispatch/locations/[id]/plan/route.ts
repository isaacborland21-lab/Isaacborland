import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import { fail, isResponse } from "@/lib/graffitiServer";
import { EMPTY_PLAN, cleanPlanGeojson, cleanSnowType, cleanSnowTypes } from "@/lib/snowDispatch";
import { Db } from "@/lib/graffitiServer";
import { dbError, noStore, requireDispatch } from "@/lib/snowDispatchServer";

export const dynamic = "force-dynamic";

type Ctx = { params: { id: string } };
const locId = (s: string) => (/^\d{1,15}$/.test(s) && Number(s) > 0 ? Number(s) : null);

// The plan is stored on the shared place, so resolve the placement's place id first (that's why editing a
// map on any route updates it for every route the spot is on).
async function placeOf(db: Db, id: number): Promise<number | null> {
  const loc = await db.from("snow_dispatch_locations").select("place_id").eq("id", id).maybeSingle();
  if (loc.error || !loc.data || loc.data.place_id === null) return null;
  return Number(loc.data.place_id);
}

/** The plow plan drawn for one spot at one snow type. Any snow user may read it. */
export async function GET(request: Request, { params }: Ctx) {
  const who = await requireDispatch();
  if (isResponse(who)) return who;
  const id = locId(params.id);
  if (id === null) return fail("Spot not found.", 404);
  const type = cleanSnowType(new URL(request.url).searchParams.get("type"));
  if (!type) return fail("Pick light, heavy, or 4\"+.", 400);

  const db = getSupabaseAdmin();
  const placeId = await placeOf(db, id);
  if (placeId === null) return fail("Spot not found.", 404);
  const res = await db.from("snow_dispatch_place_plans").select("geojson").eq("place_id", placeId).eq("snow_type", type).maybeSingle();
  if (res.error) return dbError(res.error.message);
  return NextResponse.json({ snow_type: type, geojson: res.data ? cleanPlanGeojson(res.data.geojson) : EMPTY_PLAN }, { headers: noStore });
}

/** Owner: save the drawing for one spot, for one or more snow types (so one map can cover several storms). */
export async function PUT(request: Request, { params }: Ctx) {
  const who = await requireDispatch(true);
  if (isResponse(who)) return who;
  const id = locId(params.id);
  if (id === null) return fail("Location not found.", 404);
  let body: { snow_type?: unknown; snow_types?: unknown; geojson?: unknown };
  try {
    body = await request.json();
  } catch {
    return fail("Invalid request.", 400);
  }
  // Accept a list (snow_types) or a single type (snow_type, kept for older callers).
  const types = body.snow_types !== undefined ? cleanSnowTypes(body.snow_types) : [cleanSnowType(body.snow_type)].filter((t): t is NonNullable<typeof t> => t !== null);
  if (types.length === 0) return fail("Pick at least one of light, heavy, or 4\"+.", 400);
  const geojson = cleanPlanGeojson(body.geojson);
  const now = new Date().toISOString();

  const db = getSupabaseAdmin();
  const placeId = await placeOf(db, id);
  if (placeId === null) return fail("Spot not found.", 404);

  const up = await db
    .from("snow_dispatch_place_plans")
    .upsert(types.map((snow_type) => ({ place_id: placeId, snow_type, geojson, updated_at: now })), { onConflict: "place_id,snow_type" });
  if (up.error) return dbError(up.error.message);
  return NextResponse.json({ snow_types: types, geojson }, { headers: noStore });
}

/** Owner: delete the drawn map for one spot at one snow type. */
export async function DELETE(request: Request, { params }: Ctx) {
  const who = await requireDispatch(true);
  if (isResponse(who)) return who;
  const id = locId(params.id);
  if (id === null) return fail("Spot not found.", 404);
  const type = cleanSnowType(new URL(request.url).searchParams.get("type"));
  if (!type) return fail("Pick light, heavy, or 4\"+.", 400);

  const db = getSupabaseAdmin();
  const placeId = await placeOf(db, id);
  if (placeId === null) return fail("Spot not found.", 404);
  const del = await db.from("snow_dispatch_place_plans").delete().eq("place_id", placeId).eq("snow_type", type);
  if (del.error) return dbError(del.error.message);
  return NextResponse.json({ snow_type: type, deleted: true }, { headers: noStore });
}
