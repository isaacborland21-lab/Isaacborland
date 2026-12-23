import type { clerkClient } from "@clerk/nextjs/server";
import type { PublicMetadata } from "@/lib/supabaseAdmin";

// Server-only helpers for "combined" accounts.
//
// The owner can fold one sign-in (the secondary) into another (the main account) from the Admin tab. Clerk can't
// truly merge two users, so the link is stored in public metadata:
//   secondary.linkedTo        = the main account's id
//   main.linkedAccounts       = the ids folded into it
// Linked accounts behave as one account:
//   - Permissions (owner + tabAdmin) are kept identical on every account in the group, so every permission check in
//     the app (which reads the signed-in account's own metadata) keeps working unchanged.
//   - Per-account private data (dashboard calendar link, Apple Reminders login) is read from and written to the
//     main account, whichever sign-in is used.

type Client = Awaited<ReturnType<typeof clerkClient>>;
type ClerkUser = Awaited<ReturnType<Client["users"]["getUser"]>>;

export type LinkedMetadata = PublicMetadata & { linkedTo?: string | null; linkedAccounts?: string[] };
export type Flags = Partial<Record<string, boolean>>;

/** The account whose private data (calendar, reminders login) this sign-in uses: its main account if linked, else itself. */
export async function dataOwner(client: Client, userId: string): Promise<ClerkUser> {
  const me = await client.users.getUser(userId);
  const linkedTo = (me.publicMetadata as LinkedMetadata | null)?.linkedTo;
  if (typeof linkedTo === "string" && linkedTo && linkedTo !== userId) {
    try {
      return await client.users.getUser(linkedTo);
    } catch {
      // The main account is gone: fall back to this account's own data.
    }
  }
  return me;
}

/** Every account id in this account's group (itself included). Just [userId] when it isn't linked to anything. */
export async function groupIds(client: Client, userId: string): Promise<string[]> {
  const me = await client.users.getUser(userId);
  const meta = (me.publicMetadata ?? {}) as LinkedMetadata;
  const primaryId = typeof meta.linkedTo === "string" && meta.linkedTo ? meta.linkedTo : userId;
  let primaryMeta = meta;
  if (primaryId !== userId) {
    try {
      primaryMeta = ((await client.users.getUser(primaryId)).publicMetadata ?? {}) as LinkedMetadata;
    } catch {
      return [userId];
    }
  }
  return Array.from(new Set([primaryId, userId, ...(primaryMeta.linkedAccounts ?? [])]));
}

/**
 * Sets the same tabAdmin switches on every account in the target's group. Every key either side knows about is
 * written out explicitly (true or false) because Clerk deep-merges metadata: leaving a key out would leave the
 * old value in place. Throws only if the target account itself couldn't be updated.
 */
export async function setTabAdminForGroup(client: Client, targetUserId: string, next: Flags): Promise<void> {
  const ids = await groupIds(client, targetUserId);
  const results = await Promise.allSettled(
    ids.map(async (id) => {
      const user = await client.users.getUser(id);
      const current = (((user.publicMetadata ?? {}) as LinkedMetadata).tabAdmin ?? {}) as Flags;
      const explicit: Flags = {};
      for (const k of Array.from(new Set([...Object.keys(current), ...Object.keys(next)]))) explicit[k] = next[k] === true;
      await client.users.updateUserMetadata(id, { publicMetadata: { tabAdmin: explicit } });
    })
  );
  const mine = results[ids.indexOf(targetUserId)];
  if (mine && mine.status === "rejected") throw mine.reason;
}

function union(a: Flags = {}, b: Flags = {}): Flags {
  const out: Flags = {};
  for (const k of Array.from(new Set([...Object.keys(a), ...Object.keys(b)]))) out[k] = a[k] === true || b[k] === true;
  return out;
}

/** Why two accounts can't be combined, or null when they can. Both users must already be loaded. */
export function linkProblem(primary: ClerkUser, secondary: ClerkUser): string | null {
  const pm = (primary.publicMetadata ?? {}) as LinkedMetadata;
  const sm = (secondary.publicMetadata ?? {}) as LinkedMetadata;
  if (primary.id === secondary.id) return "Pick two different accounts.";
  if (pm.linkedTo) return "The main account is itself combined into another one. Pick that one instead.";
  if (sm.linkedTo || (sm.linkedAccounts && sm.linkedAccounts.length > 0)) return "That account is already part of a combined account.";
  if (sm.owner === true) return "The owner account has to be the main account, not the one folded in.";
  return null;
}

/**
 * Folds the secondary sign-in into the main account in Clerk: both get the combined (strongest) switches, the
 * secondary points at the main account, and private data the main account lacks (calendar, reminders) moves over.
 * Returns which private data moved and the secondary's switches before, so an undo can put them back.
 */
export async function linkInClerk(
  client: Client,
  primary: ClerkUser,
  secondary: ClerkUser
): Promise<{ carried: string[]; before: { owner: boolean; tabAdmin: Flags } }> {
  const pm = (primary.publicMetadata ?? {}) as LinkedMetadata;
  const sm = (secondary.publicMetadata ?? {}) as LinkedMetadata;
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
  const linkedAccounts = Array.from(new Set([...(pm.linkedAccounts ?? []), secondary.id]));

  await client.users.updateUserMetadata(primary.id, {
    publicMetadata: { tabAdmin: merged, linkedAccounts },
    ...(Object.keys(carry).length > 0 ? { privateMetadata: carry } : {}),
  });
  await client.users.updateUserMetadata(secondary.id, {
    publicMetadata: { owner: pm.owner === true, tabAdmin: merged, linkedTo: primary.id },
  });
  return { carried, before: { owner: sm.owner === true, tabAdmin: (sm.tabAdmin ?? {}) as Flags } };
}

/**
 * Takes a folded-in account back out in Clerk. With `restore`, its switches go back to what they were before the
 * merge (every key written out, since Clerk deep-merges metadata); without it, it keeps the combined switches.
 */
export async function unlinkInClerk(client: Client, accountId: string, restore?: { tabAdmin: Flags } | null): Promise<void> {
  const secondary = await client.users.getUser(accountId);
  const primaryId = ((secondary.publicMetadata ?? {}) as LinkedMetadata).linkedTo;
  if (primaryId) {
    try {
      const primary = await client.users.getUser(primaryId);
      const pm = (primary.publicMetadata ?? {}) as LinkedMetadata;
      await client.users.updateUserMetadata(primaryId, {
        publicMetadata: { linkedAccounts: (pm.linkedAccounts ?? []).filter((id) => id !== accountId) },
      });
    } catch {
      // The main account is already gone; just free this one.
    }
  }
  const publicMetadata: Record<string, unknown> = { linkedTo: null, owner: false };
  if (restore) {
    const current = (((secondary.publicMetadata ?? {}) as LinkedMetadata).tabAdmin ?? {}) as Flags;
    const explicit: Flags = {};
    for (const k of Array.from(new Set([...Object.keys(current), ...Object.keys(restore.tabAdmin)]))) explicit[k] = restore.tabAdmin[k] === true;
    publicMetadata.tabAdmin = explicit;
  }
  await client.users.updateUserMetadata(accountId, { publicMetadata });
}
