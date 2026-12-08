import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import { fail, isResponse } from "@/lib/graffitiServer";
import { cleanSnowType } from "@/lib/snowDispatch";
import { dbError, loadSnowType, noStore, requireDispatch } from "@/lib/snowDispatchServer";

export const dynamic = "force-dynamic";

/** The day's current snow type (anyone on snow). */
export async function GET() {
  const who = await requireDispatch();
  if (isResponse(who)) return who;
  const snowType = await loadSnowType(getSupabaseAdmin());
  return NextResponse.json({ snowType }, { headers: noStore });
}

/** Owner: set the day's snow type (light / heavy / deep). It drives which plow plan the crew sees. */
export async function PUT(request: Request) {
  const who = await requireDispatch(true);
  if (isResponse(who)) return who;
  let body: { snow_type?: unknown };
  try {
    body = await request.json();
  } catch {
    return fail("Invalid request.", 400);
  }
  const snowType = cleanSnowType(body.snow_type);
  if (!snowType) return fail("Pick light, heavy, or 4\"+.", 400);

  const db = getSupabaseAdmin();
  const up = await db.from("snow_dispatch_settings").upsert({ key: "current_snow_type", value: snowType, updated_at: new Date().toISOString() }, { onConflict: "key" });
  if (up.error) return dbError(up.error.message);
  return NextResponse.json({ snowType }, { headers: noStore });
}
