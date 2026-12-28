// Pure logic for snow invoicing (no database, no Next.js), shared by the API and the invoicing page.
//
// Every finished snow push becomes a billing line. Which client it goes to is worked out live, so you can
// assign or change clients after the snow has been pushed and this month's lines follow:
//   1. a client picked by hand on that one line, else
//   2. the spot's client (set on the place, so a spot on two routes bills one way; one route can hold spots
//      for several clients), else
//   3. nobody yet ("No client yet" on the page).
// The amount works the same way: a fixed amount typed on the line, else the spot's per-push price, else the
// client's rate (per push, or per hour with a minimum and rounding). Every push starts as under 4"; one
// marked 4"+ on the invoice (by itself or with its whole day) uses the 4"+ price of the spot or client instead, when one is set. Once a line is on a sent invoice, its
// client and amount are frozen and it can't be changed until that invoice is undone.

//
// Linked spots: a spot can bill together with another one (the main spot). However many of them get finished,
// by whichever crew, the group bills once per day, at the main spot's client and price. The first finish of the
// day carries the charge; the others stay on the page as "covered" at $0. See priceLines.

export const BILL_MODES = ["per_push", "hourly"] as const;
export type BillMode = (typeof BILL_MODES)[number];
export const BILL_MODE_LABEL: Record<BillMode, string> = { per_push: "Per push", hourly: "Per hour" };
export const isBillMode = (v: unknown): v is BillMode => typeof v === "string" && (BILL_MODES as readonly string[]).includes(v);
export const ROUND_CHOICES = [1, 5, 10, 15, 30, 60];
export const MAX_CLIENTS = 50;
export const NO_CLIENT = "none" as const;

export type SnowClient = {
  id: number;
  name: string;
  bill_to: string | null;
  bill_mode: BillMode;
  rate_cents: number;
  /** 4"+ storms: per push, or per hour; null = same as rate_cents */
  rate_deep_cents: number | null;
  min_minutes: number;
  round_to: number;
  notes: string | null;
  active: boolean;
  position: number;
};

/** One line as stored (snow_billing_lines). */
export type BillingLineRow = {
  id: number;
  source: "push" | "manual";
  location_id: number | null;
  place_id: number | null;
  route_id: number | null;
  route_name: string | null;
  place_name: string | null;
  address: string | null;
  snow_type: string | null;
  started_at: string | null;
  done_at: string;
  done_by_name: string | null;
  description: string | null;
  client_id: number | null;
  amount_cents: number | null;
  /** 4"+ push: only true when marked by hand; null or false = under 4" */
  deep: boolean | null;
  excluded: boolean;
  invoice_id: number | null;
  billed_cents: number | null;
  billed_client_id: number | null;
};

/** Where each spot bills to right now, and its own per-push price. */
export type Assignments = {
  placeClient: Map<number, number | null>;
  placePrice: Map<number, number | null>;
  placeDeepPrice: Map<number, number | null>;
  /** linked spots only: every spot in a group (the main one too) -> the main spot */
  placeGroup: Map<number, { id: number; name: string; address: string | null }>;
};

/**
 * Was this push a 4"+ storm? Only when marked by hand. The board's storm type (snow_type) is ignored on purpose:
 * its picker is hidden, so it can sit on 4"+ for weeks and would overbill every push.
 */
export const isDeep = (l: { deep: boolean | null }) => l.deep === true;

/** A line with its client and amount worked out. */
export type PricedLine = BillingLineRow & {
  /** the client it bills to (frozen once invoiced); null = no client yet */
  bill_client_id: number | null;
  /** where that client came from, for the page */
  client_from: "line" | "spot" | "invoice" | null;
  minutes: number | null;
  billed_minutes: number | null;
  min_applied: boolean;
  /** 4"+ push */
  is_deep: boolean;
  /** set when this push is already paid for by another push of its linked group that day: the main spot's name */
  covered_by: string | null;
  cents: number;
  /** why the amount may be wrong (no rate, no start time ...) */
  warn: string | null;
};

export function pushMinutes(started: string | null, done: string): number | null {
  if (!started) return null;
  const m = Math.round((Date.parse(done) - Date.parse(started)) / 60000);
  return Number.isFinite(m) && m >= 0 && m <= 1440 ? m : null;
}

