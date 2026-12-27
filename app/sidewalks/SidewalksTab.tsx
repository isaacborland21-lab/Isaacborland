"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import styles from "../graffiti/graffiti.module.css";
import extra from "./sidewalks.module.css";
import { Count, TabInk } from "../motion";
import { apiJson, lookupPlace, nearestStreet } from "../graffiti/clientUtil";
import { Elapsed, errMsg } from "../graffiti/GraffitiTab";
import { fmtDur, localDate } from "@/lib/graffiti";
import {
  Period,
  SIDEWALK_STATUS_LABEL,
  Sidewalk,
  buildSidewalkCsv,
  clockOf,
  fmtDay,
  inPeriod,
  minutesOnSite,
  periodLabel,
  periodOf,
  sameProperty,
  shiftPeriod,
  sortForReport,
  totals,
} from "@/lib/sidewalks";

// Delinquent sidewalks: the crew's replacement for the "Delinquent Sidewalk Snow Removal Property Completion Form".
// Phone flow: Use GPS (address) -> Arrived (stamps date + time arrived) -> type square feet, answer "asked to leave?" -> Done
// (stamps time left). Properties done earlier can still be typed in by hand, like the old form.
// The Report view (owner, or the sidewalks + invoice switches) totals a half-month for billing and downloads a CSV.

type Toast = (msg: string) => void;

const fmtClock = (isoStr: string | null, tz: string) =>
  isoStr ? new Date(isoStr).toLocaleTimeString("en-US", { timeZone: tz, hour: "numeric", minute: "2-digit" }) : "";
const todayIn = (tz: string) => localDate(new Date().toISOString(), tz);
const sqftText = (n: number | null) => (n === null ? "-" : `${n.toLocaleString("en-US")} sq ft`);

const ASKED_RULE =
  "If the owner asks you to leave at any point, stop work right away, figure out the square feet already done, and answer Yes below.";

function YesNo({ id, value, onChange, invalid }: { id: string; value: "" | "yes" | "no"; onChange: (v: "yes" | "no") => void; invalid?: boolean }) {
  return (
    <div className={styles.pick}>
      <span className={styles.lbl} id={`${id}-lbl`}>
        Did the owner ask you to leave before the work was done?<span className={styles.req}> *</span>
      </span>
      <div className={`${styles.opts} ${invalid ? extra.blank : ""}`} role="radiogroup" aria-labelledby={`${id}-lbl`} aria-required="true">
        {(["no", "yes"] as const).map((v) => (
          <label key={v} className={styles.opt}>
            <input type="radio" name={id} value={v} checked={value === v} onChange={() => onChange(v)} />
            <span>{v === "yes" ? "Yes" : "No"}</span>
          </label>
        ))}
      </div>
    </div>
  );
}

function SqftInput({ id, value, onChange, invalid }: { id: string; value: string; onChange: (v: string) => void; invalid?: boolean }) {
  return (
    <>
      <label className={styles.lbl} htmlFor={id}>
        Square feet of sidewalk cleared<span className={styles.req}> *</span>
      </label>
      <input
        id={id}
        type="text"
        inputMode="numeric"
        placeholder="e.g. 450"
        maxLength={12}
        value={value}
        className={invalid ? extra.blank : undefined}
        aria-invalid={invalid || undefined}
        onChange={(e) => onChange(e.target.value)}
      />
      <div className={styles.hint}>The whole sidewalk, or up to where you stopped if you were asked to leave.</div>
    </>
  );
}

function NotesInput({ id, value, onChange }: { id: string; value: string; onChange: (v: string) => void }) {
  return (
    <>
      <label className={styles.lbl} htmlFor={id}>
        Other notes
      </label>
      <textarea id={id} maxLength={2000} placeholder="Had to salt and come back later, need Toolcat, etc." value={value} onChange={(e) => onChange(e.target.value)} />
    </>
  );
}

/* ======================================================================
   Main tab
   ====================================================================== */

