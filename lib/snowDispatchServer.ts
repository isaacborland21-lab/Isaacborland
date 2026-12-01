import { clerkClient } from "@clerk/nextjs/server";
import { currentUser } from "@/lib/currentUser";
import { NextResponse } from "next/server";
import { PublicMetadata } from "@/lib/supabaseAdmin";
import { Db, displayName, fail } from "@/lib/graffitiServer";
import { Crew, DispatchLocation, DispatchRoute, canManageDispatch } from "@/lib/snowDispatch";
import { canUseSnow } from "@/lib/snow";

// Server-only helpers for the Snow dispatch API routes. Never import from a client component.

export const ROUTE_COLS = "id, name, position, pdf_route_id, created_at";
export const LOC_COLS =
  "id, route_id, name, lat, lng, pdf_page, assigned_to, assigned_name, status, started_at, started_by_name, done_at, done_by_name, position, notes";

export type DispatchWho = { userId: string; owner: boolean; name: string };

/** Signed in AND allowed on the Snow tab. With `manage`, only the owner passes (routes, import, assigning). */
export async function requireDispatch(manage = false): Promise<DispatchWho | NextResponse> {
  // From the session token (see lib/currentUser.ts), not a Clerk lookup per request: the board polls every 15s
  // on every open phone, so a lookup each time would run into Clerk's rate limit on a busy snow day.
  const me = await currentUser();
  if (!me) return fail("Not signed in.", 401);
  const meta = me.meta;
  if (manage ? !canManageDispatch(meta) : !canUseSnow(meta)) {
    return fail(manage ? "Only Isaac can change the dispatch board." : "Not permitted to see the snow list.", 403);
  }
  return { userId: me.userId, owner: meta.owner === true, name: me.name };
}

// The crew list only changes when someone's switches change in Admin, so one lookup a minute (per server
// instance) is plenty; requests that arrive together share it.
const CREW_TTL_MS = 60_000;
let crewCache: { at: number; crew: Crew[] } | null = null;
let crewInFlight: Promise<Crew[]> | null = null;

/** Everyone who can be given snow locations: the owner and anyone with the snow (or graffiti crew) switch. */
export async function loadCrew(): Promise<Crew[]> {
  if (crewCache && Date.now() - crewCache.at < CREW_TTL_MS) return crewCache.crew;
  if (crewInFlight) return crewInFlight;
  crewInFlight = fetchCrew();
  try {
    const crew = await crewInFlight;
    crewCache = { at: Date.now(), crew };
    return crew;
  } finally {
    crewInFlight = null;
  }
}

async function fetchCrew(): Promise<Crew[]> {
  const client = await clerkClient();
  const list = await client.users.getUserList({ limit: 100 });
  const crew: Crew[] = [];
  for (const u of list.data) {
    const meta = u.publicMetadata as PublicMetadata;
    if (canUseSnow(meta)) crew.push({ id: u.id, name: displayName(u) });
  }
  crew.sort((a, b) => a.name.localeCompare(b.name));
  return crew;
}

export function toRoute(row: Record<string, unknown>): DispatchRoute {
  const r = row as unknown as DispatchRoute;
  return { id: Number(r.id), name: String(r.name), position: Number(r.position ?? 0), pdf_route_id: (r.pdf_route_id as string | null) ?? null, created_at: String(r.created_at) };
}

export function toLocation(row: Record<string, unknown>, userId: string): DispatchLocation {
  const r = row as unknown as DispatchLocation;
  const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
  return {
    ...r,
    id: Number(r.id),
    route_id: Number(r.route_id),
    lat: num(r.lat),
    lng: num(r.lng),
    pdf_page: num(r.pdf_page),
    position: Number(r.position ?? 0),
    mine: !!r.assigned_to && r.assigned_to === userId,
  };
}

/** A friendlier message when the tables haven't been created yet. */
export function dbError(message: string): NextResponse {
  if (/snow_dispatch_/.test(message) && /(does not exist|schema cache|not find)/i.test(message)) {
    return fail("The dispatch tables aren't set up yet. Run supabase/snow_dispatch.sql in the Supabase SQL editor.", 500);
  }
  return fail(message, 500);
}

export const noStore = { "Cache-Control": "no-store, must-revalidate" };
