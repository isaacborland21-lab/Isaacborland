import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import { fail, isResponse, readInput } from "@/lib/graffitiServer";
import { CurrentSidewalk, computeSidewalkUpdate } from "@/lib/sidewalks";
import { SIDEWALK_COLS, dbError, loadTz, requireSidewalks, toSidewalk } from "@/lib/sidewalksServer";

export const dynamic = "force-dynamic";

type Ctx = { params: { id: string } };
const parseId = (s: string) => (/^\d{1,15}$/.test(s) && Number(s) > 0 ? Number(s) : null);

/** Tap Done (act=finish), undo a mis-tapped Done (act=reopen), or fix any field afterwards. Anyone on the tab can. */
export async function PATCH(request: Request, { params }: Ctx) {
  const who = await requireSidewalks();
  if (isResponse(who)) return who;
  const id = parseId(params.id);
  if (id === null) return fail("Bad id.", 400);
  const input = await readInput(request);
  if (isResponse(input)) return input;

  const db = getSupabaseAdmin();
  const { data: row, error: readErr } = await db.from("sidewalk_jobs").select(SIDEWALK_COLS).eq("id", id).maybeSingle();
  if (readErr) return dbError(readErr.message);
  if (!row) return fail("That property isn't in the list any more.", 404);
  const current = toSidewalk(row as unknown as Record<string, unknown>, who.userId);

  const tz = await loadTz(db);
  const result = computeSidewalkUpdate(current as CurrentSidewalk, input.fields, Date.now(), tz);
  if (!result.ok) return fail(result.error, 400);

  const update: Record<string, unknown> = { ...result.patch, updated_at: new Date().toISOString() };
  if (result.patch.status === "done") update.done_by_name = who.name;
  else if (result.patch.status === "on_site") update.done_by_name = null;

  const { data, error } = await db.from("sidewalk_jobs").update(update).eq("id", id).select(SIDEWALK_COLS).single();
  if (error || !data) return dbError(error?.message ?? "Could not save the change.");
  return NextResponse.json({ row: toSidewalk(data as unknown as Record<string, unknown>, who.userId) });
}

/** Only whoever logged it, or the owner, may delete it. */
export async function DELETE(_request: Request, { params }: Ctx) {
  const who = await requireSidewalks();
  if (isResponse(who)) return who;
  const id = parseId(params.id);
  if (id === null) return fail("Bad id.", 400);

  const db = getSupabaseAdmin();
  const { data: row, error: readErr } = await db.from("sidewalk_jobs").select("id, created_by").eq("id", id).maybeSingle();
  if (readErr) return dbError(readErr.message);
  if (!row) return fail("That property isn't in the list any more.", 404);
  if (!who.owner && (row as { created_by: string }).created_by !== who.userId) {
    return fail("Only the person who logged this (or Isaac) can delete it.", 403);
  }
  const { error } = await db.from("sidewalk_jobs").delete().eq("id", id);
  if (error) return dbError(error.message);
  return NextResponse.json({ ok: true });
}
