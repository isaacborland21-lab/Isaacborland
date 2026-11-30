import { auth, clerkClient } from "@clerk/nextjs/server";
import { NextResponse } from "next/server";
import { PublicMetadata } from "@/lib/supabaseAdmin";
import { Db, displayName, fail, loadSettings } from "@/lib/graffitiServer";
import { Sidewalk, canReportSidewalks, canUseSidewalks } from "@/lib/sidewalks";

// Server-only helpers for the Delinquent sidewalks API routes. Never import from a client component.

export const SIDEWALK_COLS =
  "id, status, address, lat, lng, work_date, arrived_at, left_at, sqft, asked_to_leave, notes, created_at, created_by, created_by_name, done_by_name";

export type SidewalkWho = { userId: string; owner: boolean; name: string; /** may open the period report */ canReport: boolean };

/** Signed in AND allowed on the Delinquent sidewalks tab (the owner, or the "sidewalks" switch in Admin). */
export async function requireSidewalks(): Promise<SidewalkWho | NextResponse> {
  const { userId } = auth();
  if (!userId) return fail("Not signed in.", 401);
  const client = await clerkClient();
  const user = await client.users.getUser(userId);
  const meta = user.publicMetadata as PublicMetadata;
  if (!canUseSidewalks(meta)) return fail("Not permitted to use the sidewalks tab.", 403);
  return { userId, owner: meta.owner === true, name: displayName(user), canReport: canReportSidewalks(meta) };
}

/** The time zone saved in the graffiti billing settings (shared by every tracker); America/Denver if unreadable. */
export async function loadTz(db: Db): Promise<string> {
  try {
    return (await loadSettings(db)).tz || "America/Denver";
  } catch {
    return "America/Denver";
  }
}

/** A database row -> what the browser gets. */
export function toSidewalk(row: Record<string, unknown>, userId: string): Sidewalk {
  const { created_by, ...rest } = row as Record<string, unknown> & { created_by?: string };
  const r = rest as unknown as Sidewalk;
  return {
    ...r,
    id: Number(r.id),
    lat: r.lat === null || r.lat === undefined ? null : Number(r.lat),
    lng: r.lng === null || r.lng === undefined ? null : Number(r.lng),
    sqft: r.sqft === null || r.sqft === undefined ? null : Number(r.sqft),
    work_date: String(r.work_date).slice(0, 10),
    mine: created_by === userId,
  };
}

/** A friendlier message when the table hasn't been created yet. */
export function dbError(message: string): NextResponse {
  if (/sidewalk_jobs/.test(message) && /(does not exist|schema cache|not find)/i.test(message)) {
    return fail("The sidewalks table isn't set up yet. Run supabase/sidewalks.sql in the Supabase SQL editor.", 500);
  }
  return fail(message, 500);
}

export const noStore = { "Cache-Control": "no-store, must-revalidate" };
