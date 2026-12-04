import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import { fail, isResponse, removePhotos } from "@/lib/graffitiServer";
import { SNOW_PHOTO_BUCKET, dbError, loadLocationPhotos, noStore, requireDispatch } from "@/lib/snowDispatchServer";

export const dynamic = "force-dynamic";

type Ctx = { params: { id: string; photoId: string } };
const num = (s: string) => (/^\d{1,15}$/.test(s) && Number(s) > 0 ? Number(s) : null);

/** Owner: remove one reference photo from a location. */
export async function DELETE(_request: Request, { params }: Ctx) {
  const who = await requireDispatch(true);
  if (isResponse(who)) return who;
  const id = num(params.id);
  const photoId = num(params.photoId);
  if (id === null || photoId === null) return fail("Not found.", 404);

  const db = getSupabaseAdmin();
  const del = await db.from("snow_dispatch_location_photos").delete().eq("id", photoId).eq("location_id", id).select("name").single();
  if (del.error) return dbError(del.error.message);
  if (del.data?.name) await removePhotos(db, [String(del.data.name)], SNOW_PHOTO_BUCKET);

  const photos = (await loadLocationPhotos(db, [id])).get(id) ?? [];
  return NextResponse.json({ photos }, { headers: noStore });
}
