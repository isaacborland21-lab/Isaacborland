import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import { fail, isResponse } from "@/lib/graffitiServer";
import { EMPTY_PLAN, cleanPlanGeojson, cleanSnowType } from "@/lib/snowDispatch";
import { dbError, noStore, requireDispatch } from "@/lib/snowDispatchServer";

export const dynamic = "force-dynamic";

type Ctx = { params: { id: string } };
const locId = (s: string) => (/^\d{1,15}$/.test(s) && Number(s) > 0 ? Number(s) : null);

/** The plow plan drawn for one spot at one snow type. Any snow user may read it. */
export async function GET(request: Request, { params }: Ctx) {
  const who = await requireDispatch();
  if (isResponse(who)) return who;
  const id = locId(params.id);
  if (id === null) return fail("Location not found.", 404);
  const type = cleanSnowType(new URL(request.url).searchParams.get("type"));
  if (!type) return fail("Pick light, heavy, or 4\"+.", 400);

  const db = getSupabaseAdmin();
  const res = await db.from("snow_dispatch_location_plans").select("geojson").eq("location_id", id).eq("snow_type", type).maybeSingle();
  if (res.error) return dbError(res.error.message);
  return NextResponse.json({ snow_type: type, geojson: res.data ? cleanPlanGeojson(res.data.geojson) : EMPTY_PLAN }, { headers: noStore });
}

/** Owner: save the drawing for one spot at one snow type. */
export async function PUT(request: Request, { params }: Ctx) {
  const who = await requireDispatch(true);
  if (isResponse(who)) return who;
  const id = locId(params.id);
  if (id === null) return fail("Location not found.", 404);
  let body: { snow_type?: unknown; geojson?: unknown };
  try {
    body = await request.json();
  } catch {
    return fail("Invalid request.", 400);
  }
  const type = cleanSnowType(body.snow_type);
  if (!type) return fail("Pick light, heavy, or 4\"+.", 400);
  const geojson = cleanPlanGeojson(body.geojson);

  const db = getSupabaseAdmin();
  const loc = await db.from("snow_dispatch_locations").select("id").eq("id", id).maybeSingle();
  if (loc.error) return dbError(loc.error.message);
  if (!loc.data) return fail("Location not found.", 404);

  const up = await db
    .from("snow_dispatch_location_plans")
    .upsert({ location_id: id, snow_type: type, geojson, updated_at: new Date().toISOString() }, { onConflict: "location_id,snow_type" });
  if (up.error) return dbError(up.error.message);
  return NextResponse.json({ snow_type: type, geojson }, { headers: noStore });
}
