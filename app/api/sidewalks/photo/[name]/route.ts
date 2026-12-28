import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import { PHOTO_NAME_RE } from "@/lib/graffiti";
import { BUCKET, fail, isResponse } from "@/lib/graffitiServer";
import { requireSidewalks } from "@/lib/sidewalksServer";

export const dynamic = "force-dynamic";

// Sidewalk photos share the private photo bucket with graffiti and jobs. Seeing one in the tab needs a signed-in
// person on the sidewalks tab. Names are random and never change content, so the browser may cache them for good.
export async function GET(_request: Request, { params }: { params: { name: string } }) {
  const who = await requireSidewalks();
  if (isResponse(who)) return who;
  if (!PHOTO_NAME_RE.test(params.name)) return fail("Not found.", 404);

  const { data, error } = await getSupabaseAdmin().storage.from(BUCKET).download(params.name);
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
