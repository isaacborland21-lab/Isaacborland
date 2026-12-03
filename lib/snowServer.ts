import { currentUser } from "@/lib/currentUser";
import { NextResponse } from "next/server";
import { Db, fail } from "@/lib/graffitiServer";
import { MAX_ROUTE_BYTES, ROUTES_FILE, SNOW_BUCKET, SnowRoute, canUseSnow, parseRoutes } from "@/lib/snow";

// Server-only helpers for the Snow removal API routes. Never import from a client component.
// Route PDFs live in their own private bucket ("snow"), which is created automatically the first time
// the owner uploads a route, so there is no SQL to run for this feature.

export type SnowWho = { userId: string; owner: boolean; name: string };

/** Signed in AND allowed on the Snow removal tab. With `ownerOnly`, only the site owner passes (adding / changing routes). */
export async function requireSnow(ownerOnly = false): Promise<SnowWho | NextResponse> {
  const me = await currentUser();
  if (!me) return fail("Not signed in.", 401);
  const owner = me.meta.owner === true;
  if (ownerOnly ? !owner : !canUseSnow(me.meta)) {
    return fail(ownerOnly ? "Only Isaac can change the snow routes." : "Not permitted to see the snow routes.", 403);
  }
  return { userId: me.userId, owner, name: me.name };
}

/** Makes the private "snow" bucket if it isn't there yet (route PDFs, the routes list, and location photos). */
export async function ensureSnowBucket(db: Db): Promise<string | null> {
  const mimes = ["application/pdf", "application/json", "image/jpeg"];
  const { data } = await db.storage.getBucket(SNOW_BUCKET);
  if (data) {
    // Older buckets were PDF/JSON only; make sure location photos (JPEG) are allowed too.
    // (getBucket returns snake_case; updateBucket options are camelCase — a supabase-js quirk.)
    const allowed = (data as { allowed_mime_types?: string[] | null }).allowed_mime_types ?? [];
    if (!allowed.includes("image/jpeg")) {
      await db.storage.updateBucket(SNOW_BUCKET, { public: false, allowedMimeTypes: mimes, fileSizeLimit: MAX_ROUTE_BYTES });
    }
    return null;
  }
  const { error } = await db.storage.createBucket(SNOW_BUCKET, {
    public: false,
    fileSizeLimit: MAX_ROUTE_BYTES,
    allowedMimeTypes: mimes,
  });
  if (error && !/already exists/i.test(error.message)) return `Could not set up storage for the routes: ${error.message}`;
  return null;
}

/** The current list of routes. A missing bucket or file just means there are no routes yet. */
export async function loadRoutes(db: Db): Promise<SnowRoute[]> {
  const { data, error } = await db.storage.from(SNOW_BUCKET).download(ROUTES_FILE);
  if (error || !data) return [];
  try {
    return parseRoutes(JSON.parse(await data.text()));
  } catch {
    return [];
  }
}

export async function saveRoutes(db: Db, routes: SnowRoute[]): Promise<string | null> {
  const body = new Blob([JSON.stringify({ version: 1, routes }, null, 1)], { type: "application/json" });
  const { error } = await db.storage.from(SNOW_BUCKET).upload(ROUTES_FILE, body, {
    contentType: "application/json",
    upsert: true,
    cacheControl: "0",
  });
  return error ? `Could not save the route list: ${error.message}` : null;
}

export const noStore = { "Cache-Control": "no-store" };
