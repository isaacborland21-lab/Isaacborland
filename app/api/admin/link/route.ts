import { NextResponse } from "next/server";
import { auth, clerkClient } from "@clerk/nextjs/server";
import { Flags, LinkedMetadata } from "@/lib/accountLinks";

// Combines two accounts into one (or splits them again). Owner-only.
//   { action: "link", primaryId, secondaryId }  fold the secondary sign-in into the main account
//   { action: "unlink", accountId }             take a folded-in account back out
// See lib/accountLinks.ts for what "combined" means.

export const dynamic = "force-dynamic";

function union(a: Flags = {}, b: Flags = {}): Flags {
  const out: Flags = {};
  for (const k of Array.from(new Set([...Object.keys(a), ...Object.keys(b)]))) out[k] = a[k] === true || b[k] === true;
  return out;
}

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
    const primaryId = (secondary.publicMetadata as LinkedMetadata).linkedTo;
    if (!primaryId) {
      return NextResponse.json({ error: "That account isn't combined with another one." }, { status: 400 });
    }
    try {
      try {
        const primary = await client.users.getUser(primaryId);
        const pm = primary.publicMetadata as LinkedMetadata;
        await client.users.updateUserMetadata(primaryId, {
          publicMetadata: { linkedAccounts: (pm.linkedAccounts ?? []).filter((id) => id !== accountId) },
        });
      } catch {
        // The main account is already gone; just free this one.
      }
      await client.users.updateUserMetadata(accountId, { publicMetadata: { linkedTo: null, owner: false } });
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

  const pm = primary.publicMetadata as LinkedMetadata;
  const sm = secondary.publicMetadata as LinkedMetadata;
  if (pm.linkedTo) {
    return NextResponse.json({ error: "The main account is itself combined into another one. Pick that one instead." }, { status: 400 });
  }
  if (sm.linkedTo || (sm.linkedAccounts && sm.linkedAccounts.length > 0)) {
    return NextResponse.json({ error: "That account is already part of a combined account." }, { status: 400 });
  }
  if (sm.owner === true) {
    return NextResponse.json({ error: "The owner account has to be the main account, not the one folded in." }, { status: 400 });
  }

  // Private data the secondary has that the main account lacks moves over so nothing silently disappears.
  const pp = (primary.privateMetadata ?? {}) as Record<string, unknown>;
  const sp = (secondary.privateMetadata ?? {}) as Record<string, unknown>;
  const carry: Record<string, unknown> = {};
  const carried: string[] = [];
  if (!pp.calendarUrls && sp.calendarUrls) {
    carry.calendarUrls = sp.calendarUrls;
    carried.push("calendar");
  }
  if (!pp.remindersAppleId && !pp.remindersAppPassword && (sp.remindersAppleId || sp.remindersAppPassword)) {
    if (sp.remindersAppleId) carry.remindersAppleId = sp.remindersAppleId;
    if (sp.remindersAppPassword) carry.remindersAppPassword = sp.remindersAppPassword;
    carried.push("reminders");
  }

  const merged = union(pm.tabAdmin as Flags | undefined, sm.tabAdmin as Flags | undefined);
  const linkedAccounts = Array.from(new Set([...(pm.linkedAccounts ?? []), secondaryId]));

  try {
    await client.users.updateUserMetadata(primaryId, {
      publicMetadata: { tabAdmin: merged, linkedAccounts },
      ...(Object.keys(carry).length > 0 ? { privateMetadata: carry } : {}),
    });
    await client.users.updateUserMetadata(secondaryId, {
      publicMetadata: { owner: pm.owner === true, tabAdmin: merged, linkedTo: primaryId },
    });
  } catch {
    return NextResponse.json({ error: "Failed to combine the accounts." }, { status: 500 });
  }

  return NextResponse.json({ ok: true, carried });
}
