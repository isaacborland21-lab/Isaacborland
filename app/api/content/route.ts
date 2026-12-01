import { NextResponse } from "next/server";
import { currentUser } from "@/lib/currentUser";
import { canEditTab, getSupabaseAdmin, isValidTab } from "@/lib/supabaseAdmin";

// Returns the content of the tabs this account can open, as one object: { home, projects, food, poker, about,
// contact } (only the ones it may see). The page hides tabs a person doesn't have, so this route must hide
// their content too: being signed in is not enough on its own. The owner gets everything.
//
// Food is also sent to anyone with the Home tab, because Home's "Today" card shows the meal plan summary.
//
// This route must always hit the database, so it opts out of Next.js's static route caching.
export const dynamic = "force-dynamic";
export const revalidate = 0;
export const fetchCache = "force-no-store";

export async function GET() {
  const me = await currentUser();
  if (!me) return NextResponse.json({ error: "Not signed in." }, { status: 401 });

  const supabase = getSupabaseAdmin();
  const { data, error } = await supabase.from("tab_content").select("tab, content");

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  const mayRead = (tab: string): boolean => {
    if (!isValidTab(tab)) return false;
    if (canEditTab(me.meta, tab)) return true;
    return tab === "food" && canEditTab(me.meta, "home");
  };

  const result: Record<string, unknown> = {};
  for (const row of data ?? []) {
    if (mayRead(row.tab)) result[row.tab] = row.content;
  }
  return NextResponse.json(result, {
    headers: { "Cache-Control": "no-store, must-revalidate" },
  });
}
