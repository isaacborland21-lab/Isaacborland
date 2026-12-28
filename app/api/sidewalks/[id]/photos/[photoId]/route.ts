import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import { fail, isResponse, removePhotos } from "@/lib/graffitiServer";
import { dbError, loadMorePhotos, requireSidewalks } from "@/lib/sidewalksServer";

export const dynamic = "force-dynamic";

type Ctx = { params: { id: string; photoId: string } };
const parseId = (s: string) => (/^\d{1,15}$/.test(s) && Number(s) > 0 ? Number(s) : null);

/** Remove one extra photo. Anyone on the tab can, the same as replacing a before or after photo. */
export async function DELETE(_request: Request, { params }: Ctx) {
  const who = await requireSidewalks();
  if (isResponse(who)) return who;
  const id = parseId(params.id);
  const photoId = parseId(params.photoId);
  if (id === null || photoId === null) return fail("Bad id.", 400);

  const db = getSupabaseAdmin();
  const { data, error } = await db.from("sidewalk_photos").delete().eq("id", photoId).eq("job_id", id).select("name").maybeSingle();
  if (error) return dbError(error.message);
  if (data) await removePhotos(db, [(data as unknown as { name: string }).name]);
  const now = await loadMorePhotos(db, id);
  if (now.error) return fail("The photo was removed but the list could not be loaded. Reload the page.", 500);
  return NextResponse.json({ photos: now.photos });
}
