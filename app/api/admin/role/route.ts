import { NextResponse } from "next/server";
import { auth, clerkClient } from "@clerk/nextjs/server";
import { PublicMetadata } from "@/lib/supabaseAdmin";
import { applyRole, isRole, Role } from "@/lib/roles";
import { setTabAdminForGroup } from "@/lib/accountLinks";

// Gives one user a role preset (graffiti crew / snow crew / jobs crew / manager / none) in one step. Owner-only.
// It only touches the job switches a role controls; the owner's own account can't be changed here.
// With { clearAll: true } instead of a role, it turns off every tab and switch for that user
// ("Remove all access"), for someone who has left or an account the owner doesn't recognize.
// If the user is part of a combined account, every account in the group gets the same change.
export async function PUT(request: Request) {
  const { userId } = auth();
  if (!userId) {
    return NextResponse.json({ error: "Not signed in." }, { status: 401 });
  }

  const client = await clerkClient();
  const me = await client.users.getUser(userId);
  if ((me.publicMetadata as PublicMetadata).owner !== true) {
    return NextResponse.json({ error: "Owner only." }, { status: 403 });
  }

  let body: { targetUserId?: string; role?: string; clearAll?: boolean };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  const { targetUserId, role, clearAll } = body;
  if (!targetUserId || typeof targetUserId !== "string" || (clearAll !== true && !isRole(role))) {
    return NextResponse.json({ error: "Bad request." }, { status: 400 });
  }

  let target;
  try {
    target = await client.users.getUser(targetUserId);
  } catch {
    return NextResponse.json({ error: "That user no longer exists." }, { status: 404 });
  }

  const currentMetadata = target.publicMetadata as PublicMetadata;
  if (currentMetadata.owner === true) {
    return NextResponse.json({ error: "The owner always has full access." }, { status: 400 });
  }

  // An empty object would change nothing (Clerk deep-merges), so "remove all" turns every known switch off explicitly.
  const tabAdmin =
    clearAll === true ? {} : applyRole(currentMetadata.tabAdmin ?? {}, role as Role);
  try {
    await setTabAdminForGroup(client, targetUserId, tabAdmin);
  } catch {
    return NextResponse.json({ error: "Failed to update the role." }, { status: 500 });
  }

  return NextResponse.json({ ok: true, tabAdmin });
}
