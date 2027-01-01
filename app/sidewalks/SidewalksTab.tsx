"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import styles from "../graffiti/graffiti.module.css";
import extra from "./sidewalks.module.css";
import { Count, TabInk } from "../motion";
import { PhotoViewer, ViewerPhoto } from "../PhotoViewer";
import { SheetTop, useSwipeClose } from "../swipeClose";
import { apiJson, geocodeAddress, lookupPlace, nearestStreet, shrinkPhoto } from "../graffiti/clientUtil";
import { Elapsed, PhotoButton, errMsg } from "../graffiti/GraffitiTab";
import { MorePhotos } from "./MorePhotos";
import { TodoCard, TodoView, Todos, useTodos } from "./TodoList";
import { fmtDur, localDate } from "@/lib/graffiti";
import { isOpen } from "@/lib/sidewalkTodos";
import {
  JOB_STATUSES,
  JOB_STATUS_LABEL,
  JobStatus,
  MAX_SECTIONS,
  Period,
  SIDEWALK_STATUS_LABEL,
  Section,
  Sidewalk,
  SidewalkPhoto,
  addressKey,
  buildSidewalkCsv,
  clockOf,
  fmtDay,
  inPeriod,
  jobStatusText,
  minutesAway,
  minutesOnSite,
  parseSections,
  pausedSince,
  periodLabel,
  periodOf,
  sameProperty,
  seasonOf,
  sectionsText,
  shiftPeriod,
  sortForReport,
  totals,
  workedMs,
} from "@/lib/sidewalks";

// Delinquent sidewalks: the crew's replacement for the "Delinquent Sidewalk Snow Removal Property Completion Form".
// Phone flow: Use GPS (address) -> before photo (= Arrived: stamps date + time arrived) -> length x width for each piece
// of sidewalk, answer "asked to leave?" -> after photo (= Done: stamps time left). Properties done earlier can still be
// typed in by hand, like the old form (with both photos from the phone).
// To do: addresses the owner pasted in; the crew report each one clear or not clear first (see TodoList.tsx).
// Leaving before it's finished? Pause stops the clock and keeps what was typed; Resume starts it again.
// The Report view (owner, or the sidewalks + invoice switches) totals a half-month for billing, downloads a CSV, and
// downloads a .kml file of the pins + photos for Google My Maps.

type Toast = (msg: string) => void;

const fmtClock = (isoStr: string | null, tz: string) =>
  isoStr ? new Date(isoStr).toLocaleTimeString("en-US", { timeZone: tz, hour: "numeric", minute: "2-digit" }) : "";
const todayIn = (tz: string) => localDate(new Date().toISOString(), tz);
/** "2:10 PM", or "Dec 27, 2:10 PM" when that was another day. */
const fmtWhen = (isoStr: string, tz: string) => {
  const day = localDate(isoStr, tz);
  return (day === todayIn(tz) ? "" : `${fmtDay(day)}, `) + fmtClock(isoStr, tz);
};
/** Time worked so far, not counting time away: "45 min". */
const workedText = (r: Sidewalk) => fmtDur(Math.round(workedMs(r, Date.now()) / 60_000)) || "0 min";
/** The start time that makes the running clock show time worked (arrival, moved later by the time away). */
const clockStart = (r: Sidewalk) => new Date(Date.now() - workedMs(r, Date.now())).toISOString();
const statusLabel = (r: Sidewalk) => (pausedSince(r) ? "Paused" : SIDEWALK_STATUS_LABEL[r.status]);
const sidewalkPhoto = (name: string | null | undefined) => (name ? `/api/sidewalks/photo/${encodeURIComponent(name)}` : null);
const sqftText = (n: number | null) => (n === null ? "-" : `${n.toLocaleString("en-US")} sq ft`);

const ASKED_RULE =
  "If the owner asks you to leave at any point, stop work right away, measure only what you already cleared, and answer Yes below.";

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

/* ---------- Job status: what the crew did there (cleared, salted...) ---------- */

/** One tap picks a status; tapping the one already picked clears it. Optional, never needed for Done. */
function JobStatusPick({ id, value, onChange, disabled }: { id: string; value: JobStatus | null; onChange: (v: JobStatus | null) => void; disabled?: boolean }) {
  return (
    <div className={styles.pick} data-testid="job-status">
      <span className={styles.lbl} id={`${id}-lbl`}>
        Job status
      </span>
      <div className={styles.opts} role="radiogroup" aria-labelledby={`${id}-lbl`}>
        {JOB_STATUSES.map((v) => (
          <label key={v} className={styles.opt}>
            <input
              type="radio"
              name={id}
              value={v}
              checked={value === v}
              disabled={disabled}
              onChange={() => onChange(v)}
              onClick={() => {
                if (value === v) onChange(null);
              }}
            />
            <span>{JOB_STATUS_LABEL[v]}</span>
          </label>
        ))}
      </div>
    </div>
  );
}

/* ---------- Measurements: length x width boxes, add more sections ---------- */

