"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import styles from "../../graffiti/invoice/invoice.module.css";
import { apiJson } from "../../graffiti/clientUtil";
import { BILL_MODE_LABEL, BillMode, NO_CLIENT, PricedLine, ROUND_CHOICES, SnowClient, clockOf, fmtMoney, isBilled } from "@/lib/snowInvoice";

type Line = PricedLine & { day: string };
type Invoice = { id: number; client_id: number | null; client_name: string; month: string; invoice_no: string; invoice_date: string; pushes: number; total_cents: number; line_ids: number[] };
type Data = {
  month: string;
  currentMonth: string;
  tz: string;
  biz: { name: string; address: string; contact: string; terms: string };
  clients: SnowClient[];
  lines: Line[];
  invoices: Invoice[];
  nextNos: Record<string, string>;
  openMonths: string[];
  today: string;
};
type Spot = { id: number; name: string; address: string | null; client_id: number | null; price_cents: number | null; price_deep_cents: number | null; bill_with_id: number | null; routes: string[] };
/** what the invoice sheet is showing: a client's open lines, "no client yet", or a sent invoice */
type View = { kind: "client"; id: number } | { kind: "none" } | { kind: "sent"; id: number } | null;

const API = "/api/snow/invoice";
const errMsg = (e: unknown) => (e instanceof Error ? e.message : "Something went wrong.");
const plural = (n: number, w: string, ws = `${w}s`) => `${n} ${n === 1 ? w : ws}`;
const dollars = (c: number | null) => (c === null ? "" : (c / 100).toFixed(2));
function shiftMonth(m: string, d: number) {
  const [y, mo] = m.split("-").map(Number);
  const t = new Date(Date.UTC(y, mo - 1 + d, 1));
  return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, "0")}`;
}
function monthName(m: string) {
  const [y, mo] = m.split("-").map(Number);
  return new Date(Date.UTC(y, mo - 1, 15)).toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
}
const post = (body: Record<string, unknown>) => apiJson<Record<string, unknown>>(API, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

const emptyClient = { id: 0, name: "", bill_to: "", bill_mode: "per_push" as BillMode, rate: "", rate_deep: "", min_minutes: "0", round_to: "1", notes: "" };
type ClientForm = typeof emptyClient;
const formOf = (c: SnowClient): ClientForm => ({
  id: c.id,
  name: c.name,
  bill_to: c.bill_to ?? "",
  bill_mode: c.bill_mode,
  rate: c.rate_cents ? dollars(c.rate_cents) : "",
  rate_deep: c.rate_deep_cents !== null ? dollars(c.rate_deep_cents) : "",
  min_minutes: String(c.min_minutes),
  round_to: String(c.round_to),
  notes: c.notes ?? "",
});

export default function SnowInvoicePage() {
  const [month, setMonth] = useState<string | null>(null);
  const [data, setData] = useState<Data | null>(null);
  const [spots, setSpots] = useState<Spot[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [flash, setFlash] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [view, setView] = useState<View>(null);
  const [editing, setEditing] = useState<ClientForm | null>(null);
  const [spotFilter, setSpotFilter] = useState("");
  const [ticked, setTicked] = useState<Set<number>>(new Set());
  const [bulkClient, setBulkClient] = useState("");
  const [invNo, setInvNo] = useState("");
  const [invDate, setInvDate] = useState("");
  const [adding, setAdding] = useState<{ date: string; client_id: string; place_name: string; description: string; amount: string } | null>(null);
  const [showSpots, setShowSpots] = useState(true);

  useEffect(() => {
    const m = new URLSearchParams(window.location.search).get("month");
    setMonth(m && /^\d{4}-\d{2}$/.test(m) ? m : "");
  }, []);

  const load = useCallback(async () => {
    if (month === null) return;
    try {
      const [d, s] = await Promise.all([apiJson<Data>(`${API}?month=${month}`), apiJson<{ spots: Spot[] }>(`${API}?format=spots`)]);
      setData(d);
      setSpots(s.spots);
      setError(null);
      if (!month) setMonth(d.month);
      window.history.replaceState(null, "", `/snow/invoice?month=${d.month}`);
    } catch (e) {
      setError(errMsg(e));
    }
  }, [month]);

  useEffect(() => {
    void load();
  }, [load]);

  async function act(body: Record<string, unknown>, ok?: string) {
    setBusy(true);
    try {
      await post(body);
      if (ok) setFlash({ ok: true, text: ok });
      await load();
      return true;
    } catch (e) {
      setFlash({ ok: false, text: errMsg(e) });
      return false;
    } finally {
      setBusy(false);
    }
  }

  const active = useMemo(() => (data?.clients ?? []).filter((c) => c.active), [data]);
  const clientName = (id: number | null) => (id === null ? "No client yet" : data?.clients.find((c) => c.id === id)?.name ?? "Removed client");

  // per-client totals of the open (not yet invoiced) lines this month
  const summary = useMemo(() => {
    const out = new Map<number | "none", { pushes: number; cents: number; warn: number }>();
    for (const l of data?.lines ?? []) {
      if (l.invoice_id !== null || !isBilled(l)) continue;
      const k = l.bill_client_id ?? "none";
      const t = out.get(k) ?? out.set(k, { pushes: 0, cents: 0, warn: 0 }).get(k)!;
      t.pushes++;
      t.cents += l.cents;
      if (l.warn) t.warn++;
    }
    return out;
  }, [data]);

  const sheetLines = useMemo(() => {
    if (!data || !view) return [];
    if (view.kind === "sent") {
      const inv = data.invoices.find((i) => i.id === view.id);
      const ids = new Set(inv?.line_ids ?? []);
      return data.lines.filter((l) => ids.has(l.id));
    }
    if (view.kind === "none") return data.lines.filter((l) => l.invoice_id === null && l.bill_client_id === null);
    return data.lines.filter((l) => l.invoice_id === null && l.bill_client_id === view.id);
  }, [data, view]);

  const sentInv = view?.kind === "sent" ? data?.invoices.find((i) => i.id === view.id) ?? null : null;
  const sheetClient = view?.kind === "client" ? data?.clients.find((c) => c.id === view.id) ?? null : sentInv?.client_id ? data?.clients.find((c) => c.id === sentInv.client_id) ?? null : null;
  const sheetTotal = sheetLines.filter(isBilled).reduce((s, l) => s + l.cents, 0);

  useEffect(() => {
    if (view?.kind === "client" && data) setInvNo(data.nextNos[String(view.id)] ?? "");
    if (data) setInvDate(data.today);
  }, [view, data]);

  const filteredSpots = useMemo(() => {
    const q = spotFilter.trim().toLowerCase();
    const list = spots ?? [];
    if (!q) return list;
    return list.filter((s) => [s.name, s.address ?? "", s.routes.join(" "), clientName(s.client_id)].join(" ").toLowerCase().includes(q));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [spots, spotFilter, data]);

  if (month === null || (!data && !error)) return <main className={styles.page}><div className={styles.bar}><p><a href="/?tab=snow">← Snow removal</a></p><p>Loading snow invoicing…</p></div></main>;
  if (!data) {
    return (
      <main className={styles.page}>
        <div className={styles.bar}>
          <p><a href="/?tab=snow">← Snow removal</a></p>
          <div className={`${styles.panel} ${styles.bad}`}>{error}</div>
        </div>
      </main>
    );
  }

  // a linked spot bills at its main spot's price, so that is the price its row shows
  const mainOf = (s: Spot) => (s.bill_with_id === null ? undefined : (spots ?? []).find((x) => x.id === s.bill_with_id));
  const coveredBy = (s: Spot) => (spots ?? []).filter((x) => x.bill_with_id === s.id).map((x) => x.name);
  const noClientSpots = (spots ?? []).filter((s) => s.client_id === null).length;
  const csvFor = (v: View) =>
    !v ? "#" : v.kind === "sent" ? `${API}?month=${data.month}&format=csv&invoice=${v.id}` : `${API}?month=${data.month}&format=csv&client=${v.kind === "none" ? NO_CLIENT : v.id}`;

  return (
    <main className={styles.page} data-testid="snow-invoice">
      <div className={`${styles.bar} ${styles.noprint}`}>
        <p style={{ margin: "4px 0 10px" }}>
          <a href="/?tab=snow">← Snow removal</a>
        </p>
        <h1 style={{ margin: "0 0 8px", fontSize: 24 }}>Snow invoicing</h1>
        <p style={{ margin: "0 0 10px", color: "#5f6773" }}>
          Every spot the crew marks finished lands here as one push, billed to that spot&apos;s client. At the end of the month, open a client and download their invoice.
        </p>

        {flash && (
          <div className={`${styles.panel} ${flash.ok ? styles.ok : styles.bad}`} role="status" onClick={() => setFlash(null)}>
            {flash.text}
          </div>
        )}

        {/* ---------- month ---------- */}
        <div className={styles.panel} style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
          <button type="button" className={`${styles.btn} ${styles.sec}`} onClick={() => { setView(null); setMonth(shiftMonth(data.month, -1)); }}>
            ‹
          </button>
          <b style={{ minWidth: 140, textAlign: "center" }}>{monthName(data.month)}</b>
          <button type="button" className={`${styles.btn} ${styles.sec}`} disabled={data.month >= data.currentMonth} onClick={() => { setView(null); setMonth(shiftMonth(data.month, 1)); }}>
            ›
          </button>
          {data.openMonths.filter((m) => m !== data.month && m < data.currentMonth).map((m) => (
            <button key={m} type="button" className={`${styles.btn} ${styles.sec}`} onClick={() => { setView(null); setMonth(m); }}>
              {monthName(m)} still open
            </button>
          ))}
        </div>

        {/* ---------- this month by client ---------- */}
        <div className={styles.panel} data-testid="snow-invoice-summary">
          <h2 style={{ margin: "0 0 8px", fontSize: 18 }}>{monthName(data.month)} by client</h2>
          {summary.size === 0 && data.invoices.length === 0 ? (
            <p className={styles.empty} style={{ padding: "10px 0" }}>No finished pushes this month yet. They show up here as soon as the crew taps Finish on a spot.</p>
          ) : (
            <table className={styles.stat} style={{ width: "100%", borderCollapse: "collapse" }}>
              <thead>
                <tr><th style={{ textAlign: "left" }}>Client</th><th className={styles.n}>Open pushes</th><th className={styles.n}>Open total</th><th /></tr>
              </thead>
              <tbody>
                {active.map((c) => {
                  const t = summary.get(c.id);
                  const sent = data.invoices.filter((i) => i.client_id === c.id);
                  if (!t && sent.length === 0) return null;
                  return (
                    <tr key={c.id} className={view?.kind === "client" && view.id === c.id ? styles.cur : undefined}>
                      <td>
                        {c.name}
                        {sent.length > 0 && <span className={styles.sub}>{plural(sent.length, "invoice")} sent: {sent.map((i) => i.invoice_no).join(", ")}</span>}
                        {t?.warn ? <span className={styles.min}>{plural(t.warn, "push", "pushes")} need a price</span> : null}
                      </td>
                      <td className={styles.n}>{t?.pushes ?? 0}</td>
                      <td className={styles.n}>{fmtMoney(t?.cents ?? 0)}</td>
                      <td className={styles.n}>
                        <button type="button" className={`${styles.btn} ${styles.sec}`} onClick={() => setView({ kind: "client", id: c.id })}>Open</button>
                      </td>
                    </tr>
                  );
                })}
                {summary.get("none") && (
                  <tr className={view?.kind === "none" ? styles.cur : undefined}>
                    <td><b>No client yet</b><span className={styles.min}>Give these spots a client below and they move over</span></td>
                    <td className={styles.n}>{summary.get("none")!.pushes}</td>
                    <td className={styles.n}>—</td>
                    <td className={styles.n}><button type="button" className={`${styles.btn} ${styles.sec}`} onClick={() => setView({ kind: "none" })}>Open</button></td>
                  </tr>
                )}
              </tbody>
            </table>
          )}
          <div style={{ marginTop: 10 }}>
            <button
              type="button"
              className={`${styles.btn} ${styles.sec}`}
              disabled={active.length === 0}
              title={active.length === 0 ? "Add a client first" : undefined}
              onClick={() => setAdding({ date: data.month === data.currentMonth ? data.today : `${data.month}-01`, client_id: String(active[0]?.id ?? ""), place_name: "", description: "", amount: "" })}
            >
              + Add a line by hand
            </button>
          </div>
          {adding && (
            <div className={styles.panel} style={{ marginTop: 10 }}>
              <div className={styles.grid3}>
                <label className={styles.fl}>Date<input type="date" value={adding.date} onChange={(e) => setAdding({ ...adding, date: e.target.value })} /></label>
                <label className={styles.fl}>Client
                  <select value={adding.client_id} onChange={(e) => setAdding({ ...adding, client_id: e.target.value })}>
                    {active.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                  </select>
                </label>
                <label className={styles.fl}>Amount ($, blank = client rate)<input type="text" inputMode="decimal" value={adding.amount} onChange={(e) => setAdding({ ...adding, amount: e.target.value })} /></label>
              </div>
              <div className={styles.grid2} style={{ marginTop: 8 }}>
                <label className={styles.fl}>Where<input type="text" value={adding.place_name} onChange={(e) => setAdding({ ...adding, place_name: e.target.value })} placeholder="Spot or address" /></label>
                <label className={styles.fl}>What<input type="text" value={adding.description} onChange={(e) => setAdding({ ...adding, description: e.target.value })} placeholder="Salting, a push the crew didn't tap …" /></label>
              </div>
              <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
                <button type="button" className={styles.btn} disabled={busy} onClick={async () => { if (await act({ action: "line_add", ...adding, client_id: Number(adding.client_id) }, "Line added.")) setAdding(null); }}>Add line</button>
                <button type="button" className={`${styles.btn} ${styles.sec}`} onClick={() => setAdding(null)}>Cancel</button>
              </div>
            </div>
          )}
        </div>

        {/* ---------- clients ---------- */}
        <div className={styles.panel} data-testid="snow-clients">
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
            <h2 style={{ margin: 0, fontSize: 18 }}>Clients</h2>
            <button type="button" className={styles.btn} onClick={() => setEditing({ ...emptyClient })} data-testid="snow-client-add">+ Add client</button>
          </div>
          {active.length === 0 && !editing && <p className={styles.empty} style={{ padding: "12px 0" }}>No clients yet. Add one for each company you bill for snow, then give each spot its client below.</p>}
          {active.map((c) => (
            <div key={c.id} style={{ display: "flex", justifyContent: "space-between", gap: 8, padding: "8px 0", borderTop: "1px solid #d9dde2" }}>
              <div>
                <b>{c.name}</b>
                <span className={styles.sub}>
                  {BILL_MODE_LABEL[c.bill_mode]}: {c.rate_cents ? fmtMoney(c.rate_cents) : "no rate yet"}
                  {c.rate_deep_cents !== null ? `, 4"+ ${fmtMoney(c.rate_deep_cents)}` : ""}
                  {c.bill_mode === "hourly" && c.min_minutes ? `, ${c.min_minutes} min minimum` : ""}
                  {" · "}
                  {plural((spots ?? []).filter((s) => s.client_id === c.id).length, "spot")}
                </span>
              </div>
              <div style={{ display: "flex", gap: 6 }}>
                <button type="button" className={`${styles.btn} ${styles.sec}`} onClick={() => setEditing(formOf(c))}>Edit</button>
                <button
                  type="button"
                  className={`${styles.btn} ${styles.red}`}
                  disabled={busy}
                  onClick={() => {
                    if (window.confirm(`Remove ${c.name}? Its spots go back to "no client". Invoices already sent stay as they are.`)) void act({ action: "client_remove", id: c.id }, `${c.name} removed.`);
                  }}
                >
                  Remove
                </button>
              </div>
            </div>
          ))}
          {editing && (
            <div className={styles.panel} style={{ marginTop: 10 }} data-testid="snow-client-form">
              <div className={styles.grid2}>
                <label className={styles.fl}>Client name<input type="text" value={editing.name} onChange={(e) => setEditing({ ...editing, name: e.target.value })} autoFocus /></label>
                <label className={styles.fl}>How you bill them
                  <select value={editing.bill_mode} onChange={(e) => setEditing({ ...editing, bill_mode: e.target.value as BillMode })}>
                    <option value="per_push">Per push (a set price each time a spot is done)</option>
                    <option value="hourly">Per hour (from the crew&apos;s start and finish times)</option>
                  </select>
                </label>
              </div>
              <div className={styles.grid3} style={{ marginTop: 8 }}>
                <label className={styles.fl}>{editing.bill_mode === "hourly" ? "Rate per hour ($)" : "Price per push ($)"}<input type="text" inputMode="decimal" value={editing.rate} onChange={(e) => setEditing({ ...editing, rate: e.target.value })} placeholder="Leave blank for now" /></label>
                <label className={styles.fl}>{editing.bill_mode === "hourly" ? '4"+ rate per hour ($)' : '4"+ price per push ($)'}<input type="text" inputMode="decimal" value={editing.rate_deep} onChange={(e) => setEditing({ ...editing, rate_deep: e.target.value })} placeholder="Blank = same as regular" /></label>
                {editing.bill_mode === "hourly" && (
                  <>
                    <label className={styles.fl}>Minimum minutes<input type="number" min={0} max={1440} value={editing.min_minutes} onChange={(e) => setEditing({ ...editing, min_minutes: e.target.value })} /></label>
                    <label className={styles.fl}>Round up to
                      <select value={editing.round_to} onChange={(e) => setEditing({ ...editing, round_to: e.target.value })}>
                        {ROUND_CHOICES.map((r) => <option key={r} value={r}>{r === 1 ? "the minute" : `${r} min`}</option>)}
                      </select>
                    </label>
                  </>
                )}
              </div>
              <label className={styles.fl} style={{ marginTop: 8, display: "block" }}>Bill to (printed on the invoice)<textarea value={editing.bill_to} onChange={(e) => setEditing({ ...editing, bill_to: e.target.value })} placeholder={"Company name\nAddress\nPO number"} /></label>
              <label className={styles.fl} style={{ marginTop: 8, display: "block" }}>Notes (just for you)<input type="text" value={editing.notes} onChange={(e) => setEditing({ ...editing, notes: e.target.value })} /></label>
              <div style={{ display: "flex", gap: 8, marginTop: 10 }}>
                <button
                  type="button"
                  className={styles.btn}
                  disabled={busy || !editing.name.trim()}
                  onClick={async () => {
                    const { id, ...rest } = editing;
                    if (await act({ action: "client_save", ...(id ? { id } : {}), ...rest }, id ? "Client saved." : `${editing.name.trim()} added. Now give their spots this client below.`)) setEditing(null);
                  }}
                >
                  {editing.id ? "Save" : "Add client"}
                </button>
                <button type="button" className={`${styles.btn} ${styles.sec}`} onClick={() => setEditing(null)}>Cancel</button>
              </div>
            </div>
          )}
        </div>

        {/* ---------- spots ---------- */}
        <div className={styles.panel} data-testid="snow-spot-clients">
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <h2 style={{ margin: 0, fontSize: 18 }}>
              Which client each spot bills to
              {noClientSpots > 0 && <span className={styles.min} style={{ display: "block", fontSize: 13, fontWeight: 400 }}>{plural(noClientSpots, "spot")} with no client yet</span>}
            </h2>
            <button type="button" className={`${styles.btn} ${styles.sec}`} onClick={() => setShowSpots(!showSpots)}>{showSpots ? "Hide" : "Show"}</button>
          </div>
          {showSpots && (
            <>
              <p className={styles.sub} style={{ margin: "6px 0" }}>
                One route can hold spots for different clients. A spot on two routes is one property, so it bills one way. Leave a price blank to use the client&apos;s rate. A push is billed at the 4&quot;+ price when its storm was 4&quot;+; you can mark that per push or for a whole day on the invoice.
              </p>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", margin: "8px 0" }}>
                <input type="text" placeholder="Search spots, routes or clients" value={spotFilter} onChange={(e) => setSpotFilter(e.target.value)} style={{ flex: "1 1 200px" }} />
                {ticked.size > 0 && (
                  <>
                    <select value={bulkClient} onChange={(e) => setBulkClient(e.target.value)}>
                      <option value="">Set {ticked.size} ticked to…</option>
                      <option value="clear">No client</option>
                      {active.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                    </select>
                    <button
                      type="button"
                      className={styles.btn}
                      disabled={busy || !bulkClient}
                      onClick={async () => {
                        if (await act({ action: "spot_client", place_ids: Array.from(ticked), client_id: bulkClient === "clear" ? null : Number(bulkClient) }, `${plural(ticked.size, "spot")} updated.`)) {
                          setTicked(new Set());
                          setBulkClient("");
                        }
                      }}
                    >
                      Apply
                    </button>
                  </>
                )}
              </div>
              <div className={styles.tw}>
                <table className={styles.stat} style={{ width: "100%", borderCollapse: "collapse" }}>
                  <thead>
                    <tr>
                      <th>
                        <input
                          type="checkbox"
                          aria-label="Tick all shown"
                          checked={filteredSpots.length > 0 && filteredSpots.every((s) => ticked.has(s.id))}
                          onChange={(e) => setTicked(e.target.checked ? new Set(filteredSpots.map((s) => s.id)) : new Set())}
                        />
                      </th>
                      <th style={{ textAlign: "left" }}>Spot</th>
                      <th style={{ textAlign: "left" }}>Client</th>
                      <th className={styles.n}>Under 4&quot;</th>
                      <th className={styles.n}>4&quot;+</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredSpots.map((s) => (
                      <tr key={s.id} data-testid="snow-spot-row">
                        <td>
                          <input
                            type="checkbox"
                            aria-label={`Tick ${s.name}`}
                            checked={ticked.has(s.id)}
                            onChange={(e) => {
                              const n = new Set(ticked);
                              if (e.target.checked) n.add(s.id);
                              else n.delete(s.id);
                              setTicked(n);
                            }}
                          />
                        </td>
                        <td>
                          {s.name}
                          <span className={styles.sub}>{[s.address, s.routes.join(", ")].filter(Boolean).join(" \u00b7 ")}</span>
                          {mainOf(s) && <LinkedTag>Linked to {mainOf(s)!.name}: one charge a day at its price. Change the price on that row.</LinkedTag>}
                          {coveredBy(s).length > 0 && <LinkedTag>Linked with {coveredBy(s).join(", ")}: one charge a day at this price.</LinkedTag>}
                        </td>
                        <td>
                          <select
                            value={s.client_id ?? ""}
                            disabled={busy}
                            onChange={(e) => void act({ action: "spot_client", place_ids: [s.id], client_id: e.target.value ? Number(e.target.value) : null })}
                            aria-label={`Client for ${s.name}`}
                          >
                            <option value="">No client</option>
                            {active.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                          </select>
                        </td>
                        <td className={styles.n}>
                          <PriceBox
                            cents={(mainOf(s) ?? s).price_cents}
                            disabled={busy || s.bill_with_id !== null}
                            onSave={(v) => void act({ action: "spot_price", place_id: s.id, price: v })}
                          />
                        </td>
                        <td className={styles.n}>
                          <PriceBox
                            cents={(mainOf(s) ?? s).price_deep_cents}
                            disabled={busy || s.bill_with_id !== null}
                            label={`4" plus price for ${s.name}`}
                            onSave={(v) => void act({ action: "spot_price", place_id: s.id, price: v, deep: true })}
                          />
                        </td>
                      </tr>
                    ))}
                    {filteredSpots.length === 0 && (
                      <tr><td colSpan={5} className={styles.empty}>No spots match.</td></tr>
                    )}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </div>

        {/* ---------- linked spots ---------- */}
        <LinkedSpots spots={spots ?? []} busy={busy} onAct={act} />

        {data.invoices.length > 0 && (
          <div className={styles.panel}>
            <h2 style={{ margin: "0 0 8px", fontSize: 18 }}>Sent for {monthName(data.month)}</h2>
            {data.invoices.map((i) => (
              <div key={i.id} style={{ display: "flex", justifyContent: "space-between", gap: 8, padding: "6px 0", borderTop: "1px solid #d9dde2", flexWrap: "wrap" }}>
                <span><b>{i.invoice_no}</b> · {i.client_name} · {plural(i.pushes, "push", "pushes")} · {fmtMoney(i.total_cents)}</span>
                <span style={{ display: "flex", gap: 6 }}>
                  <button type="button" className={`${styles.btn} ${styles.sec}`} onClick={() => setView({ kind: "sent", id: i.id })}>View</button>
                  <a className={`${styles.btn} ${styles.sec}`} href={csvFor({ kind: "sent", id: i.id })}>Download</a>
                  <button
                    type="button"
                    className={`${styles.btn} ${styles.red}`}
                    disabled={busy}
                    onClick={() => { if (window.confirm(`Undo ${i.invoice_no}? Its pushes go back to open so you can change them.`)) void act({ action: "unmark", id: i.id }, "Invoice undone."); }}
                  >
                    Undo
                  </button>
                </span>
              </div>
            ))}
          </div>
        )}

        {/* ---------- actions for the sheet below ---------- */}
        {view && (
          <div className={styles.panel} style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "flex-end" }}>
            <button type="button" className={styles.btn} onClick={() => window.print()}>Print / save as PDF</button>
            <a className={`${styles.btn} ${styles.sec}`} href={csvFor(view)} data-testid="snow-invoice-csv">Download spreadsheet</a>
            {view.kind === "client" && sheetLines.some(isBilled) && (
              <>
                <label className={styles.fl}>Invoice #<input type="text" value={invNo} onChange={(e) => setInvNo(e.target.value)} /></label>
                <label className={styles.fl}>Date<input type="date" value={invDate} onChange={(e) => setInvDate(e.target.value)} /></label>
                <button
                  type="button"
                  className={`${styles.btn} ${styles.green}`}
                  disabled={busy}
                  onClick={async () => {
                    const name = clientName(view.id);
                    if (!window.confirm(`Mark ${name}'s ${monthName(data.month)} invoice as sent (${fmtMoney(sheetTotal)})? Its pushes lock until you undo it.`)) return;
                    await act({ action: "mark", client_id: view.id, month: data.month, invoice_no: invNo, invoice_date: invDate }, `${name} marked invoiced.`);
                  }}
                >
                  Mark as invoiced
                </button>
              </>
            )}
            <button type="button" className={`${styles.btn} ${styles.sec}`} onClick={() => setView(null)}>Close</button>
          </div>
        )}
      </div>

      {view && (
        <InvoiceSheet
          data={data}
          lines={sheetLines}
          title={view.kind === "none" ? "No client yet" : sentInv?.client_name ?? sheetClient?.name ?? ""}
          client={sheetClient}
          invoiceNo={sentInv?.invoice_no ?? (view.kind === "client" ? invNo : "")}
          invoiceDate={sentInv?.invoice_date ?? invDate}
          total={sheetTotal}
          editable={view.kind !== "sent"}
          busy={busy}
          active={active}
          onAct={act}
        />
      )}
    </main>
  );
}

