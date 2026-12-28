import { Fail, Ok, csvSafe } from "@/lib/graffiti";
import { Period, Sidewalk, inPeriod, periodOf, sectionsText, sortForReport } from "@/lib/sidewalks";

// Pure invoicing logic for delinquent sidewalks: a price per square foot, plus a mobilization fee for each property
// where the owner asked the crew to leave. Shared by the API, the invoice page and the tests.

/** What an asked-to-leave property bills: the fee plus whatever was cleared, or the fee alone. */
export type LeaveMode = "plus" | "only";

/** Saved as "sidewalks.<key>" rows in graffiti_settings. Prices are dollars; "" = not set yet. */
export type SidewalkPrices = { price_sqft: string; mob_fee: string; leave_mode: LeaveMode; bill_to: string; po_number: string };
export const PRICE_DEFAULTS: SidewalkPrices = { price_sqft: "", mob_fee: "", leave_mode: "plus", bill_to: "", po_number: "" };
export const PRICE_KEYS = Object.keys(PRICE_DEFAULTS) as (keyof SidewalkPrices)[];
export const priceKey = (k: keyof SidewalkPrices) => `sidewalks.${k}`;

export function mergePrices(rows: { k: string; v: string | null }[]): SidewalkPrices {
  const get = (k: keyof SidewalkPrices) => rows.find((r) => r.k === priceKey(k))?.v ?? "";
  return { price_sqft: get("price_sqft"), mob_fee: get("mob_fee"), leave_mode: get("leave_mode") === "only" ? "only" : "plus", bill_to: get("bill_to"), po_number: get("po_number") };
}

/** "$0.35" -> "0.35". Blank stays blank (not set). */
function dollars(raw: unknown, decimals: number, max: number): string | null {
  const s = String(raw ?? "").trim().replace(/[$,\s]/g, "");
  if (s === "") return "";
  if (!new RegExp(`^(\\d+(\\.\\d{1,${decimals}})?|\\.\\d{1,${decimals}})$`).test(s) || Number(s) > max) return null;
  return String(Number(s));
}

/** Checks the prices form. A bad number is an error, never quietly dropped. */
export function checkPrices(input: Record<string, unknown>): Ok<{ prices: SidewalkPrices }> | Fail {
  const price = dollars(input.price_sqft, 4, 1000);
  if (price === null) return { ok: false, error: "Price per square foot must be a dollar amount, like 0.35." };
  const fee = dollars(input.mob_fee, 2, 100_000);
  if (fee === null) return { ok: false, error: "The mobilization fee must be a dollar amount, like 75 or 75.50." };
  const text = (v: unknown, max: number) => String(v ?? "").trim().slice(0, max);
  return {
    ok: true,
    prices: { price_sqft: price, mob_fee: fee, leave_mode: input.leave_mode === "only" ? "only" : "plus", bill_to: text(input.bill_to, 400), po_number: text(input.po_number, 80) },
  };
}

export type InvoiceLine = {
  id: number;
  date: string;
  address: string;
  sqft: number;
  measurements: string;
  asked: boolean;
  notes: string;
  /** Square feet x price. */
  workCents: number;
  /** The mobilization fee, or 0. */
  feeCents: number;
  cents: number;
};

export function buildLine(r: Sidewalk, p: SidewalkPrices): InvoiceLine {
  const sqft = r.sqft ?? 0;
  const asked = r.asked_to_leave === true;
  // whole ten-thousandths of a dollar, so 0.35 x 1,230 can't drift
  const e4 = Math.round(Number(p.price_sqft || 0) * 10_000);
  const workCents = asked && p.leave_mode === "only" ? 0 : Math.round((sqft * e4) / 100);
  const feeCents = asked ? Math.round(Number(p.mob_fee || 0) * 100) : 0;
  return { id: r.id, date: r.work_date, address: r.address, sqft, measurements: sectionsText(r.sections), asked, notes: r.notes ?? "", workCents, feeCents, cents: workCents + feeCents };
}