/** Billed minutes for hourly work: at least the minimum, then rounded UP to the nearest `round` minutes. */
export function billedMinutes(actual: number | null, minMin: number, round: number): { billed: number; minApplied: boolean } {
  const base = actual ?? 0;
  const atLeast = Math.max(base, minMin);
  const r = Math.max(1, round);
  const billed = Math.ceil(atLeast / r) * r;
  return { billed, minApplied: minMin > 0 && base < minMin };
}

export function priceLine(line: BillingLineRow, a: Assignments, clients: Map<number, SnowClient>): PricedLine {
  const minutes = pushMinutes(line.started_at, line.done_at);
  if (line.invoice_id !== null) {
    return {
      ...line,
      bill_client_id: line.billed_client_id,
      client_from: "invoice",
      minutes,
      billed_minutes: null,
      min_applied: false,
      is_deep: isDeep(line),
      covered_by: null,
      cents: line.billed_cents ?? 0,
      warn: null,
    };
  }
  let clientId: number | null = null;
  let from: PricedLine["client_from"] = null;
  if (line.client_id !== null && clients.has(line.client_id)) {
    clientId = line.client_id;
    from = "line";
  } else if (line.place_id !== null && (a.placeClient.get(line.place_id) ?? null) !== null && clients.has(a.placeClient.get(line.place_id)!)) {
    clientId = a.placeClient.get(line.place_id)!;
    from = "spot";
  }
  const client = clientId !== null ? clients.get(clientId)! : null;

  let cents = 0;
  let billed: number | null = null;
  let minApplied = false;
  let warn: string | null = null;
  const deep = isDeep(line);
  const spotPrice = line.place_id !== null ? a.placePrice.get(line.place_id) ?? null : null;
  const spotDeep = line.place_id !== null ? a.placeDeepPrice.get(line.place_id) ?? null : null;
  const clientRate = client ? (deep && client.rate_deep_cents !== null ? client.rate_deep_cents : client.rate_cents) : 0;
  if (line.excluded) {
    cents = 0;
  } else if (line.amount_cents !== null) {
    cents = line.amount_cents;
  } else if (deep && spotDeep !== null) {
    cents = spotDeep;
  } else if (deep && client && client.bill_mode === "per_push" && client.rate_deep_cents !== null) {
    cents = client.rate_deep_cents;
  } else if (spotPrice !== null) {
    cents = spotPrice;
    if (deep) warn = 'No 4"+ price for this spot, used the regular price';
  } else if (!client) {
    warn = "No client yet";
  } else if (client.bill_mode === "per_push") {
    cents = clientRate;
    if (clientRate <= 0) warn = "No rate set";
    else if (deep && client.rate_deep_cents === null) warn = 'No 4"+ price, used the regular price';
  } else {
    const b = billedMinutes(minutes, client.min_minutes, client.round_to);
    billed = b.billed;
    minApplied = b.minApplied;
    cents = Math.round((b.billed * clientRate) / 60);
    if (clientRate <= 0) warn = "No rate set";
    else if (minutes === null) warn = "No start time, billed the minimum";
  }
  return { ...line, bill_client_id: clientId, client_from: from, minutes, billed_minutes: billed, min_applied: minApplied, is_deep: deep, covered_by: null, cents, warn };
}

/**
 * Price a month of lines, billing each group of linked spots once per day. The push that carries the charge is one
 * already on a sent invoice if there is one, else the first finish that isn't "no charge". It shows as the main
 * spot, at the main spot's client and price. The rest are covered ($0), except a line with an amount typed on it,
 * which always bills (a real second visit).
 */
