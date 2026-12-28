import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import { checkPhoto, fail, fetchAll, isResponse, readInput, removePhotos, uploadPhoto } from "@/lib/graffitiServer";
import { isDate, photoTime } from "@/lib/graffiti";
import { computeSidewalkCreate } from "@/lib/sidewalks";
import { startProblem } from "@/lib/sidewalkTodos";
import { linkTodo, loadTodo, todoError } from "@/lib/sidewalkTodosServer";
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
/**
 * Log a property (multipart form). mode=arrive: just got there; `photo` is the BEFORE photo (required) and the
 * arrival time is when it was taken. mode=done: typed in after the fact; `photo` (before) and `after` are both required.
 * `todo_id`: the to-do it was started from, which must have been reported not clear first.
 */
export async function POST(request: Request) {
  const who = await requireSidewalks();
  if (isResponse(who)) return who;
  const input = await readInput(request);
  if (isResponse(input)) return input;
  const { fields, photo, after } = input;

  const done = fields.mode === "done";
  if (!photo) return fail("Take the before photo first.", 400);
  if (done && !after) return fail("Add the after photo too.", 400);

  const db = getSupabaseAdmin();
  const tz = await loadTz(db);
  const now = Date.now();
  // arriving: the clock starts when the before photo was taken (the phone sends that moment as photo_at)
  const made = computeSidewalkCreate(fields, done ? now : photoTime(fields.photo_at, now), tz);
  if (!made.ok) return fail(made.error, 400);

  const todoId = !done && /^\d{1,15}$/.test(fields.todo_id ?? "") ? Number(fields.todo_id) : null;
  if (todoId !== null) {
    const { todo, error: todoErr } = await loadTodo(db, todoId);
    if (todoErr) return todoError(todoErr);
    const problem = startProblem(todo);
    if (problem) return fail(problem, 409);
  }

  const names: string[] = [];
  for (const f of done ? [photo, after as File] : [photo]) {
    const checked = await checkPhoto(f);
    if (!checked.ok) {
      await removePhotos(db, names);
      return fail(checked.error, 400);
    }
    const up = await uploadPhoto(db, checked.bytes);
    if (!up.ok) {
      await removePhotos(db, names);
      return fail(up.error, 500);
    }
    names.push(up.name);
  }

  const { data, error } = await db
    .from("sidewalk_jobs")
    .insert({
      ...made.row,
      before_photo: names[0],
      after_photo: names[1] ?? null,
      created_by: who.userId,
      created_by_name: who.name,
      ...(made.row.status === "done" ? { done_by_name: who.name } : {}),
    })
    .select(SIDEWALK_COLS)
    .single();
  if (error || !data) {
    await removePhotos(db, names);
    return dbError(error?.message ?? "Could not save the property.");
  }
  const row = toSidewalk(data as unknown as Record<string, unknown>, who.userId);
  await linkTodo(db, row, todoId, tz);
  return NextResponse.json({ row }, { status: 201 });
}
