import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import { computeCreate } from "@/lib/graffiti";
import {
  checkPhoto,
  fail,
  INCIDENT_COLS,
  isResponse,
  loadPhotos,
  loadSettings,
  readInput,
  removePhotos,
  requireGraffiti,
  toIncident,
  uploadPhoto,
} from "@/lib/graffitiServer";

export const dynamic = "force-dynamic";
export const revalidate = 0;
export const fetchCache = "force-no-store";

// stays under Supabase's 1000-rows-per-request cap so "one extra row" can still signal truncation
const LIST_LIMIT = 900;

// Everything the tracker's list + map need. Newest first.
export async function GET() {
  const who = await requireGraffiti();
  if (isResponse(who)) return who;

  const db = getSupabaseAdmin();
  const { data, error } = await db
    .from("graffiti_incidents")
    .select(INCIDENT_COLS)
    .is("deleted_at", null)
    .order("reported_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(LIST_LIMIT + 1);
  if (error) return fail(error.message, 500);

  const rows = data ?? [];
  const truncated = rows.length > LIST_LIMIT;
  const shown = rows.slice(0, LIST_LIMIT) as unknown as Record<string, unknown>[];
  let photos: Awaited<ReturnType<typeof loadPhotos>>;
  try {
    photos = await loadPhotos(
      db,
      shown.map((r) => Number(r.id)),
      who.userId,
    );
  } catch {
    // the extra photos are a bonus: never take the whole list down over them
    photos = new Map();
  }
  return NextResponse.json(
    { incidents: shown.map((r) => toIncident(r, who.userId, photos.get(Number(r.id)) ?? [])), truncated },
    { headers: { "Cache-Control": "no-store, must-revalidate" } },
  );
}

// Log a new incident. multipart/form-data (fields + optional `photo`) or JSON.
// A photo here is the BEFORE photo (mode=start also starts the clock at the moment it was taken),
// or, for mode=report, the REPORT photo: what the tag looked like when somebody spotted it.
export async function POST(request: Request) {
  const who = await requireGraffiti();
  if (isResponse(who)) return who;

  const input = await readInput(request);
  if (isResponse(input)) return input;

  const db = getSupabaseAdmin();
  // Saved on a phone with no signal and sent later: if this exact save already arrived (the answer was lost
  // on the way back), hand back the job it made instead of making a second one.
  const clientKey = /^[A-Za-z0-9-]{8,64}$/.test(input.fields.client_key ?? "") ? input.fields.client_key : null;
  const already = async () => {
    if (!clientKey) return null;
    const { data } = await db.from("graffiti_incidents").select(INCIDENT_COLS).eq("client_key", clientKey).eq("created_by", who.userId).maybeSingle();
    return data ? NextResponse.json({ incident: toIncident(data as unknown as Record<string, unknown>, who.userId) }) : null;
  };
  const dup = await already();
  if (dup) return dup;
  const made = computeCreate(input.fields, Date.now(), (await loadSettings(db)).tz);
  if (!made.ok) return fail(made.error, 400);
  // a job logged as already finished has no timer to prove it, so both photos are required
  if (input.fields.mode === "done" && (!input.photo || !input.after)) {
    return fail("A finished job needs both a before photo and an after photo.", 400);
  }

  let photoName: string | null = null;
  if (input.photo) {
    const checked = await checkPhoto(input.photo);
    if (!checked.ok) return fail(checked.error, 400);
    const up = await uploadPhoto(db, checked.bytes);
    if (!up.ok) return fail(up.error, 500);
    photoName = up.name;
  }
  // a job logged as already finished can bring its after photo too (photo = the before photo)
  let afterName: string | null = null;
  if (input.after && input.fields.mode === "done") {
    const checked = await checkPhoto(input.after);
    if (!checked.ok) {
      await removePhotos(db, [photoName]);
      return fail(checked.error, 400);
    }
    const up = await uploadPhoto(db, checked.bytes);
    if (!up.ok) {
      await removePhotos(db, [photoName]);
      return fail(up.error, 500);
    }
    afterName = up.name;
  }

  const { data, error } = await db
    .from("graffiti_incidents")
    .insert({
      ...made.row,
      ...(input.fields.mode === "report" || (input.fields.mode !== "start" && input.fields.mode !== "done")
        ? { report_photo: photoName }
        : { before_photo: photoName, ...(afterName ? { after_photo: afterName } : {}) }),
      reported_by_name: who.name,
      // starting a job yourself means you have taken it
      ...(made.row.status === "in_progress" ? { claimed_by: who.userId, claimed_by_name: who.name } : {}),
      // logged as already finished: the person logging it did it
      ...(made.row.status === "removed" ? { removed_by_name: who.name } : {}),
      created_by: who.userId,
      ...(clientKey ? { client_key: clientKey } : {}),
    })
    .select(INCIDENT_COLS)
    .single();
  if (error || !data) {
    await removePhotos(db, [photoName, afterName]);
    // two copies of the same offline save arrived at once: the other one won, return it
    if (error?.code === "23505" && clientKey) {
      const won = await already();
      if (won) return won;
    }
    return fail(error?.message ?? "Could not save the incident.", 500);
  }
  return NextResponse.json({ incident: toIncident(data as unknown as Record<string, unknown>, who.userId) }, { status: 201 });
}
