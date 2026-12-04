import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import { PHOTO_NAME_RE } from "@/lib/graffiti";
import { fail, isResponse } from "@/lib/graffitiServer";
import { SNOW_PHOTO_BUCKET, requireDispatch } from "@/lib/snowDispatchServer";

export const dynamic = "force-dynamic";

// A location reference photo. Private bucket; only a signed-in snow user may fetch one. Names are random
// and a name's content never changes, so the browser may cache each one for good (private cache only).
export async function GET(_request: Request, { params }: { params: { name: string } }) {
  const who = await requireDispatch();
  if (isResponse(who)) return who;
  if (!PHOTO_NAME_RE.test(params.name)) return fail("Not found.", 404);

  const { data, error } = await getSupabaseAdmin().storage.from(SNOW_PHOTO_BUCKET).download(params.name);
  if (error || !data) return fail("Not found.", 404);

  return new Response(await data.arrayBuffer(), {
    headers: {
      "Content-Type": "image/jpeg",
      "Cache-Control": "private, max-age=31536000, immutable",
      "X-Content-Type-Options": "nosniff",
      "Content-Disposition": "inline",
    },
  });
}