/** The blue "linked" note under a spot's name. */
function LinkedTag({ children }: { children: React.ReactNode }) {
  return (
    <span data-testid="snow-linked-tag" style={{ display: "block", width: "fit-content", marginTop: 4, padding: "2px 8px", borderRadius: 6, background: "#e8f0fe", color: "#1a4fa3", fontSize: 12 }}>
      {"\u{1F517} "}
      {children}
    </span>
  );
}

/** Spots that are really one job: finishing any of them bills the main spot, once per day. */
function LinkedSpots({ spots, busy, onAct }: { spots: Spot[]; busy: boolean; onAct: (body: Record<string, unknown>, ok?: string) => Promise<boolean> }) {
  const [main, setMain] = useState("");
  const [other, setOther] = useState("");
  const nameOf = (id: number | null) => spots.find((s) => s.id === id)?.name ?? "";
  const label = (s: Spot) => `${s.name}${s.routes.length ? ` (${s.routes.join(", ")})` : ""}`;
  const linked = spots.filter((s) => s.bill_with_id !== null);
  const mains = new Set(linked.map((s) => s.bill_with_id));
  return (
    <div className={styles.panel} data-testid="snow-linked-spots">
      <h2 style={{ margin: 0, fontSize: 18 }}>Linked spots</h2>
      <p className={styles.sub} style={{ margin: "6px 0" }}>
        For one job that is on the board as more than one spot. Whichever crew finishes first, it bills once per day at the main spot&apos;s client and price.
      </p>
      {linked.map((s) => (
        <div key={s.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, padding: "6px 0", borderTop: "1px solid #d9dde2" }}>
          <span><b>{nameOf(s.bill_with_id)}</b> also covers {label(s)}</span>
          <button type="button" className={`${styles.btn} ${styles.sec}`} disabled={busy} onClick={() => void onAct({ action: "spot_link", place_id: s.id, with_id: null }, `${s.name} bills on its own again.`)}>Unlink</button>
        </div>
      ))}
      <div className={styles.grid2} style={{ marginTop: 8 }}>
        <label className={styles.fl}>Main spot (its price is billed)
          <select value={main} onChange={(e) => setMain(e.target.value)}>
            <option value="">Pick a spot</option>
            {spots.filter((s) => s.bill_with_id === null).map((s) => <option key={s.id} value={s.id}>{label(s)}</option>)}
          </select>
        </label>
        <label className={styles.fl}>Also covers
          <select value={other} onChange={(e) => setOther(e.target.value)}>
            <option value="">Pick a spot</option>
            {spots.filter((s) => s.bill_with_id === null && !mains.has(s.id) && String(s.id) !== main).map((s) => <option key={s.id} value={s.id}>{label(s)}</option>)}
          </select>
        </label>
      </div>
      <button
        type="button"
        className={styles.btn}
        style={{ marginTop: 8 }}
        disabled={busy || !main || !other || main === other}
        onClick={async () => {
          if (await onAct({ action: "spot_link", place_id: Number(other), with_id: Number(main) }, `${nameOf(Number(other))} now bills with ${nameOf(Number(main))}.`)) {
            setMain("");
            setOther("");
          }
        }}
      >
        Link
      </button>
    </div>
  );
}