type SecRow = { l: string; w: string };
const blankSecs = (): SecRow[] => [{ l: "", w: "" }];
const secsFrom = (s: Section[] | null): SecRow[] => (s && s.length ? s.map((x) => ({ l: String(x.l), w: String(x.w) })) : blankSecs());
const secsJson = (rows: SecRow[]) => JSON.stringify(rows);
const secsBlank = (rows: SecRow[]) => rows.every((r) => !r.l.trim() && !r.w.trim());
/** The total, or null while a box is missing or not a number (or nothing is filled in). */
function secsTotal(rows: SecRow[]): number | null {
  const p = parseSections(secsJson(rows));
  return p.ok && p.sections.length > 0 ? p.sqft : null;
}
function rowArea(r: SecRow): number | null {
  const p = parseSections(JSON.stringify([r]));
  return p.ok && p.sections.length === 1 ? Math.round(p.sections[0].l * p.sections[0].w * 10) / 10 : null;
}

function SectionsInput({
  idp,
  rows,
  setRows,
  invalid,
  legacySqft,
}: {
  idp: string;
  rows: SecRow[];
  setRows: (r: SecRow[]) => void;
  invalid?: boolean;
  /** a property saved before measurements existed: its single total, kept unless boxes are filled in */
  legacySqft?: number | null;
}) {
  const total = secsTotal(rows);
  const set = (i: number, k: "l" | "w", v: string) => setRows(rows.map((r, j) => (j === i ? { ...r, [k]: v } : r)));
  return (
    <div data-testid="sections">
      <span className={styles.lbl}>
        Sidewalk cleared, in feet<span className={styles.req}> *</span>
      </span>
      {rows.map((r, i) => {
        const a = rowArea(r);
        const bad = invalid && (!r.l.trim() || !r.w.trim() || a === null) && !(rows.length > 1 && !r.l.trim() && !r.w.trim());
        return (
          <div key={i} className={extra.secRow}>
            <input
              type="text"
              inputMode="decimal"
              aria-label={`Section ${i + 1} length (ft)`}
              placeholder="Length"
              maxLength={8}
              value={r.l}
              className={bad && !r.l.trim() ? extra.blank : undefined}
              onChange={(e) => set(i, "l", e.target.value)}
              data-testid={`sec-l-${i}`}
            />
            <span className={extra.xSign} aria-hidden="true">
              ×
            </span>
            <input
              type="text"
              inputMode="decimal"
              aria-label={`Section ${i + 1} width (ft)`}
              placeholder="Width"
              maxLength={8}
              value={r.w}
              className={bad && !r.w.trim() ? extra.blank : undefined}
              onChange={(e) => set(i, "w", e.target.value)}
              data-testid={`sec-w-${i}`}
            />
            <span className={extra.secArea}>{a === null ? "" : `${a.toLocaleString("en-US")} sq ft`}</span>
            {rows.length > 1 ? (
              <button type="button" className={extra.secDel} aria-label={`Remove section ${i + 1}`} onClick={() => setRows(rows.filter((_, j) => j !== i))}>
                ✕
              </button>
            ) : (
              <span />
            )}
          </div>
        );
      })}
      <div className={extra.secFoot}>
        <button
          type="button"
          className={`${styles.btn} ${styles.sec}`}
          style={{ minHeight: 40, padding: "8px 14px" }}
          disabled={rows.length >= MAX_SECTIONS}
          onClick={() => setRows([...rows, { l: "", w: "" }])}
          data-testid="add-section"
        >
          + Add section
        </button>
        <b data-testid="sec-total">{total !== null ? `Total ${total.toLocaleString("en-US")} sq ft` : legacySqft != null && secsBlank(rows) ? `Saved as ${legacySqft.toLocaleString("en-US")} sq ft` : ""}</b>
      </div>
      <div className={styles.hint}>
        One section per straight piece of sidewalk (a corner lot is usually two: front and side).
        {legacySqft != null && secsBlank(rows) ? " This one was saved as a single number; fill in the boxes to replace it." : " If you were asked to leave, measure only what you cleared, or leave it blank if you hadn't started."}
      </div>
    </div>
  );
}

