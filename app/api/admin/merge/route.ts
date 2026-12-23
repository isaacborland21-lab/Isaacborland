import { NextResponse } from "next/server";
import { auth, clerkClient } from "@clerk/nextjs/server";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import { Flags, LinkedMetadata, linkInClerk, linkProblem, unlinkInClerk } from "@/lib/accountLinks";
import type { MergeCounts, MergeRecord } from "@/lib/accountMerge";

// Admin -> Merge accounts. Owner-only.
//
// One person who signed in with several emails ends up as several accounts. Merging folds the extra accounts
// into a main account:
//   - Clerk: every sign-in gets the combined (strongest) switches and the extra ones point at the main account
//     (lib/accountLinks.ts). Each sign-in keeps working, and the app treats it as the main account
//     (lib/currentUser.ts), so anything new is saved under the main account.
//   - Database: every record that points at an extra account (tags, photos, snow spots and routes, plow log,
//     sidewalk jobs, ...) is moved to the main account, and each moved row is written down
//     (supabase/account_merge.sql) so Undo can put exactly those rows back.
// No Clerk user and no record is deleted.
//
//   GET                                   past merges (newest first)
//   GET ?ids=a,b                          what would move for each account
//   POST { action: "merge", primaryId, secondaryIds: [] }
//   POST { action: "undo", mergeId }

export const dynamic = "force-dynamic";

const fail = (error: string, status: number) => NextResponse.json({ error }, { status });

async function requireOwner() {
  const { userId } = auth();
  if (!userId) return { error: fail("Not signed in.", 401) };
  const client = await clerkClient();
  const me = await client.users.getUser(userId);
  if ((me.publicMetadata as LinkedMetadata).owner !== true) return { error: fail("Owner only.", 403) };
  return { client, userId };
}

function toRecord(r: Record<string, unknown>): MergeRecord {
  return {
    id: Number(r.id),
    primaryId: String(r.primary_id),
    secondaryId: String(r.secondary_id),
    mergedAt: String(r.merged_at),
    counts: (r.counts ?? {}) as MergeCounts,
    undoneAt: (r.undone_at as string | null) ?? null,
  };
}

export async function GET(request: Request) {
  const who = await requireOwner();
  if ("error" in who) return who.error;
  const db = getSupabaseAdmin();
  const ids = (new URL(request.url).searchParams.get("ids") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => /^user_[A-Za-z0-9]+$/.test(s))
    .slice(0, 20);

  if (ids.length > 0) {
    const counts: Record<string, MergeCounts> = {};
    for (const id of ids) {
      const { data, error } = await db.rpc("account_merge_preview", { p_user: id });
      if (error) return fail("Couldn't read what would move. Is supabase/account_merge.sql applied?", 500);
      counts[id] = (data ?? {}) as MergeCounts;
    }
    return NextResponse.json({ counts });
  }

  const { data, error } = await db
    .from("account_merges")
    .select("id, primary_id, secondary_id, merged_at, counts, undone_at")
    .order("merged_at", { ascending: false })
    .limit(50);
  if (error) return fail("Couldn't load past merges. Is supabase/account_merge.sql applied?", 500);
  return NextResponse.json({ merges: (data ?? []).map((r) => toRecord(r as Record<string, unknown>)) });
}

