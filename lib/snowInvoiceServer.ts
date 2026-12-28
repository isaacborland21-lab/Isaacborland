import { NextResponse } from "next/server";
import { currentUser } from "@/lib/currentUser";
import { Db, fail } from "@/lib/graffitiServer";
import { Assignments, BillingLineRow, SnowClient, isBillMode, monthOf } from "@/lib/snowInvoice";

// Server-only helpers for snow invoicing. Never import from a client component.

export const CLIENT_COLS = "id, name, bill_to, bill_mode, rate_cents, rate_deep_cents, min_minutes, round_to, notes, active, position";
export const LINE_COLS =
  "id, source, location_id, place_id, route_id, route_name, place_name, address, snow_type, started_at, done_at, done_by_name, description, client_id, amount_cents, deep, excluded, invoice_id, billed_cents, billed_client_id";
export const INVOICE_COLS = "id, client_id, client_name, month, invoice_no, invoice_date, invoiced_at, pushes, total_cents, line_ids";

export type SnowInvoice = {
  id: number;
  client_id: number | null;
  client_name: string;
  month: string;
  invoice_no: string;
  invoice_date: string;
  invoiced_at: string;
  pushes: number;
  total_cents: number;
  line_ids: number[];
};

/** Prices and client billing are for Isaac only. */
export async function requireSnowInvoice(): Promise<{ userId: string; name: string } | NextResponse> {
  const me = await currentUser();
  if (!me) return fail("Not signed in.", 401);
  if (me.meta.owner !== true) return fail("Only Isaac can open snow invoicing.", 403);
  return { userId: me.userId, name: me.name };
}

/** A friendlier message when snow_invoicing.sql hasn't been run yet. */
export function invoiceDbError(message: string): NextResponse {
  if (/snow_(clients|billing_lines|invoices)|client_id|price_cents|price_deep_cents|rate_deep_cents|bill_with_id|bill_once_daily|\bdeep\b/.test(message) && /(does not exist|schema cache|not find)/i.test(message)) {
    return fail("Snow invoicing isn't set up in the database yet. Run supabase/snow_invoicing.sql in the Supabase SQL editor.", 500);
  }
  return fail(message, 500);
}

const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));

export function toClient(r: Record<string, unknown>): SnowClient {
  return {
    id: Number(r.id),
    name: String(r.name ?? ""),
    bill_to: (r.bill_to as string | null) ?? null,
    bill_mode: isBillMode(r.bill_mode) ? r.bill_mode : "per_push",
    rate_cents: Number(r.rate_cents ?? 0),
    rate_deep_cents: num(r.rate_deep_cents),
    min_minutes: Number(r.min_minutes ?? 0),
    round_to: Number(r.round_to ?? 1),
    notes: (r.notes as string | null) ?? null,
    active: r.active !== false,
    position: Number(r.position ?? 0),
  };
}

export function toLine(r: Record<string, unknown>): BillingLineRow {
  return {
    id: Number(r.id),
    source: r.source === "manual" ? "manual" : "push",
    location_id: num(r.location_id),
    place_id: num(r.place_id),
    route_id: num(r.route_id),
    route_name: (r.route_name as string | null) ?? null,
    place_name: (r.place_name as string | null) ?? null,
    address: (r.address as string | null) ?? null,
    snow_type: (r.snow_type as string | null) ?? null,
    started_at: (r.started_at as string | null) ?? null,
    done_at: String(r.done_at),
    done_by_name: (r.done_by_name as string | null) ?? null,
    description: (r.description as string | null) ?? null,
    client_id: num(r.client_id),
    amount_cents: num(r.amount_cents),
    deep: r.deep === true ? true : r.deep === false ? false : null,
    excluded: r.excluded === true,
    invoice_id: num(r.invoice_id),
    billed_cents: num(r.billed_cents),
    billed_client_id: num(r.billed_client_id),
  };
}

export function toInvoice(r: Record<string, unknown>): SnowInvoice {
  return {
    id: Number(r.id),
    client_id: num(r.client_id),
    client_name: String(r.client_name ?? ""),
    month: String(r.month),
    invoice_no: String(r.invoice_no),
    invoice_date: String(r.invoice_date),
    invoiced_at: String(r.invoiced_at),
    pushes: Number(r.pushes ?? 0),
    total_cents: Number(r.total_cents ?? 0),
    line_ids: Array.isArray(r.line_ids) ? (r.line_ids as unknown[]).map(Number) : [],
  };
}

export async function loadClients(db: Db): Promise<SnowClient[]> {
  const res = await db.from("snow_clients").select(CLIENT_COLS).order("position", { ascending: true }).order("id", { ascending: true });
  if (res.error) throw new Error(res.error.message);
  return (res.data ?? []).map((r) => toClient(r as Record<string, unknown>));
}

