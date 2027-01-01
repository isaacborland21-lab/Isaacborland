import { createHmac, timingSafeEqual } from "crypto";
import { NextResponse } from "next/server";
import { currentUser } from "@/lib/currentUser";
import { Db, fail, loadSettings } from "@/lib/graffitiServer";
import { Sidewalk, SidewalkPhoto, canReportSidewalks, canUseSidewalks, isJobStatus } from "@/lib/sidewalks";

// Server-only helpers for the Delinquent sidewalks API routes. Never import from a client component.

export const SIDEWALK_COLS =
  "id, status, address, lat, lng, work_date, arrived_at, left_at, breaks, sqft, sections, asked_to_leave, notes, job_status, before_photo, after_photo, created_at, created_by, created_by_name, done_by_name, sidewalk_photos(id, name, added_by_name, created_at)";

export type SidewalkWho = { userId: string; owner: boolean; name: string; /** may open the period report */ canReport: boolean };

/** Signed in AND allowed on the Delinquent sidewalks tab (the owner, or the "sidewalks" switch in Admin). */
export async function requireSidewalks(): Promise<SidewalkWho | NextResponse> {
  // From the session token (see lib/currentUser.ts), not a Clerk lookup per request.
  const me = await currentUser();
  if (!me) return fail("Not signed in.", 401);
  const meta = me.meta;
  if (!canUseSidewalks(meta)) return fail("Not permitted to use the sidewalks tab.", 403);
  return { userId: me.userId, owner: meta.owner === true, name: me.name, canReport: canReportSidewalks(meta) };
}

/** The time zone saved in the graffiti billing settings (shared by every tracker); America/Denver if unreadable. */
export async function loadTz(db: Db): Promise<string> {
  try {
    return (await loadSettings(db)).tz || "America/Denver";
  } catch {
    return "America/Denver";
  }
}

type PhotoRow = { id: number | string; name: string; added_by_name: string | null; created_at: string };
const toPhotos = (rows: unknown): SidewalkPhoto[] =>
  (Array.isArray(rows) ? (rows as PhotoRow[]) : []).map((p) => ({ id: Number(p.id), name: p.name, at: p.created_at, by: p.added_by_name })).sort((a, b) => a.id - b.id);

/** The extra photos of one property, oldest first. */
export async function loadMorePhotos(db: Db, jobId: number): Promise<{ photos: SidewalkPhoto[]; error: string | null }> {
  const { data, error } = await db.from("sidewalk_photos").select("id, name, added_by_name, created_at").eq("job_id", jobId);
  return { photos: toPhotos(data), error: error?.message ?? null };
}

/** A database row -> what the browser gets. */
export function toSidewalk(row: Record<string, unknown>, userId: string): Sidewalk {
  const { created_by, sidewalk_photos, ...rest } = row as Record<string, unknown> & { created_by?: string };
  const r = rest as unknown as Sidewalk;
  return {
    ...r,
    id: Number(r.id),
    lat: r.lat === null || r.lat === undefined ? null : Number(r.lat),
    lng: r.lng === null || r.lng === undefined ? null : Number(r.lng),
    sqft: r.sqft === null || r.sqft === undefined ? null : Number(r.sqft),
    sections: Array.isArray(r.sections) && r.sections.length > 0 ? r.sections.map((x) => ({ l: Number(x.l), w: Number(x.w) })) : null,
    breaks: Array.isArray(r.breaks) && r.breaks.length > 0 ? r.breaks.map((b) => ({ out: String(b.out), back: b.back ? String(b.back) : null })) : null,
    job_status: isJobStatus(r.job_status) ? r.job_status : null,
    before_photo: r.before_photo ?? null,
    after_photo: r.after_photo ?? null,
    photos: toPhotos(sidewalk_photos),
    work_date: String(r.work_date).slice(0, 10),
    mine: created_by === userId,
  };
}

/** A friendlier message when the table hasn't been created yet. */
export function dbError(message: string): NextResponse {
  if (/sidewalk_(jobs|photos|invoices)/.test(message) && /(does not exist|schema cache|not find)/i.test(message)) {
    return fail("The sidewalks table isn't set up yet. Run supabase/sidewalks.sql in the Supabase SQL editor.", 500);
  }
  return fail(message, 500);
}

export const noStore = { "Cache-Control": "no-store, must-revalidate" };

// ---------- Public photo links (for Google My Maps) ----------
//
// Photos sit in a private bucket. Google My Maps has to fetch them without signing in, so each photo gets its own
// link with a signature: /api/sidewalks/mymaps/photo/<sig>/<name>.jpg. Only names this server signed open, and only
// sidewalk photos are ever signed. The key comes from the Supabase service key, so rotating that key kills every link.

function photoKey(): string {
  const k = process.env.SIDEWALK_PHOTO_LINK_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!k) throw new Error("No key to sign photo links with.");
  return k;
}

export function photoSig(name: string): string {
  return createHmac("sha256", photoKey()).update(`sidewalk-photo:${name}`).digest("hex").slice(0, 32);
}

export function checkPhotoSig(name: string, sig: string): boolean {
  if (!/^[a-f0-9]{32}$/.test(sig)) return false;
  const want = Buffer.from(photoSig(name), "hex");
  const got = Buffer.from(sig, "hex");
  return want.length === got.length && timingSafeEqual(want, got);
}

/** The public link for one photo, on whatever host the request came in on. */
export function publicPhotoUrl(origin: string, name: string): string {
  return `${origin}/api/sidewalks/mymaps/photo/${photoSig(name)}/${encodeURIComponent(name)}`;
}
