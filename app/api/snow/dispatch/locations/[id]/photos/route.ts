import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import { Db, checkPhoto, fail, isResponse, readInput, removePhotos, uploadPhoto } from "@/lib/graffitiServer";
import { MAX_PHOTOS_PER_LOCATION } from "@/lib/snowDispatch";
import { SNOW_PHOTO_BUCKET, dbError, loadLocationPhotos, noStore, requireDispatch } from "@/lib/snowDispatchServer";

export const dynamic = "force-dynamic";

type Ctx = { params: { id: string } };
const locId = (s: string) => (/^\d{1,15}$/.test(s) && Number(s) > 0 ? Number(s) : null);

// Photos live on the shared place, so resolve the placement's place id (a photo shows on every route the spot is on).
async function placeOf(db: Db, id: number): Promise<number | null> {
  const loc = await db.from("snow_dispatch_locations").select("place_id").eq("id", id).maybeSingle();
  if (loc.error || !loc.data || loc.data.place_id === null) return null;
  return Number(loc.data.place_id);
}

/** Owner: add one reference photo to a spot. The browser resizes/re-encodes to JPEG and sends one at a time. */
export async function POST(request: Request, { params }: Ctx) {
  const who = await requireDispatch(true);
  if (isResponse(who)) return who;
  const id = locId(params.id);
  if (id === null) return fail("Spot not found.", 404);

  const input = await readInput(request);
  if (isResponse(input)) return input;
  if (!input.photo) return fail("Choose a photo to add.", 400);

  const db = getSupabaseAdmin();
  const placeId = await placeOf(db, id);
  if (placeId === null) return fail("Spot not found.", 404);

  const have = await db.from("snow_dispatch_place_photos").select("id, position").eq("place_id", placeId).order("position", { ascending: false }).limit(1);
  if (have.error) return dbError(have.error.message);
  const countRes = await db.from("snow_dispatch_place_photos").select("id", { count: "exact", head: true }).eq("place_id", placeId);
  if (countRes.error) return dbError(countRes.error.message);
  if ((countRes.count ?? 0) >= MAX_PHOTOS_PER_LOCATION) return fail(`This spot already has ${MAX_PHOTOS_PER_LOCATION} photos (the most it can hold).`, 409);

  const checked = await checkPhoto(input.photo);
  if (!checked.ok) return fail(checked.error, 400);
  const up = await uploadPhoto(db, checked.bytes, SNOW_PHOTO_BUCKET);
  if (!up.ok) return fail(up.error, 500);

  const position = (have.data?.[0]?.position ?? -1) + 1;
  const ins = await db.from("snow_dispatch_place_photos").insert({ place_id: placeId, name: up.name, position });
  if (ins.error) {
    await removePhotos(db, [up.name], SNOW_PHOTO_BUCKET);
    return dbError(ins.error.message);
  }

  const photos = (await loadLocationPhotos(db, [placeId])).get(placeId) ?? [];
  return NextResponse.json({ photos }, { status: 201, headers: noStore });
}

/** Owner: the spot's photos (used to refresh after an upload). */
export async function GET(_request: Request, { params }: Ctx) {
  const who = await requireDispatch(true);
  if (isResponse(who)) return who;
  const id = locId(params.id);
  if (id === null) return fail("Spot not found.", 404);
  const db = getSupabaseAdmin();
  const placeId = await placeOf(db, id);
  if (placeId === null) return fail("Spot not found.", 404);
  const photos = (await loadLocationPhotos(db, [placeId])).get(placeId) ?? [];
  return NextResponse.json({ photos }, { headers: noStore });
}
