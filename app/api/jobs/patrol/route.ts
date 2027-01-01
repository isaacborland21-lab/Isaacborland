import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import { fail, fetchAll, isResponse } from "@/lib/graffitiServer";
import { requireJobs } from "@/lib/jobsServer";
import { KEEP_DAYS, PatrolPoint, WO_PATROL_PREFIX, cleanPoint, toLines } from "@/lib/patrol";

export const dynamic = "force-dynamic";
export const revalidate = 0;
export const fetchCache = "force-no-store";

// Work order patrol TEST. Owner only, and only ever the owner's own points.
// Same table as graffiti patrol (patrol_points), but every session starts with "wo-", which the graffiti map skips,
// and it never touches the coverage grid.
// POST { session, points }  -> save a batch from the phone
// GET                       -> my route in the last 24 hours
// DELETE                    -> erase all my work order test routes
const MAX_POINTS = 600;
const LIKE = `${WO_PATROL_PREFIX}%`;

async function requireOwner() {
  const who = await requireJobs("workorders");
  if (isResponse(who)) return who;
  return who.owner ? who : fail("Owner only.", 403);
}

export async function POST(request: Request) {
  const who = await requireOwner();
  if (isResponse(who)) return who;
  const body = (await request.json().catch(() => null)) as { session?: unknown; points?: unknown } | null;
  const session = typeof body?.session === "string" ? body.session : "";
  if (!session.startsWith(WO_PATROL_PREFIX) || !/^[A-Za-z0-9-]{8,64}$/.test(session)) return fail("Bad session.", 400);
  if (!Array.isArray(body?.points)) return fail("No points.", 400);
  if (body.points.length > MAX_POINTS) return fail(`Send at most ${MAX_POINTS} points at a time.`, 400);
  const now = Date.now();
  const points = body.points.map((p) => cleanPoint(p, now)).filter((p): p is PatrolPoint => p !== null);
  if (points.length === 0) return NextResponse.json({ saved: 0 });
  const { error } = await getSupabaseAdmin()
    .from("patrol_points")
    .insert(points.map((p) => ({ user_id: who.userId, user_name: who.name, session, lat: p.lat, lng: p.lng, acc: p.acc ?? null, at: p.at })));
  if (error) return fail(error.message, 500);
  return NextResponse.json({ saved: points.length });
}

type Row = { session: string; lat: number; lng: number; at: string };

export async function GET() {
  const who = await requireOwner();
  if (isResponse(who)) return who;
  const db = getSupabaseAdmin();
  try {
    await db
      .from("patrol_points")
      .delete()
      .eq("user_id", who.userId)
      .like("session", LIKE)
      .lt("at", new Date(Date.now() - KEEP_DAYS * 86_400_000).toISOString());
    const since = new Date(Date.now() - 24 * 3_600_000).toISOString();
    const rows = await fetchAll<Row>((a, b) =>
      db
        .from("patrol_points")
        .select("session, lat, lng, at")
        .eq("user_id", who.userId)
        .like("session", LIKE)
        .gte("at", since)
        .order("at", { ascending: true })
        .order("id", { ascending: true })
        .range(a, b) as unknown as PromiseLike<{ data: Row[] | null; error: { message: string } | null }>,
    );
    const sessions = new Map<string, PatrolPoint[]>();
    const points = rows.map((r) => ({ lat: Number(r.lat), lng: Number(r.lng), at: new Date(r.at).toISOString() }));
    rows.forEach((r, i) => sessions.set(r.session, [...(sessions.get(r.session) ?? []), points[i]]));
    return NextResponse.json({ points, lines: [...sessions.values()].flatMap((p) => toLines(p)) }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    return fail(e instanceof Error ? e.message : "Could not load the route.", 500);
  }
}

export async function DELETE() {
  const who = await requireOwner();
  if (isResponse(who)) return who;
  const { error } = await getSupabaseAdmin().from("patrol_points").delete().eq("user_id", who.userId).like("session", LIKE);
  if (error) return fail(error.message, 500);
  return NextResponse.json({ ok: true });
}
