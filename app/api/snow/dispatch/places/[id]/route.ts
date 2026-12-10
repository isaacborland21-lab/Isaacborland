import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import { fail, isResponse, removePhotos } from "@/lib/graffitiServer";
import { cleanAddress, cleanLocName, cleanNotes, cleanPin } from "@/lib/snowDispatch";
import { SNOW_PHOTO_BUCKET, dbError, noStore, requireDispatch } from "@/lib/snowDispatchServer";

export const dynamic = "force-dynamic";

type Ctx = { params: { id: string } };
const placeId = (s: string) => (/^\d{1,15}$/.test(s) && Number(s) > 0 ? Number(s) : null);

/** Owner: edit a shared spot's name / address / pin / notes (changes it on every route it's on). */
export async function PUT(request: Request, { params }: Ctx) {
  const who = await requireDispatch(true);
  if (isResponse(who)) return who;
  const id = placeId(params.id);
  if (id === null) return fail("Spot not found.", 404);

  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return fail("Invalid request.", 400);
  }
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
  if (has("notes")) patch.notes = cleanNotes(body.notes);
  if (has("address")) patch.address = cleanAddress(body.address);
  if (Object.keys(patch).length === 0) return fail("Nothing to update.", 400);

  patch.updated_at = new Date().toISOString();
  const db = getSupabaseAdmin();
  const up = await db.from("snow_dispatch_places").update(patch).eq("id", id).select("id").single();
  if (up.error) return dbError(up.error.message);
  if (!up.data) return fail("Spot not found.", 404);
  return NextResponse.json({ ok: true }, { headers: noStore });
}

/** Owner: delete a spot from the master list — removes it from every route, plus its shared map and photos. */
export async function DELETE(_request: Request, { params }: Ctx) {
  const who = await requireDispatch(true);
  if (isResponse(who)) return who;
  const id = placeId(params.id);
  if (id === null) return fail("Spot not found.", 404);

  const db = getSupabaseAdmin();
  const phs = await db.from("snow_dispatch_place_photos").select("name").eq("place_id", id);
  // Remove the placements on every route first (that FK isn't cascading), then the place itself —
  // deleting the place cascades its plans and photo rows.
  const delLocs = await db.from("snow_dispatch_locations").delete().eq("place_id", id);
  if (delLocs.error) return dbError(delLocs.error.message);
  const del = await db.from("snow_dispatch_places").delete().eq("id", id).select("id").single();
  if (del.error) return dbError(del.error.message);
  if (!phs.error && phs.data?.length) await removePhotos(db, phs.data.map((p) => String((p as { name: unknown }).name)), SNOW_PHOTO_BUCKET);
  return NextResponse.json({ ok: true }, { headers: noStore });
}
