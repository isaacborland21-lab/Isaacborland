import { NextResponse } from "next/server";
import { currentUser } from "@/lib/currentUser";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import { fail } from "@/lib/graffitiServer";

export const dynamic = "force-dynamic";

const CREW_KEYS = ["graffiti", "workorders", "lawn", "otherjobs", "snow", "sidewalks"] as const;

/** The crew app on a phone sends its push token here after the person allows notifications. */
export async function POST(request: Request) {
  const me = await currentUser();
  if (!me) return fail("Not signed in.", 401);
  const { meta } = me;
  if (meta.owner !== true && !CREW_KEYS.some((k) => meta.tabAdmin?.[k] === true)) return fail("No crew access.", 403);

  let body: { token?: unknown; platform?: unknown };
  try {
    body = await request.json();
  } catch {
    return fail("Invalid request.", 400);
  }
  const token = typeof body.token === "string" ? body.token.trim() : "";
  const platform = body.platform === "ios" || body.platform === "android" ? body.platform : null;
  if (!platform || token.length < 20 || token.length > 4096 || /\s/.test(token)) return fail("Bad push token.", 400);

  // A phone that changes hands (someone signs in as another crew member) moves to the new person.
  const { error } = await getSupabaseAdmin()
    .from("push_devices")
    .upsert({ token, platform, user_id: me.userId, user_name: me.name, last_seen: new Date().toISOString() }, { onConflict: "token" });
  if (error) return fail(`Could not save the device: ${error.message}`, 500);
  return NextResponse.json({ ok: true });
}