export async function POST(request: Request) {
  const who = await requireOwner();
  if ("error" in who) return who.error;
  const { client, userId } = who;
  const db = getSupabaseAdmin();

  let body: { action?: string; primaryId?: unknown; secondaryIds?: unknown; mergeId?: unknown };
  try {
    body = await request.json();
  } catch {
    return fail("Invalid JSON body.", 400);
  }

  if (body.action === "undo") {
    const mergeId = Number(body.mergeId);
    if (!Number.isInteger(mergeId) || mergeId <= 0) return fail("Bad request.", 400);
    const { data: row, error } = await db.from("account_merges").select("*").eq("id", mergeId).maybeSingle();
    if (error || !row) return fail("That merge wasn't found.", 404);
    if (row.undone_at) return fail("That merge was already undone.", 400);
    const { data: back, error: undoErr } = await db.rpc("account_merge_undo", { p_merge_id: mergeId, p_by: userId });
    if (undoErr) return fail("Couldn't put the records back. Nothing was changed.", 500);
    try {
      const before = (row.secondary_before ?? null) as { tabAdmin?: Flags } | null;
      await unlinkInClerk(client, String(row.secondary_id), before?.tabAdmin ? { tabAdmin: before.tabAdmin } : null);
    } catch {
      return fail("The records went back, but the account couldn't be unlinked in Clerk. Try Unlink again.", 500);
    }
    return NextResponse.json({ ok: true, counts: back ?? {} });
  }

  if (body.action !== "merge") return fail("Bad request.", 400);
  const primaryId = typeof body.primaryId === "string" ? body.primaryId : "";
  const secondaryIds = Array.isArray(body.secondaryIds)
    ? Array.from(new Set(body.secondaryIds.filter((s): s is string => typeof s === "string" && s !== primaryId)))
    : [];
  if (!primaryId || secondaryIds.length === 0 || secondaryIds.length > 10) return fail("Pick a main account and at least one other account.", 400);

  let primary;
  let secondaries;
  try {
    primary = await client.users.getUser(primaryId);
    secondaries = await Promise.all(secondaryIds.map((id) => client.users.getUser(id)));
  } catch {
    return fail("One of those users no longer exists.", 404);
  }
  for (const s of secondaries) {
    const problem = linkProblem(primary, s);
    if (problem) return fail(problem, 400);
  }

  const results: { secondaryId: string; mergeId?: number; counts?: MergeCounts; carried?: string[]; error?: string }[] = [];
  for (const s of secondaries) {
    // Fresh copy each time: the previous merge in this loop changed the main account's switches and list.
    primary = await client.users.getUser(primaryId);
    const sm = (s.publicMetadata ?? {}) as LinkedMetadata;
    const { data: created, error: insErr } = await db
      .from("account_merges")
      .insert({
        primary_id: primaryId,
        secondary_id: s.id,
        merged_by: userId,
        secondary_before: { owner: sm.owner === true, tabAdmin: sm.tabAdmin ?? {} },
      })
      .select("id")
      .single();
    if (insErr || !created) {
      results.push({ secondaryId: s.id, error: "Couldn't start the merge. Is supabase/account_merge.sql applied?" });
      break;
    }
    const mergeId = Number(created.id);

    let carried: string[] = [];
    try {
      carried = (await linkInClerk(client, primary, s)).carried;
    } catch {
      await db.from("account_merges").update({ undone_at: new Date().toISOString(), undone_by: userId }).eq("id", mergeId);
      results.push({ secondaryId: s.id, error: "Clerk wouldn't combine the accounts. Nothing was moved." });
      break;
    }

    const { data: moved, error: moveErr } = await db.rpc("account_merge_move", { p_merge_id: mergeId });
    if (moveErr) {
      // The move runs in one transaction, so nothing moved. Take the Clerk link back out too.
      try {
        await unlinkInClerk(client, s.id, { tabAdmin: (sm.tabAdmin ?? {}) as Flags });
      } catch {
        /* reported below */
      }
      await db.from("account_merges").update({ undone_at: new Date().toISOString(), undone_by: userId }).eq("id", mergeId);
      results.push({ secondaryId: s.id, error: "The records couldn't be moved, so the merge was taken back." });
      break;
    }
    results.push({ secondaryId: s.id, mergeId, counts: (moved ?? {}) as MergeCounts, carried });
  }

  const failed = results.find((r) => r.error);
  return NextResponse.json({ ok: !failed, results, ...(failed ? { error: failed.error } : {}) }, { status: failed ? 500 : 200 });
}
