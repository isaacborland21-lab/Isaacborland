import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import { fail, isResponse } from "@/lib/graffitiServer";
import { dbError, noStore, requireDispatch } from "@/lib/snowDispatchServer";
import { parseCalendar } from "@/lib/ical";
import { BOARD_TZ, cleanFeedUrl, fetchFeed } from "@/lib/snowCalendar";
import { readLinks, saveLink } from "@/lib/snowCalendarLinks";

export const dynamic = "force-dynamic";

/** Owner only: which crew members have a Google Calendar link saved. The links themselves are never sent back. */
export async function GET() {
  const who = await requireDispatch();
  if (isResponse(who)) return who;
  if (!who.owner) return fail("Only Isaac can see the calendar links.", 403);
  try {
    return NextResponse.json({ connected: Object.keys(await readLinks(who.userId)) }, { headers: noStore });
  } catch {
    return fail("Couldn't load the calendar links.", 500);
  }
}

/** Owner only: save one person's private calendar link ({ crew_id, url }), or remove it with an empty url. */
export async function PUT(request: Request) {
  const who = await requireDispatch();
  if (isResponse(who)) return who;
  if (!who.owner) return fail("Only Isaac can change the calendar links.", 403);
  const body = (await request.json().catch(() => null)) as { crew_id?: unknown; url?: unknown } | null;
  const crewId = typeof body?.crew_id === "string" ? body.crew_id.trim() : "";
  const raw = typeof body?.url === "string" ? body.url.trim() : null;
  if (!crewId || raw === null || raw.length > 1000) return fail("Invalid request.", 400);

  const crew = await getSupabaseAdmin().from("snowday_crew").select("id").eq("id", crewId).maybeSingle();
  if (crew.error) return dbError(crew.error.message);
  if (!crew.data) return fail("That person isn't on the board.", 404);

  let name: string | null = null;
  let url: string | null = null;
  if (raw) {
    url = cleanFeedUrl(raw);
    if (!url) return fail("That isn't a Google Calendar link. Copy the “Secret address in iCal format”.", 400);
    const feed = await fetchFeed(url);
    if (!feed) return fail("Google didn't open that link. Copy it again and check nothing is missing.", 400);
    name = parseCalendar(feed, BOARD_TZ).name;
  }
  try {
    await saveLink(who.userId, crewId, url);
  } catch {
    return fail("Couldn't save the link. Try again.", 500);
  }
  return NextResponse.json({ ok: true, name }, { headers: noStore });
}
