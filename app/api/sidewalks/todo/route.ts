import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import { fail, isResponse, readInput } from "@/lib/graffitiServer";
import { noStore, requireSidewalks } from "@/lib/sidewalksServer";
import { pasteProblem, planPaste } from "@/lib/sidewalkTodos";
import { TODO_COLS, loadOpenTodos, toTodo, todoError } from "@/lib/sidewalkTodosServer";

export const dynamic = "force-dynamic";
export const revalidate = 0;
export const fetchCache = "force-no-store";

const CLEAR_SHOWN = 200;

/** The to-do list: every address still waiting, plus the newest ones reported clear. */
export async function GET() {
  const who = await requireSidewalks();
  if (isResponse(who)) return who;
  const db = getSupabaseAdmin();
  const [open, clear] = await Promise.all([
    loadOpenTodos(db),
    db.from("sidewalk_todos").select(TODO_COLS).eq("status", "clear").order("checked_at", { ascending: false }).limit(CLEAR_SHOWN),
  ]);
  const error = open.error ?? clear.error?.message;
  if (error) return todoError(error);
  const done = ((clear.data ?? []) as unknown as Record<string, unknown>[]).map(toTodo);
  return NextResponse.json({ todos: [...open.todos, ...done], canEdit: who.owner }, { headers: noStore });
}

/** Paste a list (`text`, one address per line). Owner only. Addresses already waiting are left out. */
export async function POST(request: Request) {
  const who = await requireSidewalks();
  if (isResponse(who)) return who;
  if (!who.owner) return fail("Only Isaac can add to the to-do list.", 403);
  const input = await readInput(request);
  if (isResponse(input)) return input;

  const db = getSupabaseAdmin();
  const open = await loadOpenTodos(db);
  if (open.error) return todoError(open.error);
  const plan = planPaste(input.fields.text ?? "", open.todos.map((t) => t.address));
  const problem = pasteProblem(plan, open.todos.length);
  if (problem) return fail(problem, 400);

  const { error } = await db.from("sidewalk_todos").insert(plan.add.map((address) => ({ address, added_by_name: who.name })));
  if (error) return todoError(error.message);
  return NextResponse.json({ added: plan.add.length, repeats: plan.repeats.length }, { status: 201 });
}
