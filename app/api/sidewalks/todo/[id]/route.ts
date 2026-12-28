import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import { fail, isResponse, readInput } from "@/lib/graffitiServer";
import { requireSidewalks } from "@/lib/sidewalksServer";
import { computeTodoCheck } from "@/lib/sidewalkTodos";
import { TODO_COLS, loadTodo, toTodo, todoError } from "@/lib/sidewalkTodosServer";

export const dynamic = "force-dynamic";

type Ctx = { params: { id: string } };
const parseId = (s: string) => (/^\d{1,15}$/.test(s) && Number(s) > 0 ? Number(s) : null);
const GONE = "That address isn't on the to-do list any more.";

/** Report a property: act=clear, act=not_clear, or act=reset to undo a mis-tap. Anyone on the tab can. */
export async function PATCH(request: Request, { params }: Ctx) {
  const who = await requireSidewalks();
  if (isResponse(who)) return who;
  const id = parseId(params.id);
  if (id === null) return fail("Bad id.", 400);
  const input = await readInput(request);
  if (isResponse(input)) return input;

  const db = getSupabaseAdmin();
  const { todo, error: readErr } = await loadTodo(db, id);
  if (readErr) return todoError(readErr);
  if (!todo) return fail(GONE, 404);
  const result = computeTodoCheck(todo, input.fields.act, who.name, Date.now());
  if (!result.ok) return fail(result.error, 400);

  // the filter keeps a report from undoing a before photo someone took a moment ago
  const { data, error } = await db.from("sidewalk_todos").update(result.patch).eq("id", id).is("job_id", null).select(TODO_COLS).maybeSingle();
  if (error) return todoError(error.message);
  if (!data) return fail("Someone already started clearing this one.", 409);
  return NextResponse.json({ todo: toTodo(data as unknown as Record<string, unknown>) });
}

/** Take an address off the list. Owner only. A job started from it is not touched. */
export async function DELETE(_request: Request, { params }: Ctx) {
  const who = await requireSidewalks();
  if (isResponse(who)) return who;
  if (!who.owner) return fail("Only Isaac can remove addresses from the to-do list.", 403);
  const id = parseId(params.id);
  if (id === null) return fail("Bad id.", 400);
  const { error } = await getSupabaseAdmin().from("sidewalk_todos").delete().eq("id", id);
  if (error) return todoError(error.message);
  return NextResponse.json({ ok: true });
}