export function priceLines(lines: BillingLineRow[], a: Assignments, clients: Map<number, SnowClient>, tz: string): PricedLine[] {
  const keyOf = (l: BillingLineRow): string | null => {
    const g = l.place_id !== null ? a.placeGroup.get(l.place_id) : undefined;
    return g ? `${g.id} ${dayOf(l.done_at, tz)}` : null;
  };
  const beats = (x: BillingLineRow, y: BillingLineRow): boolean => {
    const sent = (l: BillingLineRow) => l.invoice_id !== null && (l.billed_cents ?? 0) > 0;
    if (sent(x) !== sent(y)) return sent(x);
    const dx = Date.parse(x.done_at);
    const dy = Date.parse(y.done_at);
    return dx !== dy ? dx < dy : x.id < y.id;
  };
  const payer = new Map<string, BillingLineRow>();
  for (const l of lines) {
    const k = keyOf(l);
    if (k === null || l.excluded) continue;
    const cur = payer.get(k);
    if (!cur || beats(l, cur)) payer.set(k, l);
  }
  const asMain = (l: BillingLineRow): PricedLine => {
    const g = a.placeGroup.get(l.place_id!)!;
    return { ...priceLine({ ...l, place_id: g.id, place_name: g.name, address: g.address }, a, clients), place_id: l.place_id };
  };
  return lines.map((l) => {
    const k = keyOf(l);
    if (k === null) return priceLine(l, a, clients);
    const pay = payer.get(k);
    if (!pay || pay.id === l.id || l.excluded) return asMain(l);
    if (l.invoice_id !== null ? (l.billed_cents ?? 0) > 0 : l.amount_cents !== null) return asMain(l);
    const main = asMain(pay);
    return {
      ...priceLine(l, a, clients),
      // follows the push that pays for it, so the two are always on the same client's page
      bill_client_id: l.invoice_id !== null ? l.billed_client_id : main.bill_client_id,
      covered_by: a.placeGroup.get(l.place_id!)!.name,
      billed_minutes: null,
      min_applied: false,
      cents: 0,
      warn: null,
    };
  });
}

/** On the invoice the client sees: not "no charge", and not covered by a linked spot. */
export const isBilled = (l: Pick<PricedLine, "excluded" | "covered_by">): boolean => !l.excluded && l.covered_by === null;

// ---------- months (in the business's time zone) ----------

export function monthOf(iso: string, tz: string): string {
  const d = new Date(iso);
  const p = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit" }).formatToParts(d);
  const y = p.find((x) => x.type === "year")?.value ?? "0000";
  const m = p.find((x) => x.type === "month")?.value ?? "01";
  return `${y}-${m}`;
}

export function dayOf(iso: string, tz: string): string {
  return new Date(iso).toLocaleDateString("en-CA", { timeZone: tz });
}

export function clockOf(iso: string | null, tz: string): string {
  if (!iso) return "";
  return new Date(iso).toLocaleTimeString("en-US", { timeZone: tz, hour: "numeric", minute: "2-digit" });
}

/** SNOW-202612-ACME (then -2, -3 ... when taken). */
export function snowInvoiceNo(month: string, clientName: string, taken: string[]): string {
  const slug = clientName.toUpperCase().replace(/[^A-Z0-9]+/g, "").slice(0, 8) || "CLIENT";
  const base = `SNOW-${month.replace("-", "")}-${slug}`;
  let no = base;
  let n = 1;
  while (taken.includes(no)) no = `${base}-${++n}`;
  return no;
}

export const dollarsToCents = (v: unknown): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(String(v).replace(/[$,\s]/g, ""));
  if (!Number.isFinite(n) || n < 0 || n > 1_000_000) return null;
  return Math.round(n * 100);
};

export const fmtMoney = (cents: number) => new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(cents / 100);

// ---------- CSV (one client, one month) ----------

function csvSafe(v: string | null | undefined): string {
  const s = v ?? "";
  return s !== "" && "=+-@\t\r".includes(s[0]) ? `'${s}` : s;
}
function csvCell(v: string | number | null | undefined): string {
  const s = v === null || v === undefined ? "" : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function buildSnowCsv(
  lines: PricedLine[],
  o: { invoiceNo: string; clientName: string; month: string; tz: string; client: SnowClient | null },
): string {
  const head = ["Invoice", "Client", "Line #", "Date", "Spot", "Address", "Route", "Storm", "Done by", "Started", "Finished", "Minutes", "Billed minutes", "Amount", "Note"];
  const rows: (string | number | null)[][] = [head];
  let total = 0;
  let pushes = 0;
  for (const l of lines) {
    if (!isBilled(l)) continue;
    pushes++;
    total += l.cents;
    rows.push([
      o.invoiceNo,
      csvSafe(o.clientName),
      l.id,
      dayOf(l.done_at, o.tz),
      csvSafe(l.place_name),
      csvSafe(l.address),
      csvSafe(l.route_name),
      l.is_deep ? '4"+' : 'Under 4"',
      csvSafe(l.done_by_name),
      clockOf(l.started_at, o.tz),
      clockOf(l.done_at, o.tz),
      l.minutes,
      l.billed_minutes,
      (l.cents / 100).toFixed(2),
      csvSafe(l.description),
    ]);
  }
  rows.push([]);
  rows.push(["TOTAL", "", `${pushes} pushes`, "", "", "", "", "", "", "", "", "", "", (total / 100).toFixed(2), ""]);
  return "\ufeff" + rows.map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
}