export default function SidewalksTab({ isOwner }: { isOwner: boolean }) {
  const [rows, setRows] = useState<Sidewalk[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [truncated, setTruncated] = useState(false);
  const [canReport, setCanReport] = useState(false);
  const [tz, setTz] = useState("America/Denver");
  const [view, setView] = useState<"log" | "list" | "report">("log");
  const [openId, setOpenId] = useState<number | null>(null);
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const toastTimer = useRef<number | undefined>(undefined);
  // Bumped on every save or delete here. A background refresh that started before one is thrown away, so a slow
  // poll can't bring back the old copy (a property you just tapped Done on popping back up as On site).
  const changeSeq = useRef(0);

  const toast = useCallback<Toast>((msg) => {
    setToastMsg(msg);
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToastMsg(null), 4000);
  }, []);
  useEffect(() => () => window.clearTimeout(toastTimer.current), []);

  const load = useCallback(
    async (quiet = false) => {
      const seq = changeSeq.current;
      try {
        const data = await apiJson<{ rows: Sidewalk[]; truncated: boolean; canReport: boolean; tz: string }>("/api/sidewalks");
        if (seq !== changeSeq.current) return; // something was saved meanwhile; the next refresh brings it
        setRows(data.rows);
        setTruncated(data.truncated === true);
        setCanReport(data.canReport === true);
        if (data.tz) setTz(data.tz);
      } catch (e) {
        if (!quiet) toast(errMsg(e));
      }
      setLoaded(true);
    },
    [toast],
  );

  // first load, then keep fresh when the phone wakes up or every 15 seconds (so crews see what the others cleared)
  useEffect(() => {
    void load();
    const refresh = () => {
      if (document.visibilityState === "visible") void load(true);
    };
    const timer = window.setInterval(refresh, 15_000);
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("online", refresh);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("online", refresh);
    };
  }, [load]);

  const upsert = useCallback((r: Sidewalk) => {
    changeSeq.current += 1;
    setRows((prev) => (prev.some((x) => x.id === r.id) ? prev.map((x) => (x.id === r.id ? r : x)) : [r, ...prev]));
  }, []);

  const today = todayIn(tz);
  const stats = useMemo(() => {
    const p = periodOf(today);
    const t = totals(rows.filter((r) => inPeriod(r.work_date, p)));
    return { ...t, today: rows.filter((r) => r.status === "done" && r.work_date === today).length };
  }, [rows, today]);

  const myOnSite = rows.filter((r) => r.status === "on_site" && r.mine);
  const opened = openId !== null ? rows.find((r) => r.id === openId) ?? null : null;

  return (
    <div className={styles.root} data-testid="sidewalks-tab">
      <div className={styles.head}>
        <h2 className={styles.title}>Delinquent sidewalks</h2>
      </div>

      <div className={styles.stats}>
        <div className={`${styles.chip} ${styles.cRemoved}`}>
          <b><Count value={stats.today} /></b>
          <span>Done today</span>
        </div>
        <div className={styles.chip}>
          <b><Count value={stats.properties} /></b>
          <span>This period</span>
        </div>
        <div className={styles.chip}>
          <b><Count value={stats.sqft} format={(n) => n.toLocaleString("en-US")} /></b>
          <span>Sq ft (period)</span>
        </div>
        <div className={`${styles.chip} ${styles.cReported}`}>
          <b><Count value={stats.askedToLeave} /></b>
          <span>Asked to leave</span>
        </div>
      </div>

      <nav className={styles.subnav} aria-label="Sidewalk views">
        {(
          [
            ["log", "Log"],
            ["list", "List"],
            ...(canReport ? ([["report", "Report"]] as const) : []),
          ] as const
        ).map(([v, text]) => (
          <button key={v} type="button" className={view === v ? styles.on : undefined} aria-pressed={view === v} onClick={() => setView(v)}>
            {text}
          </button>
        ))}
        <TabInk on={view} />
      </nav>

      <section hidden={view !== "log"} aria-label="Log a property">
        {myOnSite.map((r) => (
          <OnSiteCard key={r.id} row={r} tz={tz} toast={toast} onSaved={upsert} onEdit={() => setOpenId(r.id)} />
        ))}
        <ArriveForm rows={rows} tz={tz} busyElsewhere={myOnSite.length > 0} toast={toast} onCreated={upsert} />
      </section>

      <section hidden={view !== "list"} aria-label="Sidewalk list">
        <ListView rows={rows} tz={tz} loaded={loaded} onOpen={setOpenId} />
        {truncated && <div className={styles.note}>Showing the newest 900 properties.</div>}
      </section>

      {canReport && view === "report" && <ReportView tz={tz} toast={toast} />}

      {opened && (
        <EditSheet
          key={opened.id}
          row={opened}
          tz={tz}
          canDelete={isOwner || opened.mine === true}
          toast={toast}
          onClose={() => setOpenId(null)}
          onSaved={upsert}
          onDeleted={(id) => {
            changeSeq.current += 1;
            setRows((prev) => prev.filter((x) => x.id !== id));
          }}
        />
      )}

      {toastMsg && (
        <div className={styles.toast} role="status">
          {toastMsg}
        </div>
      )}
    </div>
  );
}

