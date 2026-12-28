import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import { PHOTO_NAME_RE } from "@/lib/graffiti";
import { BUCKET, fail } from "@/lib/graffitiServer";
import { checkPhotoSig } from "@/lib/sidewalksServer";

export const dynamic = "force-dynamic";

// The public copy of one sidewalk photo, for Google My Maps (which can't sign in). Only opens with the signature the
// My Maps export put in the link (see lib/sidewalksServer.ts); every other name or signature is a plain 404.
export async function GET(_request: Request, { params }: { params: { sig: string; name: string } }) {
  if (!PHOTO_NAME_RE.test(params.name) || !checkPhotoSig(params.name, params.sig)) return fail("Not found.", 404);

  const db = getSupabaseAdmin();
  // belt and braces: only photos that belong to a sidewalk property, never graffiti or job photos
  const [job, extra] = await Promise.all([
    db.from("sidewalk_jobs").select("id").or(`before_photo.eq."${params.name}",after_photo.eq."${params.name}"`).limit(1).maybeSingle(),
    db.from("sidewalk_photos").select("id").eq("name", params.name).limit(1).maybeSingle(),
  ]);
  if (!job.data && !extra.data) return fail("Not found.", 404);

  const { data, error } = await db.storage.from(BUCKET).download(params.name);
  if (error || !data) return fail("Not found.", 404);
  return new Response(await data.arrayBuffer(), {
    headers: {
      "Content-Type": "image/jpeg",
      "Cache-Control": "public, max-age=31536000, immutable",
      "X-Content-Type-Options": "nosniff",
      "Content-Disposition": "inline",
      "X-Robots-Tag": "noindex",
    },
  });
}
