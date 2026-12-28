import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import { Db, fail, fetchAll, isResponse, loadSettings } from "@/lib/graffitiServer";
import { clean, isDate, localDate } from "@/lib/graffiti";
import { Period, Sidewalk, inPeriod, periodOf } from "@/lib/sidewalks";
import { SIDEWALK_COLS, dbError, noStore, requireSidewalks, toSidewalk } from "@/lib/sidewalksServer";
import {
  PRICE_KEYS,
  SentSidewalkInvoice,
  checkPrices,
  mergePrices,
  openLines,
  otherOpenPeriods,
  priceKey,
  priceProblem,
  sidewalkInvoiceNo,
  sumLines,
} from "@/lib/sidewalkInvoice";

export const dynamic = "force-dynamic";
export const revalidate = 0;
export const fetchCache = "force-no-store";

// The sidewalk invoice shows prices: the owner, or crew with the sidewalks AND invoice switches.
// Changing prices and undoing a sent invoice are owner only.
async function requireInvoice() {
  const who = await requireSidewalks();
  if (isResponse(who)) return who;
  return who.canReport ? who : fail("Not permitted to use the invoice.", 403);
}

const MAX_DAYS = 400;
function periodFrom(from: unknown, to: unknown): Period | null {
  if (!isDate(from) || !isDate(to) || from > to) return null;
  return (Date.parse(to) - Date.parse(from)) / 86_400_000 > MAX_DAYS ? null : { from, to };
}

type Page<T> = PromiseLike<{ data: T[] | null; error: { message: string } | null }>;
type Raw = Record<string, unknown>;

async function loadAll(db: Db, userId: string) {
  const [shared, prices, jobs, invoices] = await Promise.all([
    loadSettings(db),
    db.from("graffiti_settings").select("k, v").like("k", "sidewalks.%"),
    fetchAll<Raw>((a, b) => db.from("sidewalk_jobs").select(SIDEWALK_COLS).eq("status", "done").order("id", { ascending: true }).range(a, b) as unknown as Page<Raw>),
    fetchAll<Raw>((a, b) => db.from("sidewalk_invoices").select("*").order("id", { ascending: true }).range(a, b) as unknown as Page<Raw>),
  ]);
  if (prices.error) throw new Error(prices.error.message);
  const sent = invoices.map((r: Raw) => ({ ...r, id: Number(r.id), job_ids: (r.job_ids as unknown[]).map(Number) })) as unknown as SentSidewalkInvoice[];
  return {
    shared,
    prices: mergePrices((prices.data ?? []) as { k: string; v: string | null }[]),
    rows: jobs.map((r: Raw) => toSidewalk(r, userId)),
    sent,
    billed: new Set(sent.flatMap((i) => i.job_ids)),
  };
}

const problem = (e: unknown) => dbError(e instanceof Error ? e.message : "Could not build the invoice.");

/** GET ?from=YYYY-MM-DD&to=YYYY-MM-DD (default: this half-month) -> everything the invoice page shows. */
export async function GET(request: Request) {
  const who = await requireInvoice();
  if (isResponse(who)) return who;
  const q = new URL(request.url).searchParams;
  try {
    const db = getSupabaseAdmin();
    const { shared, prices, rows, sent, billed } = await loadAll(db, who.userId);
    const today = localDate(new Date().toISOString(), shared.tz);
    const period = q.get("from") === null && q.get("to") === null ? periodOf(today) : periodFrom(q.get("from"), q.get("to"));
    if (!period) return fail("Pick a valid start and end date.", 400);
    const shownSent = sent.filter((i) => i.date_from <= period.to && i.date_to >= period.from);
    const lines = openLines(rows, period, billed, prices);
    const { count, error } = await db.from("sidewalk_jobs").select("id", { count: "exact", head: true }).eq("status", "on_site").gte("work_date", period.from).lte("work_date", period.to);
    if (error) return dbError(error.message);

    // photos always come from the property itself, so a replaced photo shows on an invoice already sent too
    const want = new Set([...lines.map((l) => l.id), ...shownSent.flatMap((i) => i.job_ids)]);
    const photos: Record<number, { before: string | null; after: string | null; more: string[] }> = {};
    rows.forEach((r: Sidewalk) => {
      if (want.has(r.id)) photos[r.id] = { before: r.before_photo, after: r.after_photo, more: r.photos.map((p) => p.name) };
    });
    return NextResponse.json(
      {
        period,
        today,
        tz: shared.tz,
        owner: who.owner,
        business: { name: shared.biz_name, address: shared.biz_address, contact: shared.biz_contact, terms: shared.terms },
        prices,
        lines,
        photos,
        sent: shownSent,
        others: otherOpenPeriods(rows, period, billed),
        onSite: count ?? 0,
        invoiceNo: sidewalkInvoiceNo(period, sent.map((i) => i.invoice_no)),
      },
      { headers: noStore },
    );
  } catch (e) {
    return problem(e);
  }
}

