"use client";

import { FormEvent, useCallback, useEffect, useState } from "react";
import styles from "../../graffiti/invoice/invoice.module.css";
import { apiJson } from "../../graffiti/clientUtil";
import { fmtLongDate, fmtPlainDate, isDate, money } from "@/lib/graffiti";
import { Period, fmtDay, periodLabel, periodOf, shiftPeriod } from "@/lib/sidewalks";
import { InvoiceLine, LeaveMode, SentSidewalkInvoice, SidewalkPrices, buildInvoiceCsv, priceProblem, sumLines } from "@/lib/sidewalkInvoice";

type Photos = { before: string | null; after: string | null; more: string[] };
type InvoiceData = {
  period: Period;
  today: string;
  tz: string;
  owner: boolean;
  business: { name: string; address: string; contact: string; terms: string };
  prices: SidewalkPrices;
  /** Finished properties in the period that are on no sent invoice yet. */
  lines: InvoiceLine[];
  photos: Record<number, Photos>;
  sent: SentSidewalkInvoice[];
  others: { period: Period; count: number }[];
  onSite: number;
  invoiceNo: string;
};

const API = "/api/sidewalks/invoice";
const errMsg = (e: unknown) => (e instanceof Error ? e.message : "Something went wrong.");
const props = (n: number) => `${n} ${n === 1 ? "property" : "properties"}`;
/** Keeps $0.125 a square foot as it is; whole cents otherwise. */
const unitPrice = (v: string) => `$${Number(v || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 4 })}`;