function PriceBox({ cents, disabled, onSave, label }: { cents: number | null; disabled: boolean; onSave: (v: string) => void; label?: string }) {
  const [v, setV] = useState(dollars(cents));
  useEffect(() => setV(dollars(cents)), [cents]);
  return (
    <input
      type="text"
      inputMode="decimal"
      placeholder="client rate"
      aria-label={label}
      value={v}
      disabled={disabled}
      style={{ width: 100, textAlign: "right" }}
      onChange={(e) => setV(e.target.value)}
      onBlur={() => { if (v !== dollars(cents)) onSave(v.trim()); }}
      onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }}
    />
  );
}

function InvoiceSheet(p: {
  data: Data;
  lines: Line[];
  title: string;
  client: SnowClient | null;
  invoiceNo: string;
  invoiceDate: string;
  total: number;
  editable: boolean;
  busy: boolean;
  active: SnowClient[];
  onAct: (body: Record<string, unknown>, ok?: string) => Promise<boolean>;
}) {
  const { data, lines, client } = p;
  const counted = lines.filter(isBilled);
  return (
    <div className={styles.sheet} data-testid="snow-invoice-sheet">
      <div className={styles.head}>
        <div className={styles.biz}>
          {data.biz.name && <b>{data.biz.name}</b>}
          {data.biz.address && <div>{data.biz.address}</div>}
          {data.biz.contact && <div>{data.biz.contact}</div>}
        </div>
        <div className={styles.meta}>
          <h1>INVOICE</h1>
          {p.invoiceNo && <div><span>Invoice #</span> {p.invoiceNo}</div>}
          <div><span>Date</span> {p.invoiceDate}</div>
          <div><span>Period</span> {monthName(data.month)}</div>
        </div>
      </div>
      <div className={styles.billto}>
        <small>Bill to</small>
        {client?.bill_to || p.title}
      </div>
      <div className={styles.terms}>
        Snow removal, {plural(counted.length, "push", "pushes")}
        {client ? ` · ${BILL_MODE_LABEL[client.bill_mode]}${client.rate_cents ? ` ${fmtMoney(client.rate_cents)}${client.bill_mode === "hourly" ? "/hr" : ""}` : ""}` : ""}
        {data.biz.terms ? ` · ${data.biz.terms}` : ""}
      </div>
      {p.editable && lines.length > 0 && <DayDeep lines={lines} busy={p.busy} onAct={p.onAct} />}
      {lines.length === 0 ? (
        <p className={styles.empty}>Nothing here.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Date</th>
              <th>Spot</th>
              <th>Done by</th>
              <th className={styles.n}>Time</th>
              <th className={styles.n}>Amount</th>
              {p.editable && <th className={styles.noprint}>Change</th>}
            </tr>
          </thead>
          <tbody>
            {lines.map((l) => (
              <tr key={l.id} className={isBilled(l) ? undefined : `${styles.off} ${styles.noprint}`} data-testid="snow-invoice-line">
                <td>{l.day}</td>
                <td>
                  {l.place_name || l.description || "Snow removal"}
                  <span className={styles.sub}>
                    {[l.address, l.route_name, l.source === "manual" ? l.description : null].filter(Boolean).join(" · ")}
                  </span>
                  {l.covered_by && <span className={styles.sub}>Linked: already billed that day as {l.covered_by}</span>}
                  {l.is_deep && !l.covered_by && <span className={styles.sub}>4&quot;+ storm</span>}
                  {l.warn && <span className={`${styles.min} ${styles.noprint}`}>{l.warn}</span>}
                </td>
                <td>{l.done_by_name}</td>
                <td className={styles.n}>
                  {l.started_at ? `${clockOf(l.started_at, data.tz)}–` : ""}
                  {clockOf(l.done_at, data.tz)}
                  {l.minutes !== null && <span className={styles.sub}>{l.minutes} min{l.billed_minutes !== null && l.billed_minutes !== l.minutes ? `, billed ${l.billed_minutes}` : ""}</span>}
                </td>
                <td className={styles.n}>{l.excluded ? "no charge" : l.covered_by ? "covered" : fmtMoney(l.cents)}</td>
                {p.editable && (
                  <td className={styles.noprint}>
                    <LineControls line={l} active={p.active} busy={p.busy} onAct={p.onAct} />
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <div className={styles.sum}>
        <div />
        <div className={styles.total}>
          <div><span>Pushes</span><span>{counted.length}</span></div>
          <div className={styles.big}><span>Total</span><span>{fmtMoney(p.total)}</span></div>
        </div>
      </div>
    </div>
  );
}

function LineControls({ line, active, busy, onAct }: { line: Line; active: SnowClient[]; busy: boolean; onAct: (body: Record<string, unknown>, ok?: string) => Promise<boolean> }) {
  const [amt, setAmt] = useState(dollars(line.amount_cents));
  useEffect(() => setAmt(dollars(line.amount_cents)), [line.amount_cents]);
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 150 }}>
      <select
        value={line.client_id ?? ""}
        disabled={busy}
        onChange={(e) => void onAct({ action: "line_set", id: line.id, client_id: e.target.value ? Number(e.target.value) : null })}
        aria-label="Client for this push"
        title="Pick a client for just this push, or follow the spot's client"
      >
        <option value="">Spot&apos;s client</option>
        {active.map((c) => <option key={c.id} value={c.id}>{c.name} (this push only)</option>)}
      </select>
      <input
        type="text"
        inputMode="decimal"
        placeholder="amount override"
        value={amt}
        disabled={busy}
        onChange={(e) => setAmt(e.target.value)}
        onBlur={() => { if (amt !== dollars(line.amount_cents)) void onAct({ action: "line_set", id: line.id, amount: amt.trim() }); }}
        onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }}
      />
      <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
        {!line.covered_by && <button
          type="button"
          className={`${styles.btn} ${styles.sec}`}
          disabled={busy}
          title="Switch this push between the regular and the 4-inch-plus price"
          onClick={() => void onAct({ action: "line_set", id: line.id, deep: !line.is_deep })}
        >
          {line.is_deep ? 'Under 4"' : '4"+'}
        </button>}
        <button type="button" className={`${styles.btn} ${styles.sec}`} disabled={busy} onClick={() => void onAct({ action: "line_set", id: line.id, excluded: !line.excluded })}>
          {line.excluded ? "Charge it" : "No charge"}
        </button>
        <button
          type="button"
          className={`${styles.btn} ${styles.red}`}
          disabled={busy}
          onClick={() => { if (window.confirm("Delete this line? It won't be billed. The plow log keeps its record.")) void onAct({ action: "line_delete", id: line.id }, "Line deleted."); }}
        >
          Delete
        </button>
      </div>
    </div>
  );
}

/** Mark every open push on one day as a 4"+ storm (or back to under 4"), since a storm hits every spot that day. */
function DayDeep({ lines, busy, onAct }: { lines: Line[]; busy: boolean; onAct: (body: Record<string, unknown>, ok?: string) => Promise<boolean> }) {
  const days = Array.from(new Set(lines.filter((l) => l.invoice_id === null).map((l) => l.day))).sort();
  const [day, setDay] = useState(days[0] ?? "");
  useEffect(() => {
    if (!days.includes(day)) setDay(days[0] ?? "");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [days.join(",")]);
  if (days.length === 0) return null;
  const onDay = lines.filter((l) => l.day === day && l.invoice_id === null);
  const deepCount = onDay.filter((l) => l.is_deep).length;
  return (
    <div className={styles.noprint} style={{ display: "flex", gap: 8, alignItems: "flex-end", flexWrap: "wrap", margin: "0 0 12px" }} data-testid="snow-day-deep">
      <label className={styles.fl}>
        Storm day
        <select value={day} onChange={(e) => setDay(e.target.value)}>
          {days.map((d) => <option key={d} value={d}>{d}</option>)}
        </select>
      </label>
      <span className={styles.sub} style={{ paddingBottom: 8 }}>{deepCount} of {onDay.length} pushes marked 4&quot;+</span>
      <button type="button" className={`${styles.btn} ${styles.sec}`} disabled={busy || !day} onClick={() => void onAct({ action: "day_deep", date: day, deep: true }, `Every push on ${day} is now 4"+.`)}>
        Whole day 4&quot;+
      </button>
      <button type="button" className={`${styles.btn} ${styles.sec}`} disabled={busy || !day} onClick={() => void onAct({ action: "day_deep", date: day, deep: false }, `Every push on ${day} is now under 4".`)}>
        Whole day under 4&quot;
      </button>
    </div>
  );
}
