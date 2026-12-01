import { NextResponse } from "next/server";
import { clerkClient } from "@clerk/nextjs/server";
import { currentUser } from "@/lib/currentUser";
import { applyRole, isRole } from "@/lib/roles";

// Invite someone by email. Owner-only.
//
// Sign-up is restricted in Clerk (invite-only), so an invitation is the only way a new person can make an account.
// Clerk emails them a link to /sign-up; the access picked here (a role, plus Snow removal / Sidewalks) is stored on the
// invitation and copied onto their account the moment they sign up, so they land with the right tabs already on.
//
// GET              -> pending invitations
// POST { email, role, snow, sidewalks } -> send one
// DELETE { id }    -> revoke a pending one (the link stops working)

export const dynamic = "force-dynamic";

const fail = (error: string, status: number) => NextResponse.json({ error }, { status });
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

async function ownerOnly(): Promise<NextResponse | null> {
  const me = await currentUser();
  if (!me) return fail("Not signed in.", 401);
  if (me.meta.owner !== true) return fail("Owner only.", 403);
  return null;
}

type Pending = { id: string; email: string; createdAt: number; tabAdmin: Record<string, boolean> };

export async function GET() {
  const denied = await ownerOnly();
  if (denied) return denied;
  try {
    const client = await clerkClient();
    const list = await client.invitations.getInvitationList({ status: "pending" });
    const invitations: Pending[] = list.data.map((i) => ({
      id: i.id,
      email: i.emailAddress,
      createdAt: i.createdAt,
      tabAdmin: ((i.publicMetadata ?? {}) as { tabAdmin?: Record<string, boolean> }).tabAdmin ?? {},
    }));
    invitations.sort((a, b) => b.createdAt - a.createdAt);
    return NextResponse.json({ invitations }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return fail("Couldn't load invitations from Clerk.", 502);
  }
}

export async function POST(request: Request) {
  const denied = await ownerOnly();
  if (denied) return denied;

  const body = (await request.json().catch(() => null)) as { email?: unknown; role?: unknown; snow?: unknown; sidewalks?: unknown } | null;
  const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
  if (!EMAIL_RE.test(email) || email.length > 254) return fail("Enter a valid email address.", 400);
  const role = body?.role;
  if (!isRole(role)) return fail("Pick a role.", 400);

  const tabAdmin: Record<string, boolean> = { ...applyRole({}, role) };
  if (body?.snow === true) tabAdmin.snow = true;
  if (body?.sidewalks === true) tabAdmin.sidewalks = true;

  const client = await clerkClient();

  // Someone who already has an account doesn't need an invite: change their access in the list below instead.
  try {
    const existing = await client.users.getUserList({ emailAddress: [email], limit: 1 });
    if (existing.data.length > 0) return fail("That email already has an account. Change their access in the list below.", 409);
  } catch {
    // if the lookup fails, Clerk's own duplicate check on createInvitation still applies
  }

  const origin = new URL(request.url).origin;
  try {
    const inv = await client.invitations.createInvitation({
      emailAddress: email,
      redirectUrl: `${origin}/sign-up`,
      publicMetadata: { tabAdmin },
      notify: true,
    });
    return NextResponse.json({ invitation: { id: inv.id, email: inv.emailAddress, createdAt: inv.createdAt, tabAdmin } });
  } catch (err) {
    const msg = (err as { errors?: { longMessage?: string; message?: string }[] })?.errors?.[0];
    return fail(msg?.longMessage || msg?.message || "Clerk couldn't send that invitation.", 400);
  }
}

export async function DELETE(request: Request) {
  const denied = await ownerOnly();
  if (denied) return denied;
  const body = (await request.json().catch(() => null)) as { id?: unknown } | null;
  const id = typeof body?.id === "string" ? body.id : "";
  if (!/^inv_[A-Za-z0-9]+$/.test(id)) return fail("Bad invitation id.", 400);
  try {
    const client = await clerkClient();
    await client.invitations.revokeInvitation(id);
    return NextResponse.json({ ok: true });
  } catch {
    return fail("Couldn't revoke that invitation (it may already be used).", 400);
  }
}