async function readBody(request: Request): Promise<Raw | null> {
  const body: unknown = await request.json().catch(() => null);
  return body !== null && typeof body === "object" && !Array.isArray(body) ? (body as Raw) : null;
}

/**
 * action "mark":   { from, to, ids, total_cents, invoice_no, invoice_date } -> saves a sent invoice for those properties.
 * action "unmark": { id } -> removes a sent invoice, so its properties can be invoiced again (owner only).
 */
export async function POST(request: Request) {
  const who = await requireInvoice();
  if (isResponse(who)) return who;
  const body = await readBody(request);
  if (!body) return fail("Invalid body.", 400);
  const db = getSupabaseAdmin();

  if (body.action === "unmark") {
    if (!who.owner) return fail("Only the owner can undo an invoice.", 403);
    const id = Number(body.id);
    if (!Number.isInteger(id) || id <= 0) return fail("Bad invoice id.", 400);
    const { error } = await db.from("sidewalk_invoices").delete().eq("id", id);
    return error ? dbError(error.message) : NextResponse.json({ ok: true });
  }
  if (body.action !== "mark") return fail("Bad action.", 400);

  const period = periodFrom(body.from, body.to);
  if (!period) return fail("Pick a valid start and end date.", 400);
  if (!isDate(body.invoice_date)) return fail("Pick the invoice date.", 400);
  const ids = new Set((Array.isArray(body.ids) ? body.ids : []).map(Number));
  if (ids.size === 0) return fail("Tick at least one property to invoice.", 400);
  try {
    const { prices, rows, sent, billed } = await loadAll(db, who.userId);
    const lines = openLines(rows, period, billed, prices).filter((l) => ids.has(l.id));
    if (lines.length !== ids.size) return fail("Some of those properties changed or are already invoiced. Reload the page.", 409);
    const unset = priceProblem(lines, prices);
    if (unset) return fail(unset, 400);
    const total = sumLines(lines).cents;
    if (total !== body.total_cents) return fail("The prices or properties changed since this page loaded. Reload it and check the total.", 409);
    const invoiceNo = clean(typeof body.invoice_no === "string" ? body.invoice_no : "", 40) ?? sidewalkInvoiceNo(period, sent.map((i) => i.invoice_no));
    if (sent.some((i) => i.invoice_no === invoiceNo)) return fail(`Invoice number ${invoiceNo} is already used. Pick another.`, 409);

    const { error } = await db.from("sidewalk_invoices").insert({
      invoice_no: invoiceNo,
      invoice_date: body.invoice_date,
      date_from: period.from,
      date_to: period.to,
      total_cents: total,
      job_ids: lines.map((l) => l.id),
      prices,
      lines,
      invoiced_by_name: who.name,
    });
    return error ? dbError(error.message) : NextResponse.json({ ok: true }, { status: 201 });
  } catch (e) {
    return problem(e);
  }
}

/** Save the prices, Bill to and PO number. Owner only. Invoices already sent keep the prices they were sent with. */
export async function PUT(request: Request) {
  const who = await requireInvoice();
  if (isResponse(who)) return who;
  if (!who.owner) return fail("Only the owner can change prices.", 403);
  const body = await readBody(request);
  if (!body) return fail("Invalid body.", 400);
  const checked = checkPrices(body);
  if (!checked.ok) return fail(checked.error, 400);
  const { error } = await getSupabaseAdmin()
    .from("graffiti_settings")
    .upsert(PRICE_KEYS.map((k) => ({ k: priceKey(k), v: checked.prices[k] })), { onConflict: "k" });
  return error ? fail(error.message, 500) : NextResponse.json({ prices: checked.prices });
}
