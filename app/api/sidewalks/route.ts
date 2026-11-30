import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import { fail, fetchAll, isResponse, readInput } from "@/lib/graffitiServer";
import { isDate } from "@/lib/graffiti";
import { computeSidewalkCreate } from "@/lib/sidewalks";
import { SIDEWALK_COLS, dbError, loadTz, noStore, requireSidewalks, toSidewalk } from "@/lib/sidewalksServer";

export const dynamic = "force-dynamic";
export const revalidate = 0;
export const fetchCache = "force-no-store";

// stays under Supabase's 1000-rows-per-request cap so "one extra row" can still signal truncation
const LIST_LIMIT = 900;
const MAX_REPORT_DAYS = 400;

/**
 * The crew list: newest first (by date of removal).
 * With ?from=YYYY-MM-DD&to=YYYY-MM-DD: every visit in that range, for the period report (owner, or the invoice switch).
 */
export async function GET(request: Request) {
  const who = await requireSidewalks();
  if (isResponse(who)) return who;
  const db = getSupabaseAdmin();
  const tz = await loadTz(db);
  const url = new URL(request.url);
  const from = url.searchParams.get("from");
  const to = url.searchParams.get("to");

  if (from !== null || to !== null) {
    if (!who.canReport) return fail("Not permitted to see the sidewalk report.", 403);
    if (!isDate(from) || !isDate(to) || from > to) return fail("Pick a valid start and end date.", 400);
    if ((Date.parse(to) - Date.parse(from)) / 86_400_000 > MAX_REPORT_DAYS) return fail("Pick at most about a year.", 400);
    try {
      const rows = await fetchAll<Record<string, unknown>>((a, b) =>
        db
          .from("sidewalk_jobs")
          .select(SIDEWALK_COLS)
          .gte("work_date", from)
          .lte("work_date", to)
          .order("work_date", { ascending: true })
          .order("id", { ascending: true })
          .range(a, b) as unknown as PromiseLike<{ data: Record<string, unknown>[] | null; error: { message: string } | null }>,
      );
      return NextResponse.json({ rows: rows.map((r) => toSidewalk(r, who.userId)), tz }, { headers: noStore });
    } catch (e) {
      return dbError((e as Error).message);
    }
  }

  const { data, error } = await db
    .from("sidewalk_jobs")
    .select(SIDEWALK_COLS)
    .order("work_date", { ascending: false })
    .order("id", { ascending: false })
    .limit(LIST_LIMIT + 1);
  if (error) return dbError(error.message);
  const rows = (data ?? []) as unknown as Record<string, unknown>[];
  return NextResponse.json(
    {
      rows: rows.slice(0, LIST_LIMIT).map((r) => toSidewalk(r, who.userId)),
      truncated: rows.length > LIST_LIMIT,
      canReport: who.canReport,
      tz,
    },
    { headers: noStore },
  );
}

/** Log a property: mode=arrive (just got there; times stamped by the server) or mode=done (everything typed in). */
export async function POST(request: Request) {
  const who = await requireSidewalks();
  if (isResponse(who)) return who;
  const input = await readInput(request);
  if (isResponse(input)) return input;

  const db = getSupabaseAdmin();
  const tz = await loadTz(db);
  const made = computeSidewalkCreate(input.fields, Date.now(), tz);
  if (!made.ok) return fail(made.error, 400);

  const { data, error } = await db
    .from("sidewalk_jobs")
    .insert({
      ...made.row,
      created_by: who.userId,
      created_by_name: who.name,
      ...(made.row.status === "done" ? { done_by_name: who.name } : {}),
    })
    .select(SIDEWALK_COLS)
    .single();
  if (error || !data) return dbError(error?.message ?? "Could not save the property.");
  return NextResponse.json({ row: toSidewalk(data as unknown as Record<string, unknown>, who.userId) }, { status: 201 });
}
