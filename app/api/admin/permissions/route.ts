import { NextResponse } from "next/server";
import { auth, clerkClient } from "@clerk/nextjs/server";
import { isValidPermission, PublicMetadata } from "@/lib/supabaseAdmin";
import { setTabAdminForGroup } from "@/lib/accountLinks";

// Grants or revokes one user's edit rights for one tab. Owner-only.
// If the user is part of a combined account, every account in the group gets the same change.
export async function PUT(request: Request) {
  const { userId } = auth();
  if (!userId) {
    return NextResponse.json({ error: "Not signed in." }, { status: 401 });
  }

  const client = await clerkClient();
  const me = await client.users.getUser(userId);
  const myMetadata = me.publicMetadata as PublicMetadata;

  if (myMetadata.owner !== true) {
    return NextResponse.json({ error: "Owner only." }, { status: 403 });
  }

  let body: { targetUserId?: string; tab?: string; allowed?: boolean };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  const { targetUserId, tab, allowed } = body;
  if (!targetUserId || !tab || !isValidPermission(tab) || typeof allowed !== "boolean") {
    return NextResponse.json({ error: "Bad request." }, { status: 400 });
  }

  let target;
  try {
    target = await client.users.getUser(targetUserId);
  } catch {
    return NextResponse.json({ error: "That user no longer exists." }, { status: 404 });
  }

  const currentMetadata = target.publicMetadata as PublicMetadata;
  const nextTabAdmin = { ...(currentMetadata.tabAdmin ?? {}), [tab]: allowed };

  try {
    await setTabAdminForGroup(client, targetUserId, nextTabAdmin);
  } catch {
    return NextResponse.json({ error: "Failed to update permissions." }, { status: 500 });
  }

  return NextResponse.json({ ok: true });
}
