import { NextResponse } from "next/server";
import { auth, clerkClient } from "@clerk/nextjs/server";
import { getSupabaseAdmin, PublicMetadata } from "@/lib/supabaseAdmin";
import { fail } from "@/lib/graffitiServer";
import { sendPush, Device } from "@/lib/push";

export const dynamic = "force-dynamic";

// Who an alert goes to. "jobs" = anyone with work orders, lawn care or other jobs.
const AUDIENCES = {
  all: ["graffiti", "workorders", "lawn", "otherjobs", "snow", "sidewalks"],
  snow: ["snow"],
  sidewalks: ["sidewalks"],
  graffiti: ["graffiti"],
  jobs: ["workorders", "lawn", "otherjobs"],
} as const;
type Audience = keyof typeof AUDIENCES;
const isAudience = (v: unknown): v is Audience => typeof v === "string" && v in AUDIENCES;

/** How many phones can get alerts, per audience (for the owner's send box). */
async function owner() {
  const { userId } = auth();
  if (!userId) return null;
  const client = await clerkClient();
  const me = await client.users.getUser(userId);
  return (me.publicMetadata as PublicMetadata).owner === true ? client : null;
}

async function devicesFor(client: Awaited<ReturnType<typeof clerkClient>>, audience: Audience) {
  const db = getSupabaseAdmin();
  const { data, error } = await db.from("push_devices").select("token, platform, user_id");
  if (error) throw new Error(error.message);
  const list = await client.users.getUserList({ limit: 200 });
  const keys = AUDIENCES[audience] as readonly string[];
  const allowed = new Set(
    list.data
      .filter((u) => {
        const m = u.publicMetadata as PublicMetadata;
        return m.owner === true || keys.some((k) => (m.tabAdmin as Record<string, boolean> | undefined)?.[k] === true);
      })
      .map((u) => u.id)
  );
  return (data ?? []).filter((d) => allowed.has(d.user_id)) as (Device & { user_id: string })[];
}

export async function GET() {
  const client = await owner();
  if (!client) return fail("Owner only.", 403);
  try {
    const counts: Record<string, number> = {};
    for (const a of Object.keys(AUDIENCES) as Audience[]) counts[a] = (await devicesFor(client, a)).length;
    return NextResponse.json({ counts });
  } catch (e) {
    return fail(`Could not load devices: ${(e as Error).message}`, 500);
  }
}

/** Owner: send an alert ("Snow call-out: plow your routes now") to every phone in the audience. */
export async function POST(request: Request) {
  const client = await owner();
  if (!client) return fail("Owner only.", 403);
  let body: { title?: unknown; body?: unknown; audience?: unknown };
  try {
    body = await request.json();
  } catch {
    return fail("Invalid request.", 400);
  }
  const title = typeof body.title === "string" ? body.title.trim().slice(0, 80) : "";
  const text = typeof body.body === "string" ? body.body.trim().slice(0, 300) : "";
  if (!title || !text) return fail("Write a title and a message.", 400);
  if (!isAudience(body.audience)) return fail("Pick who gets it.", 400);

  try {
    const devices = await devicesFor(client, body.audience);
    if (devices.length === 0) return fail("No phones in that group have the app with notifications on yet.", 400);
    const r = await sendPush(devices, { title, body: text, url: "/crew" });
    if (r.dead.length) await getSupabaseAdmin().from("push_devices").delete().in("token", r.dead);
    return NextResponse.json(r);
  } catch (e) {
    return fail(`Could not send: ${(e as Error).message}`, 500);
  }
}