/** Finished properties in the period that are on no sent invoice yet, oldest first. */
export function openLines(rows: Sidewalk[], period: Period, billed: Set<number>, p: SidewalkPrices): InvoiceLine[] {
  return sortForReport(rows.filter((r) => r.status === "done" && inPeriod(r.work_date, period) && !billed.has(r.id))).map((r) => buildLine(r, p));
}

export function sumLines(lines: InvoiceLine[]) {
  return {
    properties: lines.length,
    /** Square feet actually charged for. */
    sqft: lines.reduce((n, l) => n + (l.workCents > 0 ? l.sqft : 0), 0),
    workCents: lines.reduce((n, l) => n + l.workCents, 0),
    fees: lines.filter((l) => l.asked).length,
    feeCents: lines.reduce((n, l) => n + l.feeCents, 0),
    cents: lines.reduce((n, l) => n + l.cents, 0),
  };
}

/** What still has to be set before these lines can be invoiced, or null. */
export function priceProblem(lines: InvoiceLine[], p: SidewalkPrices): string | null {
  if (p.price_sqft === "" && lines.some((l) => l.sqft > 0 && !(l.asked && p.leave_mode === "only"))) return "Set the price per square foot first.";
  if (p.mob_fee === "" && lines.some((l) => l.asked)) return "Set the mobilization fee first (a property on this invoice was asked to leave).";
  return null;
}

/** Half-months, other than the one on screen, with finished properties on no invoice. Oldest first. */
export function otherOpenPeriods(rows: Sidewalk[], shown: Period, billed: Set<number>): { period: Period; count: number }[] {
  const out = new Map<string, { period: Period; count: number }>();
  for (const r of rows) {
    if (r.status !== "done" || billed.has(r.id) || inPeriod(r.work_date, shown)) continue;
    const period = periodOf(r.work_date);
    const had = out.get(period.from);
    out.set(period.from, { period, count: (had?.count ?? 0) + 1 });
  }
  return Array.from(out.values()).sort((a, b) => a.period.from.localeCompare(b.period.from));
}

/** INV-20261216-20261231-SW, then -2, -3... when that number is taken. */
export function sidewalkInvoiceNo(p: Period, taken: string[]): string {
  const base = `INV-${p.from.replace(/-/g, "")}-${p.to.replace(/-/g, "")}-SW`;
  let no = base;
  for (let n = 2; taken.includes(no); n++) no = `${base}-${n}`;
  return no;
}

/** An invoice already sent. Its lines and prices are kept exactly as they were sent. */
export type SentSidewalkInvoice = {
  id: number;
  invoice_no: string;
  invoice_date: string;
  invoiced_at: string;
  date_from: string;
  date_to: string;
  total_cents: number;
  job_ids: number[];
  prices: SidewalkPrices;
  lines: InvoiceLine[];
};

const cell = (v: string | number) => {
  const s = String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const usd = (c: number) => (c / 100).toFixed(2);

export function buildInvoiceCsv(lines: InvoiceLine[], p: SidewalkPrices, invoiceNo: string): string {
  const t = sumLines(lines);
  const rows: (string | number)[][] = [
    ["Invoice", "Date of removal", "Address", "Square feet", "Measurements", "Price per sq ft", "Sidewalk amount", "Asked to leave", "Mobilization fee", "Amount", "Notes"],
    ...lines.map((l) => [csvSafe(invoiceNo), l.date, csvSafe(l.address), l.sqft, l.measurements, p.price_sqft, usd(l.workCents), l.asked ? "Yes" : "No", usd(l.feeCents), usd(l.cents), csvSafe(l.notes)]),
    ["TOTAL", "", "", t.sqft, "", "", usd(t.workCents), t.fees, usd(t.feeCents), usd(t.cents), ""],
  ];
  return "\ufeff" + rows.map((r) => r.map(cell).join(",")).join("\r\n") + "\r\n";
}
