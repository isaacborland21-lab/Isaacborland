import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import { fail, isResponse } from "@/lib/graffitiServer";
import { dbError, noStore, requireDispatch } from "@/lib/snowDispatchServer";

export const dynamic = "force-dynamic";

/**
 * POST — reset every spot on the board back to "to do", clearing who started/finished it.
 * Owner only. Use this to clear the board between storms in one tap.
 */
export async function POST() {
  const who = await requireDispatch();
  if (isResponse(who)) return who;
  if (!who.owner) return fail("Only Isaac can reset the board.", 403);

  const db = getSupabaseAdmin();
  const up = await db
    .from("snow_dispatch_locations")
    .update({ status: "todo", started_at: null, started_by_name: null, done_at: null, done_by_name: null, updated_at: new Date().toISOString() })
    .neq("status", "todo")
    .select("id");
  if (up.error) return dbError(up.error.message);

  return NextResponse.json({ reset: up.data?.length ?? 0 }, { headers: noStore });
}
