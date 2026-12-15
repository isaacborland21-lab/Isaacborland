import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import { isResponse } from "@/lib/graffitiServer";
import { dbError, noStore, requireDispatch } from "@/lib/snowDispatchServer";
import type { BoardEvent, BoardKind } from "@/lib/snowBoard";

export const dynamic = "force-dynamic";
export const revalidate = 0;
export const fetchCache = "force-no-store";

/**
 * The Snow Day Board: each crew member's schedule for the rolling 7-day window, pulled from their
 * Google Calendar by the "UB Snow Day Board — morning refresh" scheduled task (which writes straight
 * into snowday_crew / snowday_sched / snowday_meta via the service role). This route only reads.
 * Any signed-in snow user can see it.
 */
export async function GET() {
  const who = await requireDispatch();
  if (isResponse(who)) return who;
  const db = getSupabaseAdmin();

  const [crewRes, schedRes, metaRes] = await Promise.all([
    db.from("snowday_crew").select("id, name, sort").order("sort", { ascending: true }).order("id", { ascending: true }),
    db.from("snowday_sched").select("id, crew_id, date, kind, label, all_day, events"),
    db.from("snowday_meta").select("synced_at, first_day, days, tz").eq("id", "sync").maybeSingle(),
  ]);
  if (crewRes.error) return dbError(crewRes.error.message);
  if (schedRes.error) return dbError(schedRes.error.message);

  const crew = (crewRes.data ?? []).map((r) => ({ id: String(r.id), name: String(r.name) }));

  const sched: Record<string, { kind: BoardKind; label: string; allDay: string; events: BoardEvent[] }> = {};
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

  const meta = metaRes.data as { synced_at?: string | null } | null;
  const syncedAt = meta?.synced_at ? String(meta.synced_at) : null;

  return NextResponse.json({ syncedAt, crew, sched }, { headers: noStore });
}
