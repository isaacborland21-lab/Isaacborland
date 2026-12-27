import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import { isResponse } from "@/lib/graffitiServer";
import { dbError, noStore, requireDispatch } from "@/lib/snowDispatchServer";
import { isSetKind, type BoardEvent, type BoardKind, type BoardRec } from "@/lib/snowBoard";
import { isMissingTable } from "@/lib/snowBoardServer";

export const dynamic = "force-dynamic";
export const revalidate = 0;
export const fetchCache = "force-no-store";

/**
 * The Snow Day Board: each crew member's schedule for the rolling window, pulled from their Google
 * Calendar by the "UB Snow Day Board — morning refresh" scheduled task (which writes straight into
 * snowday_crew / snowday_sched / snowday_meta via the service role), with any status someone set by
 * hand (snowday_override) laid over the calendar for that person and day.
 * Any signed-in snow user can see it.
 */
export async function GET() {
  const who = await requireDispatch();
  if (isResponse(who)) return who;
  const db = getSupabaseAdmin();

  // Hand-set statuses from yesterday on (older ones are off the board anyway).
  const since = new Date(Date.now() - 36 * 3600 * 1000).toISOString().slice(0, 10);

  const [crewRes, schedRes, metaRes, setRes] = await Promise.all([
    db.from("snowday_crew").select("id, name, sort").order("sort", { ascending: true }).order("id", { ascending: true }),
    db.from("snowday_sched").select("id, crew_id, date, kind, label, all_day, events"),
    db.from("snowday_meta").select("synced_at, first_day, days, tz").eq("id", "sync").maybeSingle(),
    db.from("snowday_override").select("id, crew_id, date, kind, note, set_by_name, set_at").gte("date", since),
  ]);
  if (crewRes.error) return dbError(crewRes.error.message);
  if (schedRes.error) return dbError(schedRes.error.message);
  // Until the snowday_override table is created the board still works, just without hand-set statuses.
  let canSet = true;
  if (setRes.error) {
    if (!isMissingTable(setRes.error)) return dbError(setRes.error.message);
    canSet = false;
  }

  const crew = (crewRes.data ?? []).map((r) => ({ id: String(r.id), name: String(r.name) }));

  const sched: Record<string, BoardRec> = {};
  for (const row of schedRes.data ?? []) {
    const r = row as Record<string, unknown>;
    const rawEvents = Array.isArray(r.events) ? (r.events as unknown[]) : [];
    const events: BoardEvent[] = rawEvents.map((e) => {
      const o = (e ?? {}) as Record<string, unknown>;
      return { at: o.at != null ? String(o.at) : "", t: o.t != null ? String(o.t) : "" };
    });
    sched[String(r.id)] = {
      kind: String(r.kind ?? "clear") as BoardKind,
      label: r.label != null ? String(r.label) : "",
      allDay: r.all_day != null ? String(r.all_day) : "",
      events,
    };
  }

  for (const row of canSet ? setRes.data ?? [] : []) {
    const r = row as Record<string, unknown>;
    if (!isSetKind(r.kind)) continue;
    const id = String(r.id);
    const cal: BoardRec = sched[id] ?? { kind: "clear", label: "", allDay: "", events: [] };
    const note = r.note != null ? String(r.note) : "";
    sched[id] = {
      ...cal,
      kind: r.kind,
      label: note,
      calKind: cal.kind,
      calLabel: cal.label,
      set: { kind: r.kind, note, byName: r.set_by_name != null ? String(r.set_by_name) : "", at: r.set_at != null ? String(r.set_at) : "" },
    };
  }

  const meta = metaRes.data as { synced_at?: string | null } | null;
  const syncedAt = meta?.synced_at ? String(meta.synced_at) : null;

  return NextResponse.json({ syncedAt, crew, sched, canSet, canCheck: who.owner }, { headers: noStore });
}
