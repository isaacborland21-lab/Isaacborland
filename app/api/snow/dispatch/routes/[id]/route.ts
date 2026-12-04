import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import { Db, fail, isResponse } from "@/lib/graffitiServer";
import { ROUTE_ID_RE } from "@/lib/snow";
import { loadRoutes } from "@/lib/snowServer";
import {
  Crew,
  MAX_LOCATIONS_PER_ROUTE,
  cleanAddress,
  cleanLocName,
  cleanNotes,
  cleanPage,
  cleanPin,
  cleanRouteName,
  matchPageFor,
  matchPages,
  parseImportList,
} from "@/lib/snowDispatch";
import { LOC_COLS, ROUTE_COLS, dbError, noStore, requireDispatch, toLocation, toRoute } from "@/lib/snowDispatchServer";

export const dynamic = "force-dynamic";

type Ctx = { params: { id: string } };
const routeId = (s: string) => (/^\d+$/.test(s) ? Number(s) : null);

/** Owner: rename / reorder a route, link or unlink its PDF, assign the whole route, or balance it across crew. */
export async function PUT(request: Request, { params }: Ctx) {
  const who = await requireDispatch(true);
  if (isResponse(who)) return who;
  const id = routeId(params.id);
  if (id === null) return fail("Route not found.", 404);

  let body: {
    name?: unknown;
    pdf_route_id?: unknown;
    position?: unknown;
    assign?: unknown; // Clerk user id, or null to unassign the whole route
    assign_name?: unknown;
    balance?: unknown; // Crew[] to round-robin the route across
  };
  try {
    body = await request.json();
  } catch {
    return fail("Invalid request.", 400);
  }

  const db = getSupabaseAdmin();
  const has = (k: string) => Object.prototype.hasOwnProperty.call(body, k);

  const patch: Record<string, unknown> = {};
  if (has("name")) {
    const n = cleanRouteName(body.name);
    if (!n.ok) return fail(n.error, 400);
    patch.name = n.name;
  }
  if (has("pdf_route_id")) patch.pdf_route_id = typeof body.pdf_route_id === "string" && ROUTE_ID_RE.test(body.pdf_route_id) ? body.pdf_route_id : null;
  if (has("position") && Number.isFinite(Number(body.position))) patch.position = Math.max(0, Math.round(Number(body.position)));
  if (Object.keys(patch).length) {
    patch.updated_at = new Date().toISOString();
    const up = await db.from("snow_dispatch_routes").update(patch).eq("id", id).select(ROUTE_COLS).single();
    if (up.error) return dbError(up.error.message);
    if (!up.data) return fail("Route not found.", 404);
  }

  // When a map is linked, fill each location's PDF page from the map's stops by name. Only pages still
  // unset are filled, so a page the owner typed by hand (e.g. for an image-only map) is never clobbered.
  if (has("pdf_route_id") && typeof patch.pdf_route_id === "string") {
    const pdfRoute = (await loadRoutes(db)).find((r) => r.id === patch.pdf_route_id);
    if (pdfRoute) {
      const locs = await db.from("snow_dispatch_locations").select("id, name, pdf_page").eq("route_id", id);
      if (locs.error) return dbError(locs.error.message);
      const now = new Date().toISOString();
      for (const l of locs.data ?? []) {
        if (l.pdf_page !== null && l.pdf_page !== undefined) continue;
        const page = matchPageFor(String(l.name), pdfRoute.stops);
        if (page !== null) {
          const up = await db.from("snow_dispatch_locations").update({ pdf_page: page, updated_at: now }).eq("id", l.id);
          if (up.error) return dbError(up.error.message);
        }
      }
    }
  }

  // assign the whole route to one person (or clear it)
  if (has("assign")) {
    const assignTo = typeof body.assign === "string" && body.assign ? body.assign : null;
    const name = assignTo && typeof body.assign_name === "string" ? body.assign_name.slice(0, 120) : null;
    const up = await db
      .from("snow_dispatch_locations")
      .update({ assigned_to: assignTo, assigned_name: name, updated_at: new Date().toISOString() })
      .eq("route_id", id);
    if (up.error) return dbError(up.error.message);
  }

  // round-robin the route across several crew
  if (has("balance") && Array.isArray(body.balance)) {
    const crew = (body.balance as unknown[]).filter((c): c is Crew => !!c && typeof (c as Crew).id === "string" && typeof (c as Crew).name === "string");
    const err = await balanceRoute(db, id, crew);
    if (err) return dbError(err);
  }

  const [routeRes, locsRes] = await Promise.all([
    db.from("snow_dispatch_routes").select(ROUTE_COLS).eq("id", id).single(),
    db.from("snow_dispatch_locations").select(LOC_COLS).eq("route_id", id).order("position", { ascending: true }).order("id", { ascending: true }),
  ]);
  if (routeRes.error) return dbError(routeRes.error.message);
  return NextResponse.json(
    { route: toRoute(routeRes.data), locations: (locsRes.data ?? []).map((r) => toLocation(r, who.userId)) },
    { headers: noStore },
  );
}