/* ======================================================================
   On site: finish the property
   ====================================================================== */

function OnSiteCard({ row, tz, toast, onSaved, onEdit }: { row: Sidewalk; tz: string; toast: Toast; onSaved: (r: Sidewalk) => void; onEdit: () => void }) {
  const [sqft, setSqft] = useState("");
  const [asked, setAsked] = useState<"" | "yes" | "no">("");
  const [notes, setNotes] = useState(row.notes ?? "");
  const [showErr, setShowErr] = useState(false);
  const [busy, setBusy] = useState(false);

  async function finish() {
    if (busy) return;
    const missing = [!sqft.trim() ? "the square feet" : "", !asked ? "whether you were asked to leave" : ""].filter(Boolean);
    if (missing.length) {
      setShowErr(true);
      toast(`Fill in ${missing.join(" and ")} first.`);
      return;
    }
    setBusy(true);
    try {
      const { row: saved } = await apiJson<{ row: Sidewalk }>(`/api/sidewalks/${row.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ act: "finish", sqft, asked_to_leave: asked, notes }),
      });
      onSaved(saved);
      toast(`Done · ${saved.address}`);
    } catch (e) {
      toast(`Not saved: ${errMsg(e)}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={extra.onsite} data-testid="onsite-card">
      <div className={extra.onsiteTop}>
        <div style={{ minWidth: 0 }}>
          <div className={styles.small}>On site since {fmtClock(row.arrived_at, tz)}</div>
          <h3>{row.address}</h3>
        </div>
        {row.arrived_at && <Elapsed start={row.arrived_at} className={styles.timer} />}
      </div>
      <p className={extra.askNote}>{ASKED_RULE}</p>
      <SqftInput id={`sw-sq-${row.id}`} value={sqft} onChange={setSqft} invalid={showErr && !sqft.trim()} />
      <YesNo id={`sw-ask-${row.id}`} value={asked} onChange={setAsked} invalid={showErr && !asked} />
      <NotesInput id={`sw-notes-${row.id}`} value={notes} onChange={setNotes} />
      <button type="button" className={`${styles.photobtn} ${styles.go} ${extra.bigBtn} ${busy ? styles.busy : ""}`} disabled={busy} onClick={() => void finish()} data-testid="finish">
        Done – I left
        <small>Saves the time you left</small>
      </button>
      <div style={{ textAlign: "center", marginTop: 8 }}>
        <button type="button" className={styles.linkbtn} onClick={onEdit}>
          Wrong address or arrival time? Edit
        </button>
      </div>
    </div>
  );
}

/* ======================================================================
   Arrive at a property (or type one in after the fact)
   ====================================================================== */

function ArriveForm({
  rows,
  tz,
  busyElsewhere,
  toast,
  onCreated,
}: {
  rows: Sidewalk[];
  tz: string;
  busyElsewhere: boolean;
  toast: Toast;
  onCreated: (r: Sidewalk) => void;
}) {
  const [address, setAddress] = useState("");
  const [pin, setPin] = useState<{ lat: number; lng: number } | null>(null);
  const [hint, setHint] = useState("");
  const [gpsBusy, setGpsBusy] = useState(false);
  const [busy, setBusy] = useState(false);
  const [showErr, setShowErr] = useState(false);
  // typed in after the fact
  const [day, setDay] = useState("");
  const [arrived, setArrived] = useState("");
  const [left, setLeft] = useState("");
  const [sqft, setSqft] = useState("");
  const [asked, setAsked] = useState<"" | "yes" | "no">("");
  const [notes, setNotes] = useState("");
  const [manual, setManual] = useState(false);

  const today = todayIn(tz);
  const dups = address.trim() ? sameProperty(address, manual && day ? day : today, rows) : [];

  function useGps() {
    if (!navigator.geolocation) return setHint("GPS is not available here. Type the address.");
    setGpsBusy(true);
    setHint("Getting your GPS location...");
    navigator.geolocation.getCurrentPosition(
      async (p) => {
        const { latitude: lat, longitude: lng } = p.coords;
        setPin({ lat, lng });
        let place: string | null = null;
        try {
          place = await nearestStreet(lat, lng);
        } catch {
          /* fall back below */
        }
        if (!place) place = await lookupPlace(lat, lng);
        setGpsBusy(false);
        if (place) {
          setAddress(place);
          setHint("Check the house number. GPS can be a few doors off.");
        } else setHint("Location saved, but no address found. Type it in.");
      },
      () => {
        setGpsBusy(false);
        setHint("No GPS. Allow location access, or just type the address.");
      },
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 10000 },
    );
  }

  function reset() {
    setAddress("");
    setPin(null);
    setHint("");
    setShowErr(false);
    setDay("");
    setArrived("");
    setLeft("");
    setSqft("");
    setAsked("");
    setNotes("");
  }

  async function create(mode: "arrive" | "done") {
    if (busy) return;
    const missing =
      mode === "arrive"
        ? [!address.trim() ? "the address" : ""]
        : [
            !address.trim() ? "the address" : "",
            !day ? "the date" : "",
            !arrived ? "the time arrived" : "",
            !left ? "the time left" : "",
            !sqft.trim() ? "the square feet" : "",
            !asked ? "whether you were asked to leave" : "",
          ];
    const need = missing.filter(Boolean);
    if (need.length) {
      setShowErr(true);
      toast(`Fill in ${need.join(", ")} first.`);
      return;
    }
    setBusy(true);
    try {
      const body: Record<string, string> = { mode, address, notes };
      if (pin) {
        body.lat = String(pin.lat);
        body.lng = String(pin.lng);
      }
      if (mode === "done") Object.assign(body, { work_date: day, arrived, left, sqft, asked_to_leave: asked });
      const { row } = await apiJson<{ row: Sidewalk }>("/api/sidewalks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      reset();
      onCreated(row);
      toast(mode === "arrive" ? `Arrived at ${row.address}` : `Saved · ${row.address}`);
    } catch (e) {
      toast(`Not saved: ${errMsg(e)}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div data-testid="arrive-form">
      {busyElsewhere && <h3 style={{ margin: "6px 0 10px", fontSize: 16 }}>Next property</h3>}
      <label className={styles.lbl} htmlFor="sw-addr">
        Address of property<span className={styles.req}> *</span>
      </label>
      <div className={styles.loc}>
        <input
          id="sw-addr"
          type="text"
          maxLength={200}
          placeholder="e.g. 412 S Willson Ave"
          autoComplete="off"
          value={address}
          className={showErr && !address.trim() ? extra.blank : undefined}
          onChange={(e) => setAddress(e.target.value)}
        />
        <button type="button" className={`${styles.btn} ${styles.sec}`} disabled={gpsBusy} onClick={useGps} data-testid="use-gps">
          {gpsBusy ? "..." : "Use GPS"}
        </button>
      </div>
      {hint && <div className={styles.hint}>{hint}</div>}

      {dups.length > 0 && (
        <div className={extra.warn} role="alert" data-testid="dup-warning">
          <b>Already logged this period:</b>{" "}
          {dups
            .slice(0, 3)
            .map((d) => `${fmtDay(d.work_date)} by ${d.done_by_name || d.created_by_name || "crew"}` + (d.status === "on_site" ? " (still on site)" : d.sqft !== null ? `, ${sqftText(d.sqft)}` : ""))
            .join("; ")}
          . Make sure this isn't a repeat before you start.
        </div>
      )}

      {!manual && (
        <button type="button" className={`${styles.photobtn} ${extra.bigBtn} ${busy ? styles.busy : ""}`} disabled={busy} onClick={() => void create("arrive")} data-testid="arrive">
          Arrived
          <small>Saves today&apos;s date and the time you got here</small>
        </button>
      )}

      <details className={styles.details} open={manual} onToggle={(e) => setManual((e.currentTarget as HTMLDetailsElement).open)}>
        <summary>Already finished? Type it in like the old form</summary>
        <label className={styles.lbl} htmlFor="sw-day">
          Date of removal<span className={styles.req}> *</span>
        </label>
        <input id="sw-day" type="date" max={today} value={day} className={showErr && !day ? extra.blank : undefined} onChange={(e) => setDay(e.target.value)} />
        <div className={extra.times}>
          <div>
            <label className={styles.lbl} htmlFor="sw-arr">
              Time arrived<span className={styles.req}> *</span>
            </label>
            <input id="sw-arr" type="time" className={`${extra.time} ${showErr && !arrived ? extra.blank : ""}`} value={arrived} onChange={(e) => setArrived(e.target.value)} />
          </div>
          <div>
            <label className={styles.lbl} htmlFor="sw-left">
              Time left<span className={styles.req}> *</span>
            </label>
            <input id="sw-left" type="time" className={`${extra.time} ${showErr && !left ? extra.blank : ""}`} value={left} onChange={(e) => setLeft(e.target.value)} />
          </div>
        </div>
        <SqftInput id="sw-sq" value={sqft} onChange={setSqft} invalid={showErr && !sqft.trim()} />
        <YesNo id="sw-ask" value={asked} onChange={setAsked} invalid={showErr && !asked} />
        <p className={extra.askNote}>{ASKED_RULE}</p>
        <NotesInput id="sw-notes" value={notes} onChange={setNotes} />
        <button type="button" className={`${styles.btn} ${styles.block}`} style={{ marginTop: 14 }} disabled={busy} onClick={() => void create("done")} data-testid="save-done">
          Save finished property
        </button>
      </details>

      <p className={styles.hint} style={{ marginTop: 14 }}>
        Don&apos;t log a property if the owner already cleared the sidewalk. This list is used for billing.
      </p>
    </div>
  );
}

/* ======================================================================
   List
   ====================================================================== */

function ListView({ rows, tz, loaded, onOpen }: { rows: Sidewalk[]; tz: string; loaded: boolean; onOpen: (id: number) => void }) {
  const [range, setRange] = useState<"this" | "last" | "all">("this");
  const [q, setQ] = useState("");
  const today = todayIn(tz);
  const shown = useMemo(() => {
    const cur = periodOf(today);
    const p: Period | null = range === "this" ? cur : range === "last" ? shiftPeriod(cur, -1) : null;
    const s = q.trim().toLowerCase();
    return rows
      .filter(
        (r) =>
          (!p || inPeriod(r.work_date, p)) &&
          (!s || `${r.address} ${r.notes ?? ""} ${r.created_by_name ?? ""} ${r.done_by_name ?? ""}`.toLowerCase().includes(s)),
      )
      // newest first, also for a property just typed in with an earlier date (it used to land on top)
      .sort((a, b) => b.work_date.localeCompare(a.work_date) || (b.arrived_at ?? "").localeCompare(a.arrived_at ?? "") || b.id - a.id);
  }, [rows, range, q, today]);

  return (
    <>
      <div className={styles.filters}>
        <select aria-label="Which period" value={range} onChange={(e) => setRange(e.target.value as "this" | "last" | "all")}>
          <option value="this">This half-month</option>
          <option value="last">Last half-month</option>
          <option value="all">Everything</option>
        </select>
        <input type="text" aria-label="Search" placeholder="Search address / notes / crew" value={q} onChange={(e) => setQ(e.target.value)} />
      </div>
      {!loaded ? (
        <div className={styles.empty}>Loading…</div>
      ) : shown.length === 0 ? (
        <div className={styles.empty}>{rows.length ? "Nothing here for that period." : "No properties logged yet. Tap Log."}</div>
      ) : (
        shown.map((r) => {
          const min = minutesOnSite(r);
          return (
            <button key={r.id} type="button" className={styles.card} data-testid="sidewalk-card" onClick={() => onOpen(r.id)}>
              <div>
                <span className={`${styles.badge} ${r.status === "done" ? styles.bRemoved : styles.bInProgress}`}>{SIDEWALK_STATUS_LABEL[r.status]}</span>
                {r.asked_to_leave && (
                  <span className={`${styles.badge} ${styles.bReported}`} style={{ marginLeft: 6 }}>
                    Asked to leave
                  </span>
                )}
                <div className={styles.cardTitle}>{r.address}</div>
                <div className={styles.cardMeta}>
                  {[fmtDay(r.work_date), r.arrived_at ? `${fmtClock(r.arrived_at, tz)}${r.left_at ? `–${fmtClock(r.left_at, tz)}` : ""}` : "", min !== null ? fmtDur(min) : "", r.sqft !== null ? sqftText(r.sqft) : ""]
                    .filter(Boolean)
                    .join(" · ")}
                </div>
                <div className={styles.cardMeta}>{r.status === "done" && r.done_by_name ? `Done by ${r.done_by_name}` : r.created_by_name ? `Logged by ${r.created_by_name}` : ""}</div>
              </div>
            </button>
          );
        })
      )}
    </>
  );
}

/* ======================================================================
   Edit one property
   ====================================================================== */

function EditSheet({
  row,
  tz,
  canDelete,
  toast,
  onClose,
  onSaved,
  onDeleted,
}: {
  row: Sidewalk;
  tz: string;
  canDelete: boolean;
  toast: Toast;
  onClose: () => void;
  onSaved: (r: Sidewalk) => void;
  onDeleted: (id: number) => void;
}) {
  const done = row.status === "done";
  const [address, setAddress] = useState(row.address);
  const [day, setDay] = useState(row.work_date);
  const [arrived, setArrived] = useState(clockOf(row.arrived_at, tz));
  const [left, setLeft] = useState(clockOf(row.left_at, tz));
  const [sqft, setSqft] = useState(row.sqft === null ? "" : String(row.sqft));
  const [asked, setAsked] = useState<"" | "yes" | "no">(row.asked_to_leave === null ? "" : row.asked_to_leave ? "yes" : "no");
  const [notes, setNotes] = useState(row.notes ?? "");
  const [busy, setBusy] = useState(false);

  async function send(body: Record<string, string>, ok: string, close = true) {
    if (busy) return;
    setBusy(true);
    try {
      const { row: saved } = await apiJson<{ row: Sidewalk }>(`/api/sidewalks/${row.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      onSaved(saved);
      toast(ok);
      if (close) onClose();
    } catch (e) {
      toast(`Not saved: ${errMsg(e)}`);
    } finally {
      setBusy(false);
    }
  }

  function save() {
    const body: Record<string, string> = { address, notes, sqft, asked_to_leave: asked };
    // Only send the date and times when they changed. Sending them unchanged rebuilt both times from the
    // minute shown, which dropped the seconds and could shift "minutes on site" by one on a notes-only edit.
    if (day !== row.work_date) body.work_date = day;
    if (arrived !== clockOf(row.arrived_at, tz)) body.arrived = arrived;
    if (done && left !== clockOf(row.left_at, tz)) body.left = left;
    void send(body, "Saved");
  }

  async function remove() {
    if (busy || !window.confirm(`Delete ${row.address} (${fmtDay(row.work_date)})? This can't be undone.`)) return;
    setBusy(true);
    try {
      await apiJson(`/api/sidewalks/${row.id}`, { method: "DELETE" });
      onDeleted(row.id);
      toast("Deleted");
      onClose();
    } catch (e) {
      toast(`Not deleted: ${errMsg(e)}`);
      setBusy(false);
    }
  }

  const nav = row.lat !== null && row.lng !== null ? `${row.lat},${row.lng}` : encodeURIComponent(`${row.address}, MT`);

  return (
    <div
      className={styles.overlay}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className={styles.sheet} role="dialog" aria-modal="true" aria-label="Property details">
        <span className={`${styles.badge} ${done ? styles.bRemoved : styles.bInProgress}`}>{SIDEWALK_STATUS_LABEL[row.status]}</span>
        <h2>{row.address}</h2>
        <div className={styles.small}>
          {[row.created_by_name ? `Logged by ${row.created_by_name}` : "", done && row.done_by_name ? `Done by ${row.done_by_name}` : ""].filter(Boolean).join(" · ")}
          {" · "}
          <a href={`https://www.google.com/maps/search/?api=1&query=${nav}`} target="_blank" rel="noreferrer" style={{ color: "var(--accent)" }}>
            Map
          </a>
        </div>

        <label className={styles.lbl} htmlFor="se-addr">
          Address of property
        </label>
        <input id="se-addr" type="text" maxLength={200} value={address} onChange={(e) => setAddress(e.target.value)} />

        <label className={styles.lbl} htmlFor="se-day">
          Date of removal
        </label>
        <input id="se-day" type="date" value={day} onChange={(e) => setDay(e.target.value)} />

        <div className={extra.times}>
          <div>
            <label className={styles.lbl} htmlFor="se-arr">
              Time arrived
            </label>
            <input id="se-arr" type="time" className={extra.time} value={arrived} onChange={(e) => setArrived(e.target.value)} />
          </div>
          {done && (
            <div>
              <label className={styles.lbl} htmlFor="se-left">
                Time left
              </label>
              <input id="se-left" type="time" className={extra.time} value={left} onChange={(e) => setLeft(e.target.value)} />
            </div>
          )}
        </div>

        <SqftInput id="se-sq" value={sqft} onChange={setSqft} />
        <YesNo id="se-ask" value={asked} onChange={setAsked} />
        <NotesInput id="se-notes" value={notes} onChange={setNotes} />

        <div className={styles.row} style={{ marginTop: 16 }}>
          <button type="button" className={styles.btn} disabled={busy} onClick={save} data-testid="save-changes">
            Save
          </button>
          <button type="button" className={`${styles.btn} ${styles.sec}`} onClick={onClose}>
            Close
          </button>
        </div>

        {done ? (
          <div style={{ textAlign: "center", marginTop: 10 }}>
            <button type="button" className={styles.linkbtn} disabled={busy} onClick={() => void send({ act: "reopen" }, "Back to on site", true)}>
              Tapped Done by mistake? Put it back to On site
            </button>
          </div>
        ) : (
          <button
            type="button"
            className={`${styles.btn} ${styles.block}`}
            style={{ marginTop: 10 }}
            disabled={busy}
            onClick={() => void send({ act: "finish", address, sqft, asked_to_leave: asked, notes }, "Done")}
          >
            Mark done (time left = now)
          </button>
        )}

        {canDelete && (
          <button type="button" className={`${styles.btn} ${styles.danger} ${styles.block}`} style={{ marginTop: 16 }} disabled={busy} onClick={() => void remove()}>
            Delete
          </button>
        )}
      </div>
    </div>
  );
}

/* ======================================================================
   Report (half-month totals + CSV for billing)
   ====================================================================== */

function ReportView({ tz, toast }: { tz: string; toast: Toast }) {
  const [period, setPeriod] = useState<Period>(() => periodOf(todayIn(tz)));
  const [rows, setRows] = useState<Sidewalk[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadErr, setLoadErr] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    // Clear the old period first. Before, the last period's rows stayed on screen (and in the CSV) under the new
    // period's name while it loaded, or for good if the load failed.
    setRows(null);
    setLoadErr(null);
    setLoading(true);
    apiJson<{ rows: Sidewalk[] }>(`/api/sidewalks?from=${period.from}&to=${period.to}`)
      .then((d) => {
        if (live) setRows(d.rows);
      })
      .catch((e) => {
        if (live) {
          setLoadErr(errMsg(e));
          toast(errMsg(e));
        }
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [period.from, period.to, toast]);

  const done = useMemo(() => sortForReport((rows ?? []).filter((r) => r.status === "done")), [rows]);
  const stillOnSite = (rows ?? []).filter((r) => r.status === "on_site").length;
  const t = totals(done);

  function download() {
    const csv = buildSidewalkCsv(done, tz);
    const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `delinquent-sidewalks_${period.from}_to_${period.to}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  return (
    <section aria-label="Sidewalk report" data-testid="sidewalk-report">
      <div className={`${extra.periodBar} ${extra.noPrint}`}>
        <button type="button" className={`${styles.btn} ${styles.sec}`} style={{ minHeight: 40, padding: "8px 14px" }} onClick={() => setPeriod((p) => shiftPeriod(p, -1))} aria-label="Previous half-month">
          ◀
        </button>
        <b>{periodLabel(period)}</b>
        <button type="button" className={`${styles.btn} ${styles.sec}`} style={{ minHeight: 40, padding: "8px 14px" }} onClick={() => setPeriod((p) => shiftPeriod(p, 1))} aria-label="Next half-month">
          ▶
        </button>
      </div>
      <h3 style={{ margin: "0 0 10px" }}>Delinquent sidewalk snow removal · {periodLabel(period)}</h3>

      <div className={styles.stats}>
        <div className={styles.chip}>
          <b>{t.properties}</b>
          <span>Properties</span>
        </div>
        <div className={styles.chip}>
          <b>{t.sqft.toLocaleString("en-US")}</b>
          <span>Sq ft</span>
        </div>
        <div className={styles.chip}>
          <b>{fmtDur(t.minutes) || "0 min"}</b>
          <span>On site</span>
        </div>
        <div className={`${styles.chip} ${styles.cReported}`}>
          <b>{t.askedToLeave}</b>
          <span>Asked to leave</span>
        </div>
      </div>

      {stillOnSite > 0 && (
        <div className={extra.warn}>
          {stillOnSite} {stillOnSite === 1 ? "property is" : "properties are"} still marked On site in this period and left out below. Have the crew tap Done (or fix it in the List).
        </div>
      )}

      {loadErr && rows === null ? (
        <div className={styles.empty}>Couldn&apos;t load this period: {loadErr}</div>
      ) : loading || rows === null ? (
        <div className={styles.empty}>Loading…</div>
      ) : done.length === 0 ? (
        <div className={styles.empty}>No finished properties in this period.</div>
      ) : (
        <div className={extra.tableWrap}>
          <table className={extra.table}>
            <thead>
              <tr>
                <th>Date</th>
                <th>Address</th>
                <th>Arrived</th>
                <th>Left</th>
                <th className={extra.num}>Sq ft</th>
                <th>Asked to leave</th>
                <th>Notes</th>
                <th>Done by</th>
              </tr>
            </thead>
            <tbody>
              {done.map((r) => (
                <tr key={r.id}>
                  <td style={{ whiteSpace: "nowrap" }}>{fmtDay(r.work_date)}</td>
                  <td>{r.address}</td>
                  <td style={{ whiteSpace: "nowrap" }}>{fmtClock(r.arrived_at, tz)}</td>
                  <td style={{ whiteSpace: "nowrap" }}>{fmtClock(r.left_at, tz)}</td>
                  <td className={extra.num}>{r.sqft === null ? "" : r.sqft.toLocaleString("en-US")}</td>
                  <td className={r.asked_to_leave ? extra.yes : undefined}>{r.asked_to_leave === null ? "" : r.asked_to_leave ? "Yes" : "No"}</td>
                  <td>{r.notes ?? ""}</td>
                  <td>{r.done_by_name || r.created_by_name || ""}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <td colSpan={4}>Total · {t.properties} properties</td>
                <td className={extra.num}>{t.sqft.toLocaleString("en-US")}</td>
                <td>{t.askedToLeave} yes</td>
                <td colSpan={2} />
              </tr>
            </tfoot>
          </table>
        </div>
      )}

      <div className={`${styles.row} ${extra.noPrint}`} style={{ marginTop: 12 }}>
        <button type="button" className={styles.btn} disabled={rows === null || loading || done.length === 0} onClick={download} data-testid="download-csv">
          Download CSV
        </button>
        <button type="button" className={`${styles.btn} ${styles.sec}`} disabled={rows === null || loading || done.length === 0} onClick={() => window.print()}>
          Print / PDF
        </button>
      </div>
    </section>
  );
}
