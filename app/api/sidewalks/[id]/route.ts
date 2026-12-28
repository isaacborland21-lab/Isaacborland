import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import { checkPhoto, fail, isResponse, readInput, removePhotos, uploadPhoto } from "@/lib/graffitiServer";
import { photoTime } from "@/lib/graffiti";
import { CurrentSidewalk, computeSidewalkUpdate } from "@/lib/sidewalks";
import { SIDEWALK_COLS, dbError, loadTz, requireSidewalks, toSidewalk } from "@/lib/sidewalksServer";

export const dynamic = "force-dynamic";

type Ctx = { params: { id: string } };
const parseId = (s: string) => (/^\d{1,15}$/.test(s) && Number(s) > 0 ? Number(s) : null);

/**
 * Tap Done (act=finish, with the AFTER photo as `photo`; the time left is when it was taken), undo a mis-tapped Done
 * (act=reopen), stop and restart the clock when leaving and coming back (act=pause / act=resume), replace a photo (photo_kind=before|after with `photo`), or fix any field afterwards. Anyone on the tab can.
 */
export async function PATCH(request: Request, { params }: Ctx) {
  const who = await requireSidewalks();
  if (isResponse(who)) return who;
  const id = parseId(params.id);
  if (id === null) return fail("Bad id.", 400);
  const input = await readInput(request);
  if (isResponse(input)) return input;
  const { fields, photo } = input;

  const finishing = fields.act === "finish";
  const kind: "before" | "after" | null = finishing ? "after" : fields.photo_kind === "before" || fields.photo_kind === "after" ? fields.photo_kind : null;
  if (finishing && !photo) return fail("Take the after photo to finish.", 400);
  if (photo && !kind) return fail("Say whether the photo is the before or after photo.", 400);

  const db = getSupabaseAdmin();
  const { data: row, error: readErr } = await db.from("sidewalk_jobs").select(SIDEWALK_COLS).eq("id", id).maybeSingle();
  if (readErr) return dbError(readErr.message);
  if (!row) return fail("That property isn't in the list any more.", 404);
  const current = toSidewalk(row as unknown as Record<string, unknown>, who.userId);

  const tz = await loadTz(db);
  const now = Date.now();
  const update: Record<string, unknown> = {};
  // a photo on its own (replace before/after from the edit sheet) changes nothing else
  const photoOnly = !!photo && !finishing && Object.keys(fields).every((k) => k === "photo_kind" || k === "photo_at");
  if (!photoOnly) {
    const result = computeSidewalkUpdate(current as CurrentSidewalk, fields, finishing ? photoTime(fields.photo_at, now) : now, tz);
    if (!result.ok) return fail(result.error, 400);
    Object.assign(update, result.patch);
    if (result.patch.status === "done") update.done_by_name = who.name;
    else if (result.patch.status === "on_site") update.done_by_name = null;
  }

  let newName: string | null = null;
  let oldName: string | null = null;
  if (photo && kind) {
    const checked = await checkPhoto(photo);
    if (!checked.ok) return fail(checked.error, 400);
    const up = await uploadPhoto(db, checked.bytes);
    if (!up.ok) return fail(up.error, 500);
    newName = up.name;
    oldName = kind === "before" ? current.before_photo : current.after_photo;
    update[kind === "before" ? "before_photo" : "after_photo"] = newName;
  }
  update.updated_at = new Date().toISOString();

  const { data, error } = await db.from("sidewalk_jobs").update(update).eq("id", id).select(SIDEWALK_COLS).single();
  if (error || !data) {
    await removePhotos(db, [newName]);
    return dbError(error?.message ?? "Could not save the change.");
  }
  await removePhotos(db, [oldName]);
  return NextResponse.json({ row: toSidewalk(data as unknown as Record<string, unknown>, who.userId) });
}

/** Only whoever logged it, or the owner, may delete it. */
export async function DELETE(_request: Request, { params }: Ctx) {
  const who = await requireSidewalks();
  if (isResponse(who)) return who;
  const id = parseId(params.id);
  if (id === null) return fail("Bad id.", 400);

  const db = getSupabaseAdmin();
  const { data: row, error: readErr } = await db.from("sidewalk_jobs").select("id, created_by, before_photo, after_photo, sidewalk_photos(name)").eq("id", id).maybeSingle();
  if (readErr) return dbError(readErr.message);
  if (!row) return fail("That property isn't in the list any more.", 404);
  const r = row as unknown as { created_by: string; before_photo: string | null; after_photo: string | null; sidewalk_photos: { name: string }[] | null };
  if (!who.owner && r.created_by !== who.userId) {
    return fail("Only the person who logged this (or Isaac) can delete it.", 403);
  }
  const { data: billed, error: billErr } = await db.from("sidewalk_invoices").select("invoice_no").contains("job_ids", [id]).limit(1).maybeSingle();
  if (billErr) return dbError(billErr.message);
  if (billed) return fail(`This property is on invoice ${(billed as unknown as { invoice_no: string }).invoice_no}, so it can't be deleted.`, 409);
  const { error } = await db.from("sidewalk_jobs").delete().eq("id", id);
  if (error) return dbError(error.message);
  await removePhotos(db, [r.before_photo, r.after_photo, ...(r.sidewalk_photos ?? []).map((p) => p.name)]);
  return NextResponse.json({ ok: true });
}
