import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import { fail, isResponse } from "@/lib/graffitiServer";
import { dbError, noStore, requireDispatch } from "@/lib/snowDispatchServer";
import { BOARD_TZ, boardDays, fetchFeed, rowsFor, type SchedRow } from "@/lib/snowCalendar";
import { readLinks, type CalendarLinks } from "@/lib/snowCalendarLinks";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

/**
 * Owner only: read the crew's Google Calendars now, instead of waiting for the morning run. Only the people
 * whose calendar was read are replaced; anyone not connected, or whose calendar didn't answer, keeps what the
 * board already shows. Hand-set statuses live in their own table and aren't touched.
 */
export async function POST() {
  const who = await requireDispatch();
  if (isResponse(who)) return who;
  if (!who.owner) return fail("Only Isaac can check the calendars.", 403);

  let links: CalendarLinks;
  try {
    links = await readLinks(who.userId);
  } catch {
    return fail("Couldn't load the calendar links. Try again.", 500);
  }
  const db = getSupabaseAdmin();
  const crewRes = await db.from("snowday_crew").select("id, name").order("sort", { ascending: true });
  if (crewRes.error) return dbError(crewRes.error.message);
  const crew = (crewRes.data ?? []).map((r) => ({ id: String(r.id), name: String(r.name) }));
  const linked = crew.filter((c) => links[c.id]);
  if (!linked.length) return fail("No calendars are connected yet.", 409);

  const days = boardDays();
  const results = await Promise.all(
    linked.map(async (c): Promise<{ id: string; name: string; rows: SchedRow[] | null }> => {
      const feed = await fetchFeed(links[c.id]);
      try {
        return { ...c, rows: feed ? rowsFor(c.id, feed, days) : null };
      } catch {
        return { ...c, rows: null };
      }
    })
  );
  const read = results.filter((r) => r.rows);
  const failed = results.filter((r) => !r.rows).map((r) => r.name);
  if (!read.length) return fail("Google Calendar didn't answer. The board still shows the last update.", 502);

  const res = await db.rpc("snowday_replace", {
    p_first: days[0],
    p_days: days.length,
    p_tz: BOARD_TZ,
    p_rows: read.flatMap((r) => r.rows ?? []),
    p_crew_ids: read.map((r) => r.id),
  });
  if (res.error) return dbError(res.error.message);
  return NextResponse.json({ updated: read.length, total: crew.length, failed }, { headers: noStore });
}
