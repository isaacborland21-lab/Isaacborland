import { NextResponse } from "next/server";
import { Db, fail } from "@/lib/graffitiServer";
import { propertyKey } from "@/lib/addressPins";
import { localDate } from "@/lib/graffiti";
import { SidewalkTodo, TodoStatus, liveStatus } from "@/lib/sidewalkTodos";

// Server-only helpers for the Sidewalks to-do list. Never import from a client component.

export const TODO_COLS = "id, address, status, created_at, added_by_name, checked_at, checked_by_name, job_id";
/** Waiting for someone, including a started one whose job was deleted. */
export const OPEN_FILTER = "status.in.(todo,not_clear),and(status.eq.started,job_id.is.null)";

export function toTodo(row: Record<string, unknown>): SidewalkTodo {
  const r = row as unknown as SidewalkTodo;
  const job_id = r.job_id === null || r.job_id === undefined ? null : Number(r.job_id);
  return { ...r, id: Number(r.id), job_id, status: liveStatus(r.status as TodoStatus, job_id) };
}

export function todoError(message: string): NextResponse {
  if (/sidewalk_todos/.test(message) && /(does not exist|schema cache|not find)/i.test(message)) {
    return fail("The to-do list isn't set up yet. Run supabase/sidewalks.sql in the Supabase SQL editor.", 500);
  }
  return fail(message, 500);
}

export async function loadOpenTodos(db: Db): Promise<{ todos: SidewalkTodo[]; error: string | null }> {
  const { data, error } = await db.from("sidewalk_todos").select(TODO_COLS).or(OPEN_FILTER).order("id", { ascending: true }).limit(1000);
  return { todos: ((data ?? []) as unknown as Record<string, unknown>[]).map(toTodo), error: error?.message ?? null };
}

export async function loadTodo(db: Db, id: number): Promise<{ todo: SidewalkTodo | null; error: string | null }> {
  const { data, error } = await db.from("sidewalk_todos").select(TODO_COLS).eq("id", id).maybeSingle();
  return { todo: data ? toTodo(data as unknown as Record<string, unknown>) : null, error: error?.message ?? null };
}

/**
 * Takes a property off the to-do list once its job is saved: the to-do it was started from, or one for the same
 * address when the crew logged it from the Log screen instead. The job is already saved, so a problem here is ignored.
 */
export async function linkTodo(db: Db, job: { id: number; address: string; work_date: string }, todoId: number | null, tz: string) {
  let id = todoId;
  if (id === null) {
    const key = propertyKey(job.address);
    const { todos } = await loadOpenTodos(db);
    // an old visit typed in later doesn't count for an address that was added after it
    id = todos.find((t) => propertyKey(t.address) === key && job.work_date >= localDate(t.created_at, tz))?.id ?? null;
  }
  if (id === null) return;
  await db.from("sidewalk_todos").update({ status: "started", job_id: job.id }).eq("id", id).or(OPEN_FILTER);
}