/** Each spot's client, per-push prices, and which spots bill together. */
export async function loadAssignments(db: Db): Promise<Assignments> {
  const res = await db.from("snow_dispatch_places").select("id, name, address, client_id, price_cents, price_deep_cents, bill_with_id, bill_once_daily");
  if (res.error) throw new Error(res.error.message);
  const placeClient = new Map<number, number | null>();
  const placePrice = new Map<number, number | null>();
  const placeDeepPrice = new Map<number, number | null>();
  for (const row of res.data ?? []) {
    const r = row as Record<string, unknown>;
    placeClient.set(Number(r.id), num(r.client_id));
    placePrice.set(Number(r.id), num(r.price_cents));
    placeDeepPrice.set(Number(r.id), num(r.price_deep_cents));
  }
  const rows = (res.data ?? []) as Record<string, unknown>[];
  const byId = new Map(rows.map((r) => [Number(r.id), r]));
  const placeGroup: Assignments["placeGroup"] = new Map();
  for (const r of rows) {
    const main = r.bill_with_id === null ? undefined : byId.get(Number(r.bill_with_id));
    if (!main) continue;
    const g = { id: Number(main.id), name: String(main.name ?? ""), address: (main.address as string | null) ?? null };
    placeGroup.set(g.id, g);
    placeGroup.set(Number(r.id), g);
  }
  // a "bill once a day" spot is a group of one: two crews finishing it the same day is still one charge
  for (const r of rows) {
    const id = Number(r.id);
    if (r.bill_once_daily !== true || placeGroup.has(id)) continue;
    placeGroup.set(id, { id, name: String(r.name ?? ""), address: (r.address as string | null) ?? null });
  }
  return { placeClient, placePrice, placeDeepPrice, placeGroup };
}

/** Lines whose finish falls in `month` (in `tz`). Reads a day either side in UTC, then filters exactly. */
export async function loadMonthLines(db: Db, month: string, tz: string): Promise<BillingLineRow[]> {
  const [y, m] = month.split("-").map(Number);
  const from = new Date(Date.UTC(y, m - 1, 1) - 86_400_000).toISOString();
  const to = new Date(Date.UTC(y, m, 1) + 86_400_000).toISOString();
  const res = await db.from("snow_billing_lines").select(LINE_COLS).gte("done_at", from).lt("done_at", to).order("done_at", { ascending: true }).limit(5000);
  if (res.error) throw new Error(res.error.message);
  return (res.data ?? []).map((r) => toLine(r as Record<string, unknown>)).filter((l) => monthOf(l.done_at, tz) === month);
}

export async function loadInvoices(db: Db): Promise<SnowInvoice[]> {
  const res = await db.from("snow_invoices").select(INVOICE_COLS).order("invoiced_at", { ascending: true });
  if (res.error) throw new Error(res.error.message);
  return (res.data ?? []).map((r) => toInvoice(r as Record<string, unknown>));
}

/** Months (YYYY-MM) that have lines not on any sent invoice, newest first. */
export async function openMonths(db: Db, tz: string): Promise<string[]> {
  const res = await db.from("snow_billing_lines").select("done_at").is("invoice_id", null).eq("excluded", false).limit(5000);
  if (res.error) return [];
  const set = new Set((res.data ?? []).map((r) => monthOf(String((r as Record<string, unknown>).done_at), tz)));
  return Array.from(set).sort().reverse();
}

// ---------- the automatic part: a finished push becomes a billing line ----------

type Spot = {
  id: number;
  place_id: number;
  route_id: number;
  name: string;
  address: string | null;
  started_at: string | null;
  done_at: string | null;
  done_by_name: string | null;
};

/**
 * Called after every status tap on a spot. Finish adds one billing line for that push. Reopen (the crew
 * undoing a Finish) takes back the line for the finish it undid, unless that line is already on a sent
 * invoice. Start and single-spot Reset change nothing here: the push already happened, and Reset is how a
 * spot is cleared for the next storm. A failure here never blocks the crew's tap; it is logged.
 */
export async function recordPush(
  db: Db,
  action: string,
  before: Spot,
  after: Spot,
  routeName: string | null,
  snowType: string | null,
): Promise<void> {
  try {
    if (action === "finish" && after.done_at) {
      const res = await db.from("snow_billing_lines").insert({
        source: "push",
        location_id: after.id,
        place_id: after.place_id,
        route_id: after.route_id,
        route_name: routeName,
        place_name: after.name,
        address: after.address,
        snow_type: snowType,
        started_at: after.started_at,
        done_at: after.done_at,
        done_by_name: after.done_by_name,
      });
      if (res.error) console.error(`snow_billing_lines insert failed: ${res.error.message}`);
    } else if (action === "reopen" && before.done_at) {
      const res = await db
        .from("snow_billing_lines")
        .delete()
        .eq("location_id", before.id)
        .eq("done_at", before.done_at)
        .eq("source", "push")
        .is("invoice_id", null);
      if (res.error) console.error(`snow_billing_lines reopen failed: ${res.error.message}`);
    }
  } catch (e) {
    console.error(`snow_billing_lines failed: ${(e as Error).message}`);
  }
}
