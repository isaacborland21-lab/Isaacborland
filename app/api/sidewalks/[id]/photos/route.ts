import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import { checkPhoto, fail, isResponse, readInput, removePhotos, uploadPhoto } from "@/lib/graffitiServer";
import { MAX_MORE_PHOTOS } from "@/lib/sidewalks";
import { dbError, loadMorePhotos, requireSidewalks } from "@/lib/sidewalksServer";

export const dynamic = "force-dynamic";

type Ctx = { params: { id: string } };
const parseId = (s: string) => (/^\d{1,15}$/.test(s) && Number(s) > 0 ? Number(s) : null);

/** Add one extra photo, on site or after the job is done. Never changes the times or the bill. The phone sends them one at a time. */
export async function POST(request: Request, { params }: Ctx) {
  const who = await requireSidewalks();
  if (isResponse(who)) return who;
  const id = parseId(params.id);
  if (id === null) return fail("Bad id.", 400);
  const input = await readInput(request);
  if (isResponse(input)) return input;
  if (!input.photo) return fail("Choose a photo to add.", 400);

  const db = getSupabaseAdmin();
  const { data: row, error: readErr } = await db.from("sidewalk_jobs").select("id").eq("id", id).maybeSingle();
  if (readErr) return dbError(readErr.message);
  if (!row) return fail("That property isn't in the list any more.", 404);
  const have = await loadMorePhotos(db, id);
  if (have.error) return dbError(have.error);
  if (have.photos.length >= MAX_MORE_PHOTOS) return fail(`This property already has ${MAX_MORE_PHOTOS} extra photos (the most it can hold).`, 409);

  const checked = await checkPhoto(input.photo);
  if (!checked.ok) return fail(checked.error, 400);
  const up = await uploadPhoto(db, checked.bytes);
  if (!up.ok) return fail(up.error, 500);
  const { error } = await db.from("sidewalk_photos").insert({ job_id: id, name: up.name, added_by_name: who.name });
  if (error) {
    await removePhotos(db, [up.name]);
    return dbError(error.message);
  }
  const now = await loadMorePhotos(db, id);
  if (now.error) return fail("The photo was added but the list could not be loaded. Reload the page.", 500);
  return NextResponse.json({ photos: now.photos }, { status: 201 });
}
