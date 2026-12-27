// Server-only: the crew's private Google Calendar links. They're kept in the owner's Clerk privateMetadata
// (like the dashboard's calendar links), which never reaches a browser; the API only says who is connected.
import { clerkClient } from "@clerk/nextjs/server";
import { dataOwner } from "@/lib/accountLinks";

export type CalendarLinks = Record<string, string>;

export async function readLinks(userId: string): Promise<CalendarLinks> {
  const user = await dataOwner(await clerkClient(), userId);
  const saved = (user.privateMetadata as { snowCalendars?: Record<string, unknown> } | null)?.snowCalendars ?? {};
  return Object.fromEntries(Object.entries(saved).filter((e): e is [string, string] => typeof e[1] === "string" && !!e[1]));
}

/** Save one person's link, or remove it with null. Clerk merges metadata, so the others are left alone. */
export async function saveLink(userId: string, crewId: string, url: string | null): Promise<void> {
  const client = await clerkClient();
  const user = await dataOwner(client, userId);
  await client.users.updateUserMetadata(user.id, { privateMetadata: { snowCalendars: { [crewId]: url } } });
}
