import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import { fail, fetchAll, isResponse } from "@/lib/graffitiServer";
import { isDate } from "@/lib/graffiti";
import { buildSidewalkKml } from "@/lib/sidewalks";
import { SIDEWALK_COLS, dbError, loadTz, publicPhotoUrl, requireSidewalks, toSidewalk } from "@/lib/sidewalksServer";

export const dynamic = "force-dynamic";

const MAX_DAYS = 400;
const MYMAPS_MAX = 2000; // My Maps: 2,000 places per layer

/**
 * GET ?from=YYYY-MM-DD&to=YYYY-MM-DD&title=... -> a .kml file of the finished properties in that range, for
 * Google My Maps (Add layer -> Import, or the layer's Reimport and merge -> Replace all items).
 * Headers X-Placed / X-No-Pin tell the tab how many went on the map and how many had no GPS pin.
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
  const withPin = list.filter((r) => r.lat !== null && r.lng !== null).length;
  if (withPin > MYMAPS_MAX) return fail(`That's ${withPin} properties; a My Maps layer holds 2,000. Pick a shorter range.`, 400);

  const origin = url.origin;
  const { kml, placed, noPin } = buildSidewalkKml(list, { tz, title, photoUrl: (name) => publicPhotoUrl(origin, name) });
  return new Response(kml, {
    headers: {
      "Content-Type": "application/vnd.google-earth.kml+xml; charset=utf-8",
      "Content-Disposition": `attachment; filename="delinquent-sidewalks_${from}_to_${to}.kml"`,
      "Cache-Control": "no-store",
      "X-Placed": String(placed),
      "X-No-Pin": String(noPin.length),
      "X-No-Pin-Addresses": encodeURIComponent(noPin.slice(0, 10).map((r) => r.address).join(" | ")),
    },
  });
}
