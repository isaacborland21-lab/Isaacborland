import { NextResponse } from "next/server";
import { auth, clerkClient } from "@clerk/nextjs/server";
import { LinkedMetadata } from "@/lib/accountLinks";

// Lists every signed-up user and their current per-tab permissions.
// Owner-only: this is how admin rights get handed out in the first place.
export async function GET() {
  const { userId } = auth();
  if (!userId) {
    return NextResponse.json({ error: "Not signed in." }, { status: 401 });
  }

  const client = await clerkClient();
  const me = await client.users.getUser(userId);
  const myMetadata = me.publicMetadata as LinkedMetadata;

  if (myMetadata.owner !== true) {
    return NextResponse.json({ error: "Owner only." }, { status: 403 });
  }

  // Clerk returns at most 100 users per call, so page through them (capped so a flood of bot
  // sign-ups can't make this request run forever). Newest first, so new sign-ups sit at the top.
  const PAGE = 100;
  const MAX_USERS = 1000;
  const all: Awaited<ReturnType<typeof client.users.getUserList>>["data"] = [];
  for (let offset = 0; offset < MAX_USERS; offset += PAGE) {
    const page = await client.users.getUserList({ limit: PAGE, offset, orderBy: "-created_at" });
    all.push(...page.data);
    if (page.data.length < PAGE) break;
  }
  const users = all.map((u) => {
    const metadata = u.publicMetadata as LinkedMetadata;
    const primaryEmail =
      u.emailAddresses.find((e) => e.id === u.primaryEmailAddressId)?.emailAddress ??
      u.emailAddresses[0]?.emailAddress ??
      "";
    return {
      id: u.id,
      email: primaryEmail,
      firstName: u.firstName,
      lastName: u.lastName,
      createdAt: u.createdAt,
      lastActiveAt: u.lastActiveAt ?? null,
      owner: metadata.owner === true,
      tabAdmin: metadata.tabAdmin ?? {},
      linkedTo: metadata.linkedTo ?? null,
      linkedAccounts: metadata.linkedAccounts ?? [],
    };
  });

  return NextResponse.json({ users });
}
