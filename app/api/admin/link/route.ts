import { NextResponse } from "next/server";
import { auth, clerkClient } from "@clerk/nextjs/server";
import { LinkedMetadata, linkInClerk, linkProblem, unlinkInClerk } from "@/lib/accountLinks";

// Combines two accounts into one (or splits them again) in Clerk only. Owner-only.
//   { action: "link", primaryId, secondaryId }  fold the secondary sign-in into the main account
//   { action: "unlink", accountId }             take a folded-in account back out
// See lib/accountLinks.ts for what "combined" means. The Admin tab now uses /api/admin/merge, which also moves
// the folded-in account's records (tags, snow work, ...) and can be undone; this route is kept for older pages.

export const dynamic = "force-dynamic";

export async function PUT(request: Request) {
  const { userId } = auth();
  if (!userId) {
    return NextResponse.json({ error: "Not signed in." }, { status: 401 });
  }

  const client = await clerkClient();
  const me = await client.users.getUser(userId);
  if ((me.publicMetadata as LinkedMetadata).owner !== true) {
    return NextResponse.json({ error: "Owner only." }, { status: 403 });
  }

  let body: { action?: string; primaryId?: string; secondaryId?: string; accountId?: string };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  if (body.action === "unlink") {
    const { accountId } = body;
    if (!accountId || typeof accountId !== "string") {
      return NextResponse.json({ error: "Bad request." }, { status: 400 });
    }
    let secondary;
    try {
      secondary = await client.users.getUser(accountId);
    } catch {
      return NextResponse.json({ error: "That user no longer exists." }, { status: 404 });
    }
    if (!(secondary.publicMetadata as LinkedMetadata).linkedTo) {
      return NextResponse.json({ error: "That account isn't combined with another one." }, { status: 400 });
    }
    try {
      await unlinkInClerk(client, accountId, null);
    } catch {
      return NextResponse.json({ error: "Failed to unlink the account." }, { status: 500 });
    }
    return NextResponse.json({ ok: true });
  }

  if (body.action !== "link") {
    return NextResponse.json({ error: "Bad request." }, { status: 400 });
  }

  const { primaryId, secondaryId } = body;
  if (!primaryId || !secondaryId || typeof primaryId !== "string" || typeof secondaryId !== "string" || primaryId === secondaryId) {
    return NextResponse.json({ error: "Pick two different accounts." }, { status: 400 });
  }

  let primary;
  let secondary;
  try {
    [primary, secondary] = await Promise.all([client.users.getUser(primaryId), client.users.getUser(secondaryId)]);
  } catch {
    return NextResponse.json({ error: "One of those users no longer exists." }, { status: 404 });
  }
  const problem = linkProblem(primary, secondary);
  if (problem) return NextResponse.json({ error: problem }, { status: 400 });

  try {
    const { carried } = await linkInClerk(client, primary, secondary);
    return NextResponse.json({ ok: true, carried });
  } catch {
    return NextResponse.json({ error: "Failed to combine the accounts." }, { status: 500 });
  }
}