/** A picked photo for the type-it-in form (camera or phone library). */
function PickPhoto({ label, file, onFile, invalid, testid }: { label: string; file: File | null; onFile: (f: File | null) => void; invalid?: boolean; testid: string }) {
  return (
    <label className={`${styles.addBtn} ${invalid && !file ? extra.blank : ""}`} style={{ display: "block", marginTop: 10 }}>
      <input
        type="file"
        accept="image/*"
        data-testid={testid}
        onChange={(e) => {
          const f = e.target.files?.[0] ?? null;
          e.target.value = "";
          onFile(f);
        }}
      />
      {file ? `✓ ${label} added (tap to change)` : `${label} *`}
    </label>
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
  const [view, setView] = useState<"log" | "todo" | "list" | "report">("log");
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

  const putPhotos = useCallback((id: number, photos: SidewalkPhoto[]) => {
    changeSeq.current += 1;
    setRows((prev) => prev.map((x) => (x.id === id ? { ...x, photos } : x)));
  }, []);

  const today = todayIn(tz);
  const stats = useMemo(() => {
    const p = periodOf(today);
    const t = totals(rows.filter((r) => inPeriod(r.work_date, p)));
    return { ...t, today: rows.filter((r) => r.status === "done" && r.work_date === today).length };
  }, [rows, today]);

  const todoList = useTodos();
  const todoCount = todoList.todos.filter(isOpen).length;
  const myOnSite = rows.filter((r) => r.status === "on_site" && r.mine);
  const opened = openId !== null ? rows.find((r) => r.id === openId) ?? null : null;
  /** Logged by address instead: the server took it off the to-do list, so refresh that or its report shows next to the job. */
  const created = (r: Sidewalk) => {
    upsert(r);
    void todoList.reload();
  };
  /** A to-do's before photo made a job: show it on the Log screen. */
  const started = (r: Sidewalk) => {
    upsert(r);
    setView("log");
  };

  return (
    <div className={styles.root} data-testid="sidewalks-tab">
      <div className={styles.head}>
        <h2 className={styles.title}>Delinquent sidewalks</h2>
        {canReport && (
          <a className={styles.headLink} href="/sidewalks/invoice" data-testid="invoice-link">
            Invoice {"\u2192"}
          </a>
        )}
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
            ["todo", todoCount ? `To do (${todoCount})` : "To do"],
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
          <OnSiteCard key={r.id} row={r} tz={tz} toast={toast} onSaved={upsert} onPhotos={putPhotos} onEdit={() => setOpenId(r.id)} />
        ))}
        <ArriveForm rows={rows} tz={tz} busyElsewhere={myOnSite.length > 0} toast={toast} onCreated={created} />
      </section>

      <section hidden={view !== "todo"} aria-label="To-do list">
        <TodoView
          list={todoList}
          rows={rows}
          tz={tz}
          toast={toast}
          onStarted={started}
        />
      </section>

      <section hidden={view !== "list"} aria-label="Sidewalk list">
        <ListView
          rows={rows}
          todoList={todoList}
          tz={tz}
          loaded={loaded && todoList.loaded}
          toast={toast}
          onOpen={setOpenId}
          onStarted={started}
        />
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
          onPhotos={putPhotos}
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

type OnPhotos = (id: number, photos: SidewalkPhoto[]) => void;

