import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import { fail, isResponse } from "@/lib/graffitiServer";
import { dbError, noStore, requireDispatch } from "@/lib/snowDispatchServer";
import { MAX_SET_NOTE, isSetKind } from "@/lib/snowBoard";
import { denverDay, isMissingTable } from "@/lib/snowBoardServer";

export const dynamic = "force-dynamic";

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
// How far ahead (and back) a block can be set. The board shows 14 days; a little slack either side.
const MAX_AHEAD_DAYS = 30;
const MAX_BACK_DAYS = 2;

type Target = { crewId: string; date: string };

/** Pull and check { crew_id, date } from a request body. */
async function readTarget(body: Record<string, unknown>): Promise<Target | NextResponse> {
  const crewId = typeof body.crew_id === "string" ? body.crew_id.trim() : "";
  const date = typeof body.date === "string" ? body.date.trim() : "";
  if (!crewId || crewId.length > 80) return fail("Pick a person.", 400);
  if (!DAY_RE.test(date) || isNaN(new Date(date + "T12:00:00Z").getTime())) return fail("Pick a day.", 400);
  const today = new Date(denverDay(new Date()) + "T12:00:00Z").getTime();
  const diff = Math.round((new Date(date + "T12:00:00Z").getTime() - today) / 86_400_000);
  if (diff > MAX_AHEAD_DAYS || diff < -MAX_BACK_DAYS) return fail("That day isn't on the board.", 400);
  return { crewId, date };
}

const notReady = () => fail("Setting a status isn't switched on yet (the database table hasn't been added).", 503);

/**
 * Set a person's status for a day by hand: busy, on snow, or out, with an optional short note. It wins over
 * their calendar for that day until cleared. Any signed-in snow user can set any block; who set it is kept
 * and shown on the block's sheet.
 */
export async function PUT(request: Request) {
  const who = await requireDispatch();
  if (isResponse(who)) return who;
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return fail("Invalid request.", 400);
  }
  const target = await readTarget(body);
  if (target instanceof NextResponse) return target;
  if (!isSetKind(body.kind)) return fail("Pick busy, on snow, or out.", 400);
  const note = typeof body.note === "string" ? body.note.replace(/\s+/g, " ").trim().slice(0, MAX_SET_NOTE) : "";

  const db = getSupabaseAdmin();
  const crewRes = await db.from("snowday_crew").select("id").eq("id", target.crewId).maybeSingle();
  if (crewRes.error) return dbError(crewRes.error.message);
  if (!crewRes.data) return fail("That person isn't on the board.", 404);

  const row = {
    id: `${target.crewId}__${target.date}`,
    crew_id: target.crewId,
    date: target.date,
    kind: body.kind,
    note,
    set_by: who.userId,
    set_by_name: who.name,
    set_at: new Date().toISOString(),
  };
  const res = await db.from("snowday_override").upsert(row, { onConflict: "id" }).select("kind, note, set_by_name, set_at").single();
  if (res.error) return isMissingTable(res.error) ? notReady() : dbError(res.error.message);
  const r = res.data as { kind: string; note: string; set_by_name: string; set_at: string };
  return NextResponse.json({ set: { kind: r.kind, note: r.note, byName: r.set_by_name, at: r.set_at } }, { headers: noStore });
}

/** Clear a hand-set status so the block goes back to what the calendar says. */
export async function DELETE(request: Request) {
  const who = await requireDispatch();
  if (isResponse(who)) return who;
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return fail("Invalid request.", 400);
  }
  const target = await readTarget(body);
  if (target instanceof NextResponse) return target;
  const res = await getSupabaseAdmin().from("snowday_override").delete().eq("id", `${target.crewId}__${target.date}`);
  if (res.error) return isMissingTable(res.error) ? notReady() : dbError(res.error.message);
  return NextResponse.json({ ok: true }, { headers: noStore });
}