export default function SidewalkInvoicePage() {
  const [period, setPeriod] = useState<Period | null | undefined>(undefined); // undefined until the address bar is read; null = this half-month
  const [data, setData] = useState<InvoiceData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [flash, setFlash] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [unticked, setUnticked] = useState<Set<number>>(new Set());
  const [viewId, setViewId] = useState<number | null>(null); // a sent invoice being looked at; null = the one being prepared
  const [invNo, setInvNo] = useState("");
  const [invDate, setInvDate] = useState("");
  const [showPhotos, setShowPhotos] = useState(true);
  const [draft, setDraft] = useState<SidewalkPrices | null>(null);

  useEffect(() => {
    document.title = "Sidewalk invoice";
    const q = new URLSearchParams(window.location.search);
    const from = q.get("from");
    const to = q.get("to");
    setPeriod(isDate(from) && isDate(to) && from <= to ? { from, to } : null);
  }, []);

  const load = useCallback(async (p: Period | null) => {
    try {
      const d = await apiJson<InvoiceData>(p ? `${API}?from=${p.from}&to=${p.to}` : API);
      setData(d);
      setError(null);
      setInvNo(d.invoiceNo);
      setInvDate((cur) => cur || d.today);
      setDraft((cur) => cur ?? d.prices);
    } catch (e) {
      setError(errMsg(e));
    }
  }, []);

  useEffect(() => {
    if (period !== undefined) void load(period);
  }, [period, load]);

  function go(p: Period) {
    if (!isDate(p.from) || !isDate(p.to)) return;
    if (p.from > p.to) return setFlash({ ok: false, text: "The start date is after the end date." });
    window.history.replaceState(null, "", `/sidewalks/invoice?from=${p.from}&to=${p.to}`);
    setUnticked(new Set());
    setViewId(null);
    setFlash(null);
    setPeriod(p);
  }

  async function send(method: "POST" | "PUT", body: unknown, okText: string): Promise<boolean> {
    setBusy(true);
    try {
      await apiJson(API, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      setFlash({ ok: true, text: okText });
      if (data) await load(data.period);
      return true;
    } catch (e) {
      setFlash({ ok: false, text: errMsg(e) });
      return false;
    } finally {
      setBusy(false);
    }
  }

  if (!data) {
    return (
      <div className={styles.page}>
        <div className={styles.bar}>
          <div className={`${styles.panel} ${error ? styles.bad : ""}`}>
            {error ?? "Loading..."}
            {error && (
              <p style={{ margin: "8px 0 0" }}>
                <a className={`${styles.btn} ${styles.sec}`} href="/">
                  Back
                </a>
              </p>
            )}
          </div>
        </div>
      </div>
    );
  }

  const p = data.period;
  const viewing = data.sent.find((x) => x.id === viewId) ?? null;
  const all = viewing ? viewing.lines : data.lines;
  const shown = viewing ? all : all.filter((l) => !unticked.has(l.id));
  const prices = viewing ? viewing.prices : data.prices;
  const tot = sumLines(shown);
  const unset = viewing ? null : priceProblem(shown, prices);
  const no = viewing ? viewing.invoice_no : invNo.trim() || data.invoiceNo;
  const date = viewing ? viewing.invoice_date : invDate;
  const label = periodLabel(viewing ? { from: viewing.date_from, to: viewing.date_to } : p);

  async function mark() {
    const early = p.to >= (data?.today ?? "") ? "\n\nThis period isn't over yet. Properties finished later will need another invoice." : "";
    if (!window.confirm(`Mark ${props(shown.length)} as invoiced on ${no} for ${money(tot.cents)}?${early}`)) return;
    const ok = await send("POST", { action: "mark", ...p, ids: shown.map((l) => l.id), total_cents: tot.cents, invoice_no: no, invoice_date: invDate }, `Invoice ${no} saved.`);
    if (ok) setUnticked(new Set());
  }

  function unmark(x: SentSidewalkInvoice) {
    if (!window.confirm(`Remove invoice ${x.invoice_no}? Its ${props(x.lines.length)} go back to "not invoiced". Use this only to fix it and send it again.`)) return;
    setViewId(null);
    void send("POST", { action: "unmark", id: x.id }, `Invoice ${x.invoice_no} removed.`);
  }

  function savePrices(e: FormEvent) {
    e.preventDefault();
    if (draft) void send("PUT", draft, "Prices saved.");
  }

  function download() {
    const url = URL.createObjectURL(new Blob([buildInvoiceCsv(shown, prices, no)], { type: "text/csv;charset=utf-8" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `${no.replace(/[^\w-]+/g, "_")}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  const toggle = (id: number) =>
    setUnticked((cur) => {
      const n = new Set(cur);
      if (!n.delete(id)) n.add(id);
      return n;
    });

  return (
    <div className={styles.page} data-testid="sidewalk-invoice">
      <div className={`${styles.bar} ${styles.noprint}`}>
        <div className={styles.panel}>
          <a className={`${styles.btn} ${styles.sec}`} href="/?tab=sidewalks">
            {"\u2190"} Back to sidewalks
          </a>
          <h2 style={{ margin: "12px 0 10px", fontSize: 18 }}>Sidewalk invoice</h2>
          <div className={styles.ctl} style={{ marginBottom: 10 }}>
            <button type="button" className={`${styles.btn} ${styles.sec}`} aria-label="Previous half-month" onClick={() => go(shiftPeriod(periodOf(p.from), -1))}>
              {"\u2190"}
            </button>
            <b style={{ padding: "10px 4px" }}>{periodLabel(p)}</b>
            <button type="button" className={`${styles.btn} ${styles.sec}`} aria-label="Next half-month" onClick={() => go(shiftPeriod(periodOf(p.from), 1))}>
              {"\u2192"}
            </button>
          </div>
          <div className={styles.ctl}>
            <div>
              <label htmlFor="si-from">From</label>
              <input id="si-from" type="date" value={p.from} max={p.to} onChange={(e) => go({ ...p, from: e.target.value })} />
            </div>
            <div>
              <label htmlFor="si-to">To (included)</label>
              <input id="si-to" type="date" value={p.to} min={p.from} onChange={(e) => go({ ...p, to: e.target.value })} />
            </div>
            <div style={{ width: 240 }}>
              <label htmlFor="si-no">Invoice #</label>
              <input id="si-no" type="text" maxLength={40} value={viewing ? no : invNo} disabled={!!viewing} onChange={(e) => setInvNo(e.target.value)} />
            </div>
            <div>
              <label htmlFor="si-date">Invoice date</label>
              <input id="si-date" type="date" value={date} disabled={!!viewing} onChange={(e) => setInvDate(e.target.value)} />
            </div>
          </div>
          <div className={styles.ctl} style={{ marginTop: 10, alignItems: "center" }}>
            <button type="button" className={styles.btn} disabled={shown.length === 0 || unset !== null} onClick={() => window.print()}>
              Print / Save as PDF
            </button>
            <button type="button" className={`${styles.btn} ${styles.sec}`} disabled={shown.length === 0 || unset !== null} onClick={download}>
              Download CSV
            </button>
            <label style={{ display: "flex", gap: 6, alignItems: "center", fontSize: 14, color: "var(--ink)" }}>
              <input type="checkbox" checked={showPhotos} onChange={(e) => setShowPhotos(e.target.checked)} /> Include photos
            </label>
          </div>
        </div>

        {(flash || error) && (
          <div className={`${styles.panel} ${flash?.ok && !error ? styles.ok : styles.bad}`} role="status">
            {error ?? flash?.text}
          </div>
        )}

        {unset && (
          <div className={`${styles.panel} ${styles.warn}`} data-testid="price-missing">
            <b>{unset}</b> {data.owner ? "Use Prices and Bill to, below." : "Ask the owner to set it."}
          </div>
        )}

        {data.owner && draft && (
          <details className={styles.panel} open={data.prices.price_sqft === "" || data.prices.mob_fee === "" || undefined} data-testid="prices">
            <summary style={{ cursor: "pointer", fontWeight: 700 }}>Prices and Bill to (saved for every new invoice)</summary>
            <form onSubmit={savePrices} style={{ marginTop: 12 }}>
              <div className={styles.grid3}>
                <div>
                  <label className={styles.fl} htmlFor="sp-price">
                    Price per square foot ($)
                  </label>
                  <input id="sp-price" type="text" inputMode="decimal" value={draft.price_sqft} onChange={(e) => setDraft({ ...draft, price_sqft: e.target.value })} />
                </div>
                <div>
                  <label className={styles.fl} htmlFor="sp-fee">
                    Mobilization fee ($)
                  </label>
                  <input id="sp-fee" type="text" inputMode="decimal" value={draft.mob_fee} onChange={(e) => setDraft({ ...draft, mob_fee: e.target.value })} />
                </div>
                <div>
                  <label className={styles.fl} htmlFor="sp-mode">
                    When asked to leave, charge
                  </label>
                  <select id="sp-mode" value={draft.leave_mode} onChange={(e) => setDraft({ ...draft, leave_mode: e.target.value as LeaveMode })}>
                    <option value="plus">The fee + square feet already cleared</option>
                    <option value="only">The fee only</option>
                  </select>
                </div>
              </div>
              <div className={styles.grid2} style={{ marginTop: 10 }}>
                <div>
                  <label className={styles.fl} htmlFor="sp-bill">
                    Bill to (name, department, address)
                  </label>
                  <textarea id="sp-bill" value={draft.bill_to} onChange={(e) => setDraft({ ...draft, bill_to: e.target.value })} />
                </div>
                <div>
                  <label className={styles.fl} htmlFor="sp-po">
                    Contract / PO # (optional)
                  </label>
                  <input id="sp-po" type="text" maxLength={80} value={draft.po_number} onChange={(e) => setDraft({ ...draft, po_number: e.target.value })} />
                </div>
              </div>
              <p style={{ margin: "12px 0 0" }}>
                <button type="submit" className={styles.btn} disabled={busy}>
                  Save prices
                </button>
              </p>
              <p className={styles.sub} style={{ marginTop: 8 }}>
                Your business name, address and payment terms come from Graffiti {"\u2192"} Invoice {"\u2192"} Billing settings. Invoices already marked as sent keep their old prices.
              </p>
            </form>
          </details>
        )}

        {data.sent.map((x) => (
          <div key={x.id} className={`${styles.panel} ${styles.ok}`} data-testid="sent">
            <span className={`${styles.pill} ${styles.pg}`}>Invoiced</span> <b>{x.invoice_no}</b>, {periodLabel({ from: x.date_from, to: x.date_to })}: <b>{money(x.total_cents)}</b> for{" "}
            {props(x.lines.length)}. Marked {fmtLongDate(x.invoiced_at, data.tz)}.
            <div style={{ marginTop: 8, display: "flex", gap: 8, flexWrap: "wrap" }}>
              <button type="button" className={`${styles.btn} ${styles.sec}`} onClick={() => setViewId(viewId === x.id ? null : x.id)}>
                {viewId === x.id ? "Back to what's left to invoice" : "View this invoice"}
              </button>
              {data.owner && (
                <button type="button" className={`${styles.btn} ${styles.red}`} disabled={busy} onClick={() => unmark(x)}>
                  Undo
                </button>
              )}
            </div>
          </div>
        ))}

        {!viewing && data.lines.length > 0 && (
          <div className={`${styles.panel} ${styles.warn}`} data-testid="open">
            <span className={`${styles.pill} ${styles.pa}`}>Not invoiced</span> {props(shown.length)} ticked, <b>{money(tot.cents)}</b>. Once you&apos;ve sent the invoice, mark it so nothing is billed twice.
            <div style={{ marginTop: 8 }}>
              <button type="button" className={`${styles.btn} ${styles.green}`} disabled={busy || shown.length === 0 || unset !== null || !invDate} onClick={() => void mark()} data-testid="mark">
                Mark as invoiced
              </button>
            </div>
          </div>
        )}

        {data.onSite > 0 && !viewing && (
          <div className={`${styles.panel} ${styles.warn}`}>
            {props(data.onSite)} in this period {data.onSite === 1 ? "is" : "are"} still on site or paused, so not on this invoice yet.
          </div>
        )}
        {data.others.length > 0 && (
          <div className={`${styles.panel} ${styles.warn}`} data-testid="others">
            Other periods with properties to invoice:{" "}
            {data.others.map((o, i) => (
              <span key={o.period.from}>
                {i > 0 && ", "}
                <button type="button" className={styles.linkish} onClick={() => go(o.period)}>
                  {periodLabel(o.period)} ({o.count})
                </button>
              </span>
            ))}
          </div>
        )}
        {data.owner && !viewing && prices.bill_to === "" && <div className={`${styles.panel} ${styles.warn}`}>No &quot;Bill to&quot; yet, so the invoice doesn&apos;t say who it&apos;s for. Add it under Prices and Bill to.</div>}
      </div>

      {/* ---------- the invoice itself ---------- */}
      <div className={styles.sheet} data-testid="sheet">
        <div className={styles.head}>
          <div className={styles.biz}>
            <b>{data.business.name || "Your business name"}</b>
            <div>{data.business.address}</div>
            <div>{data.business.contact}</div>
          </div>
          <div className={styles.meta}>
            <h1>INVOICE</h1>
            <div>
              <span>Invoice #</span> <b>{no}</b>
            </div>
            <div>
              <span>Date</span> {date ? fmtPlainDate(date) : ""}
            </div>
            <div>
              <span>Service period</span> {label}
            </div>
            {prices.po_number !== "" && (
              <div>
                <span>Contract / PO #</span> {prices.po_number}
              </div>
            )}
          </div>
        </div>
        <div className={styles.billto}>
          <small>Bill to</small>
          {prices.bill_to}
        </div>
        <div className={styles.terms}>
          Delinquent sidewalk snow removal, {label}. {prices.price_sqft !== "" && `${unitPrice(prices.price_sqft)} per square foot cleared.`}
          {tot.fees > 0 && prices.mob_fee !== "" &&
            ` ${money(Math.round(Number(prices.mob_fee) * 100))} mobilization fee where the owner asked the crew to leave${prices.leave_mode === "only" ? " (no charge for square feet cleared there)" : ""}.`}
        </div>

        {all.length === 0 ? (
          <div className={styles.empty}>Nothing left to invoice for {label}.</div>
        ) : (
          <>
            <div className={styles.tw}>
              <table>
                <thead>
                  <tr>
                    {!viewing && <th className={styles.noprint}>Use</th>}
                    <th>Date</th>
                    <th>Property</th>
                    <th className={styles.n}>Sq ft</th>
                    <th className={styles.n}>Sidewalk</th>
                    <th className={styles.n}>Mobilization</th>
                    <th className={styles.n}>Amount</th>
                  </tr>
                </thead>
                <tbody>
                  {all.map((l) => {
                    const on = viewing !== null || !unticked.has(l.id);
                    return (
                      <tr key={l.id} className={on ? undefined : `${styles.off} ${styles.noprint}`} data-testid="line">
                        {!viewing && (
                          <td className={styles.noprint}>
                            <input type="checkbox" checked={on} aria-label={`Put ${l.address} on this invoice`} onChange={() => toggle(l.id)} />
                          </td>
                        )}
                        <td style={{ whiteSpace: "nowrap" }}>{fmtDay(l.date)}</td>
                        <td>
                          {l.address}
                          {l.asked && <span className={styles.sub}>Owner asked crew to leave</span>}
                        </td>
                        <td className={styles.n}>
                          {l.sqft.toLocaleString("en-US")}
                          {l.measurements && <span className={styles.sub}>{l.measurements}</span>}
                        </td>
                        <td className={styles.n}>{money(l.workCents)}</td>
                        <td className={styles.n}>{l.feeCents ? money(l.feeCents) : ""}</td>
                        <td className={styles.n}>{money(l.cents)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <div className={styles.sum}>
              <div className={styles.total}>
                <div>
                  <span>Properties</span>
                  <b>{tot.properties}</b>
                </div>
                <div>
                  <span>Sidewalk, {tot.sqft.toLocaleString("en-US")} sq ft</span>
                  <span>{money(tot.workCents)}</span>
                </div>
                {tot.fees > 0 && (
                  <div>
                    <span>Mobilization fees ({tot.fees})</span>
                    <span>{money(tot.feeCents)}</span>
                  </div>
                )}
                <div className={styles.big}>
                  <span>Total due</span>
                  <span data-testid="total">{money(tot.cents)}</span>
                </div>
              </div>
            </div>
          </>
        )}

        {data.business.terms.trim() !== "" && <div className={styles.foot}>{data.business.terms}</div>}

        {showPhotos && shown.length > 0 && (
          <div className={styles.photosPage}>
            <h2>Photos: {label}</h2>
            <div className={styles.sub}>Invoice {no}</div>
            {shown.map((l) => {
              const ph = data.photos[l.id];
              const shots: [string, string | null][] = [["Before", ph?.before ?? null], ["After", ph?.after ?? null], ...(ph?.more ?? []).map((n): [string, string] => ["Extra", n])];
              return (
                <div key={l.id} className={styles.job}>
                  <div className={styles.cap}>
                    <b>{l.address}</b>, {fmtDay(l.date)}
                  </div>
                  <div className={styles.pair}>
                    {shots.map(([cap, name], i) => (
                      <figure key={i}>
                        <figcaption>{cap}</figcaption>
                        {name ? (
                          // eager on purpose: lazy images can be missing from a printout
                          // eslint-disable-next-line @next/next/no-img-element
                          <img src={`/api/sidewalks/photo/${encodeURIComponent(name)}`} alt={cap} />
                        ) : (
                          <div className={styles.ph}>No photo</div>
                        )}
                      </figure>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
