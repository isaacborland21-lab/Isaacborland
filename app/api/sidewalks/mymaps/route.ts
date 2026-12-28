import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import { fail, fetchAll, isResponse } from "@/lib/graffitiServer";
import { isDate } from "@/lib/graffiti";
import { findAddresses, propertyKey } from "@/lib/addressPins";
import { buildSidewalkKml } from "@/lib/sidewalks";
import { SIDEWALK_COLS, dbError, loadTz, publicPhotoUrl, requireSidewalks, toSidewalk } from "@/lib/sidewalksServer";

export const dynamic = "force-dynamic";
export const maxDuration = 60; // looking up a season of addresses can take a while

const MAX_DAYS = 400;
const MYMAPS_MAX = 2000; // My Maps: 2,000 places per layer

/**
 * GET ?from=YYYY-MM-DD&to=YYYY-MM-DD&title=... -> a .kml file of the finished properties in that range, for
 * Google My Maps (Add layer -> Import, every time: Reimport and merge into an old layer drops the photos).
 * Headers X-Placed / X-No-Pin tell the tab how many went on the map and how many addresses could not be found.
 */
export async function GET(request: Request) {
  const who = await requireSidewalks();
  if (isResponse(who)) return who;
  if (!who.canReport) return fail("Not permitted to export sidewalks.", 403);
  const url = new URL(request.url);
  const from = url.searchParams.get("from");
  const to = url.searchParams.get("to");
  if (!isDate(from) || !isDate(to) || from > to) return fail("Pick a valid start and end date.", 400);
  if ((Date.parse(to) - Date.parse(from)) / 86_400_000 > MAX_DAYS) return fail("Pick at most about a year.", 400);
  const title = (url.searchParams.get("title") || `Delinquent sidewalks ${from} to ${to}`).slice(0, 120);

  const db = getSupabaseAdmin();
  const tz = await loadTz(db);
  let rows;
  try {
    rows = await fetchAll<Record<string, unknown>>((a, b) =>
      db
        .from("sidewalk_jobs")
        .select(SIDEWALK_COLS)
        .eq("status", "done")
        .gte("work_date", from)
        .lte("work_date", to)
        .order("work_date", { ascending: true })
        .order("id", { ascending: true })
        .range(a, b) as unknown as PromiseLike<{ data: Record<string, unknown>[] | null; error: { message: string } | null }>,
    );
  } catch (e) {
    return dbError((e as Error).message);
  }
  const list = rows.map((r) => toSidewalk(r, who.userId));
  const properties = new Set(list.map((r) => propertyKey(r.address))).size;
  if (properties > MYMAPS_MAX) return fail(`That's ${properties} properties; a My Maps layer holds 2,000. Pick a shorter range.`, 400);

  // pins go by the typed address, never by the phone's GPS
  let spots;
  try {
    spots = await findAddresses(list.map((r) => r.address));
  } catch {
    return fail("Couldn't look up the addresses just now. Try again in a minute.", 502);
  }
  const origin = url.origin;
  const { kml, placed, noPin } = buildSidewalkKml(list, {
    tz,
    title,
    photoUrl: (name) => publicPhotoUrl(origin, name),
    keyOf: propertyKey,
    pinFor: (address) => spots.get(propertyKey(address)) ?? null,
  });
  return new Response(kml, {
    headers: {
      "Content-Type": "application/vnd.google-earth.kml+xml; charset=utf-8",
      "Content-Disposition": `attachment; filename="delinquent-sidewalks_${from}_to_${to}.kml"`,
      "Cache-Control": "no-store",
      "X-Placed": String(placed),
      "X-No-Pin": String(noPin.length),
      "X-No-Pin-Addresses": encodeURIComponent(noPin.slice(0, 10).join(" | ")),
    },
  });
}
