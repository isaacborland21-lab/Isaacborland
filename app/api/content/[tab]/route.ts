import { NextResponse } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { currentUser } from "@/lib/currentUser";
import { getSupabaseAdmin, isValidTab, canEditTab } from "@/lib/supabaseAdmin";

// Largest page content accepted, in bytes of JSON. Projects (the biggest page) is far below this today; the cap
// only stops a script from stuffing megabytes into a page that loads for everyone who can see it.
const MAX_BYTES: Record<string, number> = { about: 20_000, contact: 20_000 };
const DEFAULT_MAX_BYTES = 500_000;

export async function PUT(request: Request, { params }: { params: { tab: string } }) {
  const { userId } = auth();
  if (!userId) {
    return NextResponse.json({ error: "Not signed in." }, { status: 401 });
  }

  const tab = params.tab;
  if (!isValidTab(tab)) {
    return NextResponse.json({ error: "Unknown tab." }, { status: 400 });
  }

  // The graffiti tracker, the job tabs, Snow removal and Sidewalks store their own data in their own tables; they have no editable page content.
  if (tab === "graffiti" || tab === "workorders" || tab === "lawn" || tab === "otherjobs" || tab === "snow" || tab === "sidewalks") {
    return NextResponse.json({ error: "This tab has no editable content." }, { status: 400 });
  }

  const me = await currentUser();
  if (!me || !canEditTab(me.meta, tab)) {
    return NextResponse.json({ error: "Not permitted to edit this tab." }, { status: 403 });
  }

  const raw = await request.text();
  const limit = MAX_BYTES[tab] ?? DEFAULT_MAX_BYTES;
  if (raw.length > limit) {
    return NextResponse.json({ error: "That's too much content to save." }, { status: 413 });
  }
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }
  // Every page is an object, except Projects, which is a list.
  if (body === null || typeof body !== "object" || Array.isArray(body) !== (tab === "projects")) {
    return NextResponse.json({ error: "Invalid content." }, { status: 400 });
  }

  const supabase = getSupabaseAdmin();
  const { error } = await supabase
    .from("tab_content")
    .update({ content: body, updated_at: new Date().toISOString(), updated_by: userId })
    .eq("tab", tab);

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  return NextResponse.json({ ok: true });
}
