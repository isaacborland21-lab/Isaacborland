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