function OnSiteCard({
  row,
  tz,
  toast,
  onSaved,
  onPhotos,
  onEdit,
}: {
  row: Sidewalk;
  tz: string;
  toast: Toast;
  onSaved: (r: Sidewalk) => void;
  onPhotos: OnPhotos;
  onEdit: () => void;
}) {
  // start from what was saved when the job was paused, if anything
  const [secs, setSecs] = useState<SecRow[]>(() => secsFrom(row.sections));
  const [asked, setAsked] = useState<"" | "yes" | "no">(row.asked_to_leave === null ? "" : row.asked_to_leave ? "yes" : "no");
  const [notes, setNotes] = useState(row.notes ?? "");
  const [showErr, setShowErr] = useState(false);
  const [busy, setBusy] = useState(false);

  const turnedAway = asked === "yes" && secsBlank(secs); // asked to leave before clearing anything: 0 sq ft
  const lacking = [secsTotal(secs) === null && !turnedAway ? "the length and width" : "", !asked ? "whether you were asked to leave" : ""].filter(Boolean);

  function blocked() {
    setShowErr(true);
    toast(`Fill in ${lacking.join(" and ")} first.`);
  }

  /** Saved right away, so it sticks even if the job is paused or the phone loses the page. */
  async function setJobStatus(v: JobStatus | null) {
    if (busy) return;
    setBusy(true);
    try {
      const fd = new FormData();
      fd.set("job_status", v ?? "");
      const { row: saved } = await apiJson<{ row: Sidewalk }>(`/api/sidewalks/${row.id}`, { method: "PATCH", body: fd });
      onSaved(saved);
      toast(v ? `Status: ${JOB_STATUS_LABEL[v]}` : "Status cleared");
    } catch (e) {
      toast(`Not saved: ${errMsg(e)}`);
    } finally {
      setBusy(false);
    }
  }

  async function finish(photo: File, at: number) {
    if (busy) return;
    if (lacking.length) return blocked();
    setBusy(true);
    try {
      const fd = new FormData();
      fd.set("act", "finish");
      fd.set("sections", secsJson(secs));
      fd.set("asked_to_leave", asked);
      fd.set("notes", notes);
      fd.set("photo_at", String(at));
      fd.set("photo", await shrinkPhoto(photo), "after.jpg");
      const { row: saved } = await apiJson<{ row: Sidewalk }>(`/api/sidewalks/${row.id}`, { method: "PATCH", body: fd });
      onSaved(saved);
      toast(`Done · ${saved.address}`);
    } catch (e) {
      toast(`Not saved: ${errMsg(e)}`);
    } finally {
      setBusy(false);
    }
  }

  /** Stop the clock (leaving, coming back later) or start it again. Pausing also saves what's typed so far. */
  async function setClock(act: "pause" | "resume") {
    if (busy) return;
    setBusy(true);
    try {
      const fd = new FormData();
      fd.set("act", act);
      if (act === "pause") {
        const filled = secs.filter((r) => rowArea(r) !== null);
        if (filled.length) fd.set("sections", secsJson(filled));
        if (asked) fd.set("asked_to_leave", asked);
        if (notes !== (row.notes ?? "")) fd.set("notes", notes);
      }
      const { row: saved } = await apiJson<{ row: Sidewalk }>(`/api/sidewalks/${row.id}`, { method: "PATCH", body: fd });
      onSaved(saved);
      toast(act === "pause" ? "Paused. Tap Resume when you're back." : "Timer running again");
    } catch (e) {
      toast(`Not saved: ${errMsg(e)}`);
    } finally {
      setBusy(false);
    }
  }

  const before = sidewalkPhoto(row.before_photo);
  const paused = pausedSince(row);
  if (paused) {
    return (
      <div className={`${extra.onsite} ${extra.paused}`} data-testid="paused-card">
        <div className={extra.onsiteTop}>
          {before && (
            // eslint-disable-next-line @next/next/no-img-element
            <img className={styles.thumb} src={before} alt="Before photo" />
          )}
          <div style={{ minWidth: 0, flex: 1 }}>
            <div className={styles.small}>Paused since {fmtWhen(paused, tz)}</div>
            <h3>{row.address}</h3>
            <div className={styles.small}>
              {workedText(row)} worked so far{row.job_status ? ` · ${jobStatusText(row.job_status)}` : ""}
            </div>
          </div>
        </div>
        <button type="button" className={`${styles.btn} ${styles.block}`} disabled={busy} onClick={() => void setClock("resume")} data-testid="resume">
          {busy ? "Saving..." : "I'm back: resume timer"}
        </button>
        <div style={{ textAlign: "center", marginTop: 8 }}>
          <button type="button" className={styles.linkbtn} onClick={onEdit}>
            Details
          </button>
        </div>
      </div>
    );
  }
  return (
    <div className={extra.onsite} data-testid="onsite-card">
      <div className={extra.onsiteTop}>
        {before && (
          // eslint-disable-next-line @next/next/no-img-element
          <img className={styles.thumb} src={before} alt="Before photo" />
        )}
        <div style={{ minWidth: 0, flex: 1 }}>
          <div className={styles.small}>{row.arrived_at ? `${row.breaks ? "First arrived" : "On site since"} ${fmtWhen(row.arrived_at, tz)}` : "On site"}</div>
          <h3>{row.address}</h3>
        </div>
        {row.arrived_at && <Elapsed start={clockStart(row)} className={styles.timer} />}
      </div>
      <JobStatusPick id={`sw-js-${row.id}`} value={row.job_status} disabled={busy} onChange={(v) => void setJobStatus(v)} />
      <p className={extra.askNote}>{ASKED_RULE}</p>
      <SectionsInput idp={`sw-${row.id}`} rows={secs} setRows={setSecs} invalid={showErr && !turnedAway} />
      <YesNo id={`sw-ask-${row.id}`} value={asked} onChange={setAsked} invalid={showErr && !asked} />
      <NotesInput id={`sw-notes-${row.id}`} value={notes} onChange={setNotes} />
      <MorePhotos row={row} tz={tz} toast={toast} onPhotos={onPhotos} />
      <PhotoButton
        go
        disabled={busy}
        text="Take after photo – Done"
        sub={lacking.length ? `Fill in ${lacking.join(" and ")} first` : "Saves the time you left"}
        locked={lacking.length > 0}
        onBlocked={blocked}
        onPhoto={(f, at) => void finish(f, at)}
      />
      <button type="button" className={`${styles.btn} ${styles.sec} ${styles.block}`} style={{ marginTop: 10 }} disabled={busy} onClick={() => void setClock("pause")} data-testid="pause">
        Pause: leaving, coming back later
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
  const [pinFor, setPinFor] = useState(""); // the address the GPS pin was taken for
  const [hint, setHint] = useState("");
  const [gpsBusy, setGpsBusy] = useState(false);
  const [busy, setBusy] = useState(false);
  const [showErr, setShowErr] = useState(false);
  // typed in after the fact
  const [day, setDay] = useState("");
  const [arrived, setArrived] = useState("");
  const [left, setLeft] = useState("");
  const [secs, setSecs] = useState<SecRow[]>(blankSecs);
  const [asked, setAsked] = useState<"" | "yes" | "no">("");
  const [notes, setNotes] = useState("");
  const [jobStatus, setJobStatus] = useState<JobStatus | null>(null);
  const [beforeFile, setBeforeFile] = useState<File | null>(null);
  const [afterFile, setAfterFile] = useState<File | null>(null);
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
          setPinFor(place);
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
    setPinFor("");
    setHint("");
    setShowErr(false);
    setDay("");
    setArrived("");
    setLeft("");
    setSecs(blankSecs());
    setAsked("");
    setNotes("");
    setJobStatus(null);
    setBeforeFile(null);
    setAfterFile(null);
  }

  /** The map pin: the GPS fix (unless the address was retyped to a different street), else look the address up. */
  async function pinForSave(): Promise<{ lat: number; lng: number } | null> {
    if (pin && (addressKey(pinFor) === addressKey(address) || !pinFor)) return pin;
    return (await geocodeAddress(`${address}, Bozeman, MT`)) ?? pin;
  }

  const turnedAway = asked === "yes" && secsBlank(secs);
  const lackingManual = [
    !address.trim() ? "the address" : "",
    !day ? "the date" : "",
    !arrived ? "the time arrived" : "",
    !left ? "the time left" : "",
    secsTotal(secs) === null && !turnedAway ? "the length and width" : "",
    !asked ? "whether you were asked to leave" : "",
    !beforeFile ? "the before photo" : "",
    !afterFile ? "the after photo" : "",
  ].filter(Boolean);

  async function create(mode: "arrive" | "done", photo?: File, at?: number) {
    if (busy) return;
    const need = mode === "arrive" ? (address.trim() ? [] : ["the address"]) : lackingManual;
    if (need.length) {
      setShowErr(true);
      toast(`Fill in ${need.join(", ")} first.`);
      return;
    }
    setBusy(true);
    try {
      const fd = new FormData();
      fd.set("mode", mode);
      fd.set("address", address);
      fd.set("notes", notes);
      const where = await pinForSave();
      if (where) {
        fd.set("lat", String(where.lat));
        fd.set("lng", String(where.lng));
      }
      if (mode === "arrive" && photo) {
        fd.set("photo_at", String(at ?? Date.now()));
        fd.set("photo", await shrinkPhoto(photo), "before.jpg");
      }
      if (mode === "done" && beforeFile && afterFile) {
        fd.set("work_date", day);
        fd.set("arrived", arrived);
        fd.set("left", left);
        fd.set("sections", secsJson(secs));
        fd.set("asked_to_leave", asked);
        fd.set("job_status", jobStatus ?? "");
        fd.set("photo", await shrinkPhoto(beforeFile), "before.jpg");
        fd.set("after", await shrinkPhoto(afterFile), "after.jpg");
      }
      const { row } = await apiJson<{ row: Sidewalk }>("/api/sidewalks", { method: "POST", body: fd });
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
          . Make sure this isn&apos;t a repeat before you start.
        </div>
      )}

      {!manual && (
        <PhotoButton
          disabled={busy}
          text="Take before photo – Arrived"
          sub={address.trim() ? "Saves today's date and the time you got here" : "Fill in the address first (or tap Use GPS)"}
          locked={!address.trim()}
          onBlocked={() => {
            setShowErr(true);
            toast("Fill in the address first (or tap Use GPS).");
          }}
          onPhoto={(f, at) => void create("arrive", f, at)}
        />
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
        <SectionsInput idp="sw" rows={secs} setRows={setSecs} invalid={showErr && !turnedAway} />
        <YesNo id="sw-ask" value={asked} onChange={setAsked} invalid={showErr && !asked} />
        <p className={extra.askNote}>{ASKED_RULE}</p>
        <JobStatusPick id="sw-js" value={jobStatus} onChange={setJobStatus} />
        <NotesInput id="sw-notes" value={notes} onChange={setNotes} />
        <PickPhoto label="Before photo" file={beforeFile} onFile={setBeforeFile} invalid={showErr} testid="manual-before" />
        <PickPhoto label="After photo" file={afterFile} onFile={setAfterFile} invalid={showErr} testid="manual-after" />
        <button type="button" className={`${styles.btn} ${styles.block}`} style={{ marginTop: 14 }} disabled={busy} onClick={() => void create("done")} data-testid="save-done">
          {busy ? "Saving..." : "Save finished property"}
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

/** Every job, plus every to-do address reported clear or not clear (a started one is already a job). Reports are never billed. */
function ListView({
  rows,
  todoList,
  tz,
  loaded,
  toast,
  onOpen,
  onStarted,
}: {
  rows: Sidewalk[];
  todoList: Todos;
  tz: string;
  loaded: boolean;
  toast: Toast;
  onOpen: (id: number) => void;
  onStarted: (r: Sidewalk) => void;
}) {
  const { todos } = todoList;
  const [range, setRange] = useState<"this" | "last" | "all">("this");
  const [q, setQ] = useState("");
  const today = todayIn(tz);
  const shown = useMemo(() => {
    const cur = periodOf(today);
    const p: Period | null = range === "this" ? cur : range === "last" ? shiftPeriod(cur, -1) : null;
    const s = q.trim().toLowerCase();
    const fits = (day: string, text: string) => (!p || inPeriod(day, p)) && (!s || text.toLowerCase().includes(s));
    const jobs = rows
      .filter((r) => fits(r.work_date, `${r.address} ${r.notes ?? ""} ${r.created_by_name ?? ""} ${r.done_by_name ?? ""} ${jobStatusText(r.job_status)}`))
      .map((job) => ({ kind: "job" as const, id: job.id, day: job.work_date, at: job.arrived_at ?? "", job }));
    const reports = todos.flatMap((todo) => {
      if ((todo.status !== "clear" && todo.status !== "not_clear") || !todo.checked_at) return [];
      const day = localDate(todo.checked_at, tz);
      return fits(day, `${todo.address} ${todo.checked_by_name ?? ""}`) ? [{ kind: "report" as const, id: todo.id, day, at: todo.checked_at, todo }] : [];
    });
    // newest first, also for a property just typed in with an earlier date (it used to land on top)
    return [...jobs, ...reports].sort((a, b) => b.day.localeCompare(a.day) || (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0) || b.id - a.id);
  }, [rows, todos, range, q, today, tz]);

  return (
    <>
      <div className={styles.filters}>
        <select aria-label="Which period" value={range} onChange={(e) => setRange(e.target.value as "this" | "last" | "all")}>
          <option value="this">This half-month</option>
          <option value="last">Last half-month</option>
          <option value="all">Everything</option>
        </select>
        <input type="text" aria-label="Search" placeholder="Search address / notes / crew / status" value={q} onChange={(e) => setQ(e.target.value)} />
      </div>
      {todoList.loadErr && <div className={extra.warn}>Couldn&apos;t refresh the reported addresses: {todoList.loadErr}</div>}
      {!loaded ? (
        <div className={styles.empty}>Loading…</div>
      ) : shown.length === 0 ? (
        <div className={styles.empty}>{rows.length || todos.some((x) => x.checked_at) ? "Nothing here for that period." : "No properties logged yet. Tap Log."}</div>
      ) : (
        shown.map((x) => {
          if (x.kind === "report") return <TodoCard key={`report-${x.id}`} todo={x.todo} list={todoList} rows={rows} tz={tz} toast={toast} onStarted={onStarted} />;
          const r = x.job;
          const min = minutesOnSite(r);
          const away = minutesAway(r);
          const src = sidewalkPhoto(r.after_photo || r.before_photo);
          return (
            <button key={r.id} type="button" className={styles.card} data-testid="sidewalk-card" onClick={() => onOpen(r.id)}>
              {src ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img className={styles.thumb} src={src} alt="" loading="lazy" />
              ) : (
                <span className={styles.thumb} />
              )}
              <div>
                <span className={`${styles.badge} ${r.status === "done" ? styles.bRemoved : styles.bInProgress}`}>{statusLabel(r)}</span>
                {r.asked_to_leave && (
                  <span className={`${styles.badge} ${styles.bReported}`} style={{ marginLeft: 6 }}>
                    Asked to leave
                  </span>
                )}
                {r.job_status && (
                  <span className={`${styles.badge} ${extra.jobBadge}`} style={{ marginLeft: 6 }} data-testid="job-status-badge">
                    {jobStatusText(r.job_status)}
                  </span>
                )}
                <div className={styles.cardTitle}>{r.address}</div>
                <div className={styles.cardMeta}>
                  {[fmtDay(r.work_date), r.arrived_at ? `${fmtClock(r.arrived_at, tz)}${r.left_at ? `–${fmtClock(r.left_at, tz)}` : ""}` : "", min !== null ? fmtDur(min) : "", away ? `${fmtDur(away)} away` : "", r.sqft !== null ? sqftText(r.sqft) : "", r.photos.length ? `+${r.photos.length} ${r.photos.length === 1 ? "photo" : "photos"}` : ""]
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
  onPhotos,
  onDeleted,
}: {
  row: Sidewalk;
  tz: string;
  canDelete: boolean;
  toast: Toast;
  onClose: () => void;
  onSaved: (r: Sidewalk) => void;
  onPhotos: OnPhotos;
  onDeleted: (id: number) => void;
}) {
  const done = row.status === "done";
  const { back, panel, close, dismiss } = useSwipeClose(onClose, { confirmEdits: true });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && dismiss();
    document.addEventListener("keydown", onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = prev;
    };
  }, [dismiss]);
  const [address, setAddress] = useState(row.address);
  const [day, setDay] = useState(row.work_date);
  const [arrived, setArrived] = useState(clockOf(row.arrived_at, tz));
  const [left, setLeft] = useState(clockOf(row.left_at, tz));
  const [secs, setSecs] = useState<SecRow[]>(() => secsFrom(row.sections));
  const [asked, setAsked] = useState<"" | "yes" | "no">(row.asked_to_leave === null ? "" : row.asked_to_leave ? "yes" : "no");
  const [notes, setNotes] = useState(row.notes ?? "");
  const [jobStatus, setJobStatus] = useState<JobStatus | null>(row.job_status);
  const [busy, setBusy] = useState(false);
  const [viewer, setViewer] = useState<number | null>(null);
  const legacy = row.sections === null ? row.sqft : null;
  const shots: ViewerPhoto[] = [
    { label: "Before", url: sidewalkPhoto(row.before_photo) },
    { label: "After", url: sidewalkPhoto(row.after_photo) },
  ].flatMap((x) => (x.url ? [{ label: x.label, url: x.url }] : []));

  /** The measurement fields: the boxes, or (for an old one-number row with the boxes left empty) its saved total. */
  const area = (): Record<string, string> => ({ sections: secsJson(secs), sqft: secsBlank(secs) && legacy !== null ? String(legacy) : "" });

  async function send(body: Record<string, string>, ok: string, andClose = true, photo?: { file: File; kind: "before" | "after"; at?: number }) {
    if (busy) return;
    setBusy(true);
    try {
      const fd = new FormData();
      for (const [k, v] of Object.entries(body)) fd.set(k, v);
      if (photo) {
        if (body.act !== "finish") fd.set("photo_kind", photo.kind);
        fd.set("photo_at", String(photo.at ?? Date.now()));
        fd.set("photo", await shrinkPhoto(photo.file), `${photo.kind}.jpg`);
      }
      const { row: saved } = await apiJson<{ row: Sidewalk }>(`/api/sidewalks/${row.id}`, { method: "PATCH", body: fd });
      onSaved(saved);
      toast(ok);
      if (andClose) close();
    } catch (e) {
      toast(`Not saved: ${errMsg(e)}`);
    } finally {
      setBusy(false);
    }
  }

  function save() {
    const body: Record<string, string> = { address, notes, asked_to_leave: asked, ...area() };
    if (jobStatus !== row.job_status) body.job_status = jobStatus ?? "";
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
      close();
    } catch (e) {
      toast(`Not deleted: ${errMsg(e)}`);
      setBusy(false);
    }
  }

  const nav = row.lat !== null && row.lng !== null ? `${row.lat},${row.lng}` : encodeURIComponent(`${row.address}, MT`);

  return (
    <div
      ref={back}
      className={styles.overlay}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) dismiss();
      }}
    >
      <div ref={panel} className={styles.sheet} role="dialog" aria-modal="true" aria-label="Property details">
        <SheetTop onClose={dismiss} />
        <span className={`${styles.badge} ${done ? styles.bRemoved : styles.bInProgress}`}>{statusLabel(row)}</span>
        {row.job_status && (
          <span className={`${styles.badge} ${extra.jobBadge}`} style={{ marginLeft: 6 }}>
            {jobStatusText(row.job_status)}
          </span>
        )}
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

        <span className={styles.lbl}>Photos</span>
        <div className={styles.photos}>
          {(["before", "after"] as const).map((k) => {
            const url = sidewalkPhoto(k === "before" ? row.before_photo : row.after_photo);
            const label = k === "before" ? "Before" : "After";
            return (
              <figure key={k}>
                <figcaption>{label}</figcaption>
                {url ? (
                  <button type="button" className={styles.photoBtn} onClick={() => setViewer(shots.findIndex((x) => x.label === label))} aria-label={`View the ${label} photo full size`}>
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={url} alt={`${label} photo`} loading="lazy" />
                  </button>
                ) : (
                  <div className={styles.ph}>No photo</div>
                )}
                {(k === "before" || done) && (
                  <label className={styles.addBtn} style={{ display: "block", marginTop: 6, fontSize: 13 }}>
                    <input
                      type="file"
                      accept="image/*"
                      data-testid={`replace-${k}`}
                      disabled={busy}
                      onChange={(e) => {
                        const f = e.target.files?.[0];
                        e.target.value = "";
                        if (f) void send({}, url ? "Photo replaced" : "Photo added", false, { file: f, kind: k });
                      }}
                    />
                    {url ? "Replace" : "Add"} {label.toLowerCase()} photo
                  </label>
                )}
              </figure>
            );
          })}
        </div>

        <MorePhotos row={row} tz={tz} toast={toast} onPhotos={onPhotos} />

        <SectionsInput idp="se" rows={secs} setRows={setSecs} legacySqft={legacy} />
        <YesNo id="se-ask" value={asked} onChange={setAsked} />
        {row.before_photo && <JobStatusPick id="se-js" value={jobStatus} onChange={setJobStatus} />}
        <NotesInput id="se-notes" value={notes} onChange={setNotes} />

        <div className={styles.row} style={{ marginTop: 16 }}>
          <button type="button" className={styles.btn} disabled={busy} onClick={save} data-testid="save-changes">
            Save
          </button>
          <button type="button" className={`${styles.btn} ${styles.sec}`} onClick={dismiss}>
            Close
          </button>
        </div>

        {done ? (
          <div style={{ textAlign: "center", marginTop: 10 }}>
            <button type="button" className={styles.linkbtn} disabled={busy} onClick={() => void send({ act: "reopen" }, "Back to on site", true)}>
              Tapped Done by mistake? Put it back to On site
            </button>
          </div>
        ) : pausedSince(row) ? (
          <button type="button" className={`${styles.btn} ${styles.block}`} style={{ marginTop: 10 }} disabled={busy} onClick={() => void send({ act: "resume" }, "Timer running again", false)}>
            Resume timer
          </button>
        ) : (
          <PhotoButton
            go
            disabled={busy}
            text="Take after photo – Mark done"
            sub="Saves the time you left"
            onPhoto={(f, at) => void send({ act: "finish", address, asked_to_leave: asked, notes, job_status: jobStatus ?? "", ...area() }, "Done", true, { file: f, kind: "after", at })}
          />
        )}

        {canDelete && (
          <button type="button" className={`${styles.btn} ${styles.danger} ${styles.block}`} style={{ marginTop: 16 }} disabled={busy} onClick={() => void remove()}>
            Delete
          </button>
        )}
      </div>
      {viewer !== null && shots[viewer] && <PhotoViewer photos={shots} index={viewer} onIndex={setViewer} onClose={() => setViewer(null)} />}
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
          {stillOnSite} {stillOnSite === 1 ? "property is" : "properties are"} still on site or paused in this period and left out below. Have the crew tap Done (or fix it in the List).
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
                <th>Status</th>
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
                  <td style={{ whiteSpace: "nowrap" }}>
                    {r.left_at && localDate(r.left_at, tz) !== r.work_date ? `${fmtDay(localDate(r.left_at, tz))}, ` : ""}
                    {fmtClock(r.left_at, tz)}
                    {minutesAway(r) > 0 && <div className={extra.secSmall}>{fmtDur(minutesAway(r))} away</div>}
                  </td>
                  <td className={extra.num}>
                    {r.sqft === null ? "" : r.sqft.toLocaleString("en-US")}
                    {r.sections && r.sections.length > 0 && <div className={extra.secSmall}>{sectionsText(r.sections)}</div>}
                  </td>
                  <td className={r.asked_to_leave ? extra.yes : undefined}>{r.asked_to_leave === null ? "" : r.asked_to_leave ? "Yes" : "No"}</td>
                  <td>{jobStatusText(r.job_status)}</td>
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
                <td colSpan={3} />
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

      <MyMapsExport period={period} toast={toast} />
    </section>
  );
}

/* ======================================================================
   Google My Maps export (.kml with the before / after photos)
   ====================================================================== */

function MyMapsExport({ period, toast }: { period: Period; toast: Toast }) {
  const [scope, setScope] = useState<"period" | "season">("season");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  const [leftOut, setLeftOut] = useState<string | null>(null);
  const season = seasonOf(period.from);
  const range = scope === "season" ? season : period;
  const title = scope === "season" ? `Delinquent sidewalks · ${season.label}` : `Delinquent sidewalks · ${periodLabel(period)}`;

  async function download() {
    if (busy) return;
    setBusy(true);
    setResult(null);
    setLeftOut(null);
    try {
      const res = await fetch(`/api/sidewalks/mymaps?from=${range.from}&to=${range.to}&title=${encodeURIComponent(title)}`, { cache: "no-store" });
      if (!res.ok) {
        let msg = `Download failed (${res.status}).`;
        try {
          msg = ((await res.json()) as { error?: string }).error || msg;
        } catch {
          /* not JSON */
        }
        throw new Error(msg);
      }
      const placed = Number(res.headers.get("X-Placed") || 0);
      const noPin = Number(res.headers.get("X-No-Pin") || 0);
      const missing = decodeURIComponent(res.headers.get("X-No-Pin-Addresses") || "");
      const url = URL.createObjectURL(await res.blob());
      const a = document.createElement("a");
      a.href = url;
      a.download = `delinquent-sidewalks_${range.from}_to_${range.to}.kml`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      setResult(`${placed} ${placed === 1 ? "pin" : "pins"} in the file.`);
      if (noPin) setLeftOut(`${noPin} left off the map${missing ? `: ${missing}` : ""}. No map has ${noPin === 1 ? "that address" : "those addresses"}. Check the spelling in the List, fix it there, then download again.`);
    } catch (e) {
      toast(errMsg(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={`${extra.mymaps} ${extra.noPrint}`} data-testid="mymaps">
      <h3 style={{ margin: "0 0 6px", fontSize: 16 }}>Google My Maps</h3>
      <div className={styles.hint} style={{ marginTop: 0 }}>
        One pin per property, placed by its address, with its details and photos. Asked-to-leave pins are red.
      </div>
      <div className={styles.filters} style={{ marginTop: 10, marginBottom: 8 }}>
        <select aria-label="What to put on the map" value={scope} onChange={(e) => setScope(e.target.value as "period" | "season")}>
          <option value="season">Whole {season.label}</option>
          <option value="period">Just {periodLabel(period)}</option>
        </select>
        <button type="button" className={styles.btn} disabled={busy} onClick={() => void download()} data-testid="download-kml">
          {busy ? "Making file..." : "Download for My Maps (.kml)"}
        </button>
      </div>
      {result && (
        <div className={styles.hint} role="status">
          {result}
        </div>
      )}
      {leftOut && (
        <div className={extra.warn} role="alert" data-testid="left-out">
          {leftOut}
        </div>
      )}
      <details className={styles.details}>
        <summary>How to put it on the map</summary>
        <ol className={extra.steps}>
          <li>
            <b>First time:</b> open your map in Google My Maps → <b>Add layer</b> → <b>Import</b> → pick the file. Name the layer after the season.
          </li>
          <li>
            <b>After that (to add new properties):</b> download again and add it the same way, as a <b>new layer</b>. Check the photos show, then on the old
            layer tap <b>⋮</b> → <b>Delete this layer</b>. The map&apos;s shared link stays the same.
          </li>
          <li>
            Don&apos;t use <b>Reimport and merge</b>: the pins update, but the photos don&apos;t come through.
          </li>
          <li>Tap a pin to see the details and the photos. My Maps can&apos;t update itself, so do this whenever you want the map current (e.g. at the end of each day or period).</li>
        </ol>
      </details>
    </div>
  );
}