async function balanceRoute(db: Db, routeId: number, crew: Crew[]): Promise<string | null> {
  if (crew.length === 0) return null;
  const locs = await db.from("snow_dispatch_locations").select("id, position").eq("route_id", routeId).order("position", { ascending: true }).order("id", { ascending: true });
  if (locs.error) return locs.error.message;
  const buckets = new Map<number, number[]>(); // crew index -> location ids
  (locs.data ?? []).forEach((l, i) => {
    const k = i % crew.length;
    (buckets.get(k) ?? buckets.set(k, []).get(k)!).push(Number(l.id));
  });
  const now = new Date().toISOString();
  for (const [k, ids] of buckets) {
    const up = await db.from("snow_dispatch_locations").update({ assigned_to: crew[k].id, assigned_name: crew[k].name, updated_at: now }).in("id", ids);
    if (up.error) return up.error.message;
  }
  return null;
}

/** Owner: add locations to a route — from a pasted list (`text`) or a structured array. Fills PDF pages from the linked route when asked. */
export async function POST(request: Request, { params }: Ctx) {
  const who = await requireDispatch(true);
  if (isResponse(who)) return who;
  const id = routeId(params.id);
  if (id === null) return fail("Route not found.", 404);

  let body: { text?: unknown; locations?: unknown; match?: unknown };
  try {
    body = await request.json();
  } catch {
    return fail("Invalid request.", 400);
  }

  const db = getSupabaseAdmin();
  const routeRes = await db.from("snow_dispatch_routes").select(ROUTE_COLS).eq("id", id).single();
  if (routeRes.error) return dbError(routeRes.error.message);
  if (!routeRes.data) return fail("Route not found.", 404);
  const route = toRoute(routeRes.data);

  let incoming: { name: string; pdf_page: number | null; lat?: number | null; lng?: number | null; address?: string | null; notes?: string | null }[] = [];
  if (typeof body.text === "string") {
    const parsed = parseImportList(body.text);
    if (!parsed.ok) return fail(parsed.error, 400);
    incoming = parsed.locations;
  } else if (Array.isArray(body.locations)) {
    for (const raw of body.locations) {
      if (!raw || typeof raw !== "object") continue;
      const o = raw as Record<string, unknown>;
      const n = cleanLocName(o.name);
      if (!n.ok) return fail(n.error, 400);
      const pin = cleanPin(o.lat, o.lng);
      if (!pin.ok) return fail(pin.error, 400);
      incoming.push({ name: n.name, pdf_page: cleanPage(o.pdf_page), lat: pin.lat, lng: pin.lng, address: cleanAddress(o.address), notes: cleanNotes(o.notes) });
    }
  }
  if (incoming.length === 0) return fail("No locations to add.", 400);

  // fill in PDF pages from the linked route's stops where the names match
  if (body.match && route.pdf_route_id) {
    const pdfRoute = (await loadRoutes(db)).find((r) => r.id === route.pdf_route_id);
    if (pdfRoute) incoming = matchPages(incoming, pdfRoute.stops);
  }

  const countRes = await db.from("snow_dispatch_locations").select("position").eq("route_id", id).order("position", { ascending: false }).limit(1);
  if (countRes.error) return dbError(countRes.error.message);
  const existing = await db.from("snow_dispatch_locations").select("id", { count: "exact", head: true }).eq("route_id", id);
  if ((existing.count ?? 0) + incoming.length > MAX_LOCATIONS_PER_ROUTE) return fail(`That would be over ${MAX_LOCATIONS_PER_ROUTE} locations on one route.`, 400);
  let pos = (countRes.data?.[0]?.position ?? -1) + 1;

  const rows = incoming.map((l) => ({ route_id: id, name: l.name, pdf_page: l.pdf_page, lat: l.lat ?? null, lng: l.lng ?? null, address: l.address ?? null, notes: l.notes ?? null, position: pos++ }));
  const ins = await db.from("snow_dispatch_locations").insert(rows).select(LOC_COLS);
  if (ins.error) return dbError(ins.error.message);
  return NextResponse.json({ added: ins.data.length, locations: ins.data.map((r) => toLocation(r, who.userId)) }, { headers: noStore });
}

/** Owner: delete a route and all its locations. */
export async function DELETE(_request: Request, { params }: Ctx) {
  const who = await requireDispatch(true);
  if (isResponse(who)) return who;
  const id = routeId(params.id);
  if (id === null) return fail("Route not found.", 404);
  const db = getSupabaseAdmin();
  const del = await db.from("snow_dispatch_routes").delete().eq("id", id).select("id").single();
  if (del.error) return dbError(del.error.message);
  return NextResponse.json({ ok: true }, { headers: noStore });
}
