"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useSwipeClose } from "../swipeClose";
import s from "./snowboard.module.css";
import CalendarCheck from "./CalendarCheck";
import {
  BOARD_DAYS,
  BoardData,
  BoardRec,
  BoardSet,
  Day,
  KIND_LABEL,
  MAX_SET_NOTE,
  SET_KINDS,
  SET_LABEL,
  SetKind,
  WEATHER_URL,
  WxDay,
  snowText,
  windowDays,
  wmoIcon,
} from "@/lib/snowBoard";

// The Snow Day Board: who's around for a snow day + the 14-day Bozeman forecast. It shows what the
// morning refresh task pulled from each crew member's Google Calendar into Supabase, and anyone on snow
// can tap a block to set that person's day to busy, on snow, or out by hand (it wins over the calendar
// until cleared). The forecast lives in the schedule table's header, so each day's weather sits directly
// above that day's crew column and the two scroll together.

type SheetState = { crewId: string; name: string; day: Day } | null;

const EMPTY_REC: BoardRec = { kind: "clear", label: "", allDay: "", events: [] };

function firstName(name: string): string {
  return name.split(" ")[0] || name;
}

function setWhen(at: string): string {
  const dt = new Date(at);
  if (isNaN(dt.getTime())) return "";
  return dt.toLocaleDateString(undefined, { month: "short", day: "numeric" }) + ", " + dt.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

export default function SnowBoard({ active = true }: { active?: boolean }) {
  const [data, setData] = useState<BoardData | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [wx, setWx] = useState<Record<string, WxDay>>({});
  const [wxFailed, setWxFailed] = useState(false);
  const [sheet, setSheet] = useState<SheetState>(null);
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState<SetKind | "clear" | null>(null);
  const [saveError, setSaveError] = useState("");

  const days = useMemo<Day[]>(() => windowDays(new Date(), BOARD_DAYS), []);

  // Load the schedule when the tab is shown.
  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    fetch("/api/snow/board", { cache: "no-store" })
      .then((r) => {
        if (!r.ok) throw new Error("board " + r.status);
        return r.json();
      })
      .then((j: BoardData) => {
        if (cancelled) return;
        setData(j);
        setLoaded(true);
      })
      .catch(() => {
        if (cancelled) return;
        setLoadError(true);
        setLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, [active]);

  // Forecast (client-side, no key).
  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    fetch(WEATHER_URL)
      .then((r) => {
        if (!r.ok) throw new Error("wx " + r.status);
        return r.json();
      })
      .then((j: { daily: Record<string, (number | null)[]> & { time: string[] } }) => {
        if (cancelled) return;
        const t = j.daily.time;
        const next: Record<string, WxDay> = {};
        for (let i = 0; i < t.length; i++) {
          next[t[i]] = {
            code: Number(j.daily.weather_code[i] ?? 0),
            hi: Number(j.daily.temperature_2m_max[i] ?? 0),
            lo: Number(j.daily.temperature_2m_min[i] ?? 0),
            snow: Number(j.daily.snowfall_sum[i] ?? 0),
            pop: j.daily.precipitation_probability_max ? Number(j.daily.precipitation_probability_max[i] ?? 0) : null,
          };
        }
        setWx(next);
      })
      .catch(() => {
        if (!cancelled) setWxFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [active]);

  const crew = data?.crew ?? [];
  const sched = data?.sched ?? {};

  const lastUpdate = data?.syncedAt ? setWhen(data.syncedAt) : "";

  /** Pull the board again after a calendar check. */
  async function reload() {
    const r = await fetch("/api/snow/board", { cache: "no-store" });
    if (!r.ok) throw new Error("The calendars were checked, but the board didn’t reload. Refresh the page.");
    setData((await r.json()) as BoardData);
  }

  function cellClass(kind: string): string {
    if (kind === "out") return `${s.mk} ${s.out}`;
    if (kind === "snow") return `${s.mk} ${s.snow}`;
    if (kind === "booked" || kind === "busy") return `${s.mk} ${s.booked}`;
    return `${s.mk} ${s.clear}`;
  }

  function recFor(crewId: string, dayKey: string): BoardRec {
    return sched[`${crewId}__${dayKey}`] ?? EMPTY_REC;
  }

  function openSheet(crewId: string, name: string, day: Day) {
    const rec = recFor(crewId, day.key);
    setNote(rec.set?.note ?? "");
    setSaveError("");
    setSaving(null);
    setSheet({ crewId, name, day });
  }

  /** Put one block's new record into the board without reloading it. */
  function patchRec(key: string, next: BoardRec) {
    setData((d) => (d ? { ...d, sched: { ...d.sched, [key]: next } } : d));
  }

  async function saveSet(kind: SetKind) {
    if (!sheet || saving) return;
    const key = `${sheet.crewId}__${sheet.day.key}`;
    const before = recFor(sheet.crewId, sheet.day.key);
    setSaving(kind);
    setSaveError("");
    try {
      const r = await fetch("/api/snow/board/set", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ crew_id: sheet.crewId, date: sheet.day.key, kind, note }),
      });
      const j = (await r.json().catch(() => ({}))) as { set?: BoardSet; error?: string };
      if (!r.ok || !j.set) throw new Error(j.error || "Couldn’t save — try again.");
      const set = { ...j.set, kind } as BoardSet;
      const calKind = before.set ? before.calKind ?? "clear" : before.kind;
      const calLabel = before.set ? before.calLabel ?? "" : before.label;
      patchRec(key, { ...before, kind, label: set.note, calKind, calLabel, set });
      setSheet(null);
    } catch (e) {
      setSaveError(e instanceof Error ? e.message : "Couldn’t save — try again.");
    } finally {
      setSaving(null);
    }
  }

  async function clearSet() {
    if (!sheet || saving) return;
    const key = `${sheet.crewId}__${sheet.day.key}`;
    const before = recFor(sheet.crewId, sheet.day.key);
    setSaving("clear");
    setSaveError("");
    try {
      const r = await fetch("/api/snow/board/set", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ crew_id: sheet.crewId, date: sheet.day.key }),
      });
      const j = (await r.json().catch(() => ({}))) as { error?: string };
      if (!r.ok) throw new Error(j.error || "Couldn’t clear it — try again.");
      patchRec(key, { ...before, kind: before.calKind ?? "clear", label: before.calLabel ?? "", calKind: undefined, calLabel: undefined, set: null });
      setSheet(null);
    } catch (e) {
      setSaveError(e instanceof Error ? e.message : "Couldn’t clear it — try again.");
    } finally {
      setSaving(null);
    }
  }

  const lastSheet = useRef<SheetState>(null);
  if (sheet) lastSheet.current = sheet;
  const shown = sheet ?? lastSheet.current; // keeps its contents while it slides away
  const { back, panel, dismiss } = useSwipeClose(() => setSheet(null), { open: !!sheet, ownSlide: true });
  useEffect(() => {
    if (!sheet) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && dismiss();
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [sheet, dismiss]);

  const sheetRec = shown ? recFor(shown.crewId, shown.day.key) : null;
  const canSet = data?.canSet !== false;

  return (
    <div className={s.root}>
      {/* ---------- heading ---------- */}
      <div className={s.bar}>
        <p className={s.secTitle}>Crew schedule &amp; 14-day forecast</p>
        <span className={s.synced} data-testid="last-update">
          {lastUpdate ? (
            <>
              Last calendar update: <b>{lastUpdate}</b> ·{" "}
            </>
          ) : null}
          updates each morning
        </span>
      </div>
      {data?.canCheck ? <CalendarCheck crew={crew} onUpdated={reload} /> : null}

      {wxFailed ? (
        <div className={s.wxmsg}>
          Couldn&rsquo;t load the live forecast here. Check{" "}
          <a href="https://forecast.weather.gov/MapClick.php?lat=45.6793&lon=-111.0373" target="_blank" rel="noreferrer">
            weather.gov for Bozeman
          </a>
          . The schedule below still works.
        </div>
      ) : null}

      {/* ---------- weather + crew schedule (one grid, scrolls together) ---------- */}
      <div className={s.boardwrap}>
        <div className={s.scroll}>
          <table className={s.table}>
            <thead>
              <tr>
                <th className={`${s.thd} ${s.namehead} ${s.namecol}`}>Crew</th>
                {days.map((day) => {
                  const w = wx[day.key];
                  const snowy = !!(w && w.snow > 0);
                  return (
                    <th key={day.key} className={`${s.thd} ${s.dcol} ${snowy ? s.thdSnow : ""}`}>
                      <div className={`${s.wxhead} ${snowy ? s.wxSnow : ""}`}>
                        <div className={s.dow}>{day.dow}</div>
                        <div className={s.date}>{day.md}</div>
                        {w ? (
                          <>
                            <div className={s.ico}>{wmoIcon(w.code, w.snow)}</div>
                            <div className={s.temps}>
                              <span>{Math.round(w.hi)}&deg;</span> <span className={s.lo}>{Math.round(w.lo)}&deg;</span>
                            </div>
                            {w.snow > 0 ? (
                              <div className={s.snowamt}>&#10052;&#65039; {snowText(w.snow)}</div>
                            ) : (
                              <div className={s.snowamtNone}>no snow</div>
                            )}
                            {w.pop != null && w.pop > 0 ? <div className={s.pop}>{w.pop}% precip</div> : null}
                          </>
                        ) : (
                          <div className={s.ico}>{wxFailed ? "\u2014" : "\u2026"}</div>
                        )}
                      </div>
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {!crew.length ? (
                <tr>
                  <td className={s.msg} colSpan={BOARD_DAYS + 1}>
                    {!loaded ? "Loading the schedule…" : loadError ? "Couldn’t load the schedule — try again in a moment." : "No crew on the board yet."}
                  </td>
                </tr>
              ) : (
                crew.map((m) => (
                  <tr key={m.id} className={s.row}>
                    <td className={`${s.name} ${s.namecol}`}>{m.name}</td>
                    {days.map((day) => {
                      const rec = recFor(m.id, day.key);
                      const meta = rec.label || (rec.set ? `set by ${firstName(rec.set.byName)}` : "");
                      const open = () => openSheet(m.id, m.name, day);
                      return (
                        <td key={day.key} className={`${s.cell} ${s.dcol}`}>
                          <div
                            className={`${cellClass(rec.kind)} ${s.tap} ${rec.set ? s.handSet : ""}`}
                            role="button"
                            tabIndex={0}
                            aria-label={`${m.name} ${day.long}: ${rec.kind === "clear" ? "nothing set" : KIND_LABEL[rec.kind]}. Tap to change.`}
                            onClick={open}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" || e.key === " ") {
                                e.preventDefault();
                                open();
                              }
                            }}
                          >
                            <div className={s.lab}>{KIND_LABEL[rec.kind]}</div>
                            {meta ? <div className={s.metaLine}>{meta}</div> : null}
                          </div>
                        </td>
                      );
                    })}
                  </tr>
                ))
              )}
            </tbody>
            {crew.length ? (
              <tfoot className={s.foot}>
                <tr>
                  <td className={`${s.footName} ${s.namecol}`}>On snow</td>
                  {days.map((day) => {
                    let onSnow = 0;
                    let out = 0;
                    crew.forEach((m) => {
                      const r = sched[`${m.id}__${day.key}`];
                      if (!r) return;
                      if (r.kind === "snow") onSnow++;
                      else if (r.kind === "out") out++;
                    });
                    return (
                      <td key={day.key} className={s.dcol}>
                        <div className={s.fc}>
                          <div className={onSnow === 0 ? s.fcSnowZero : s.fcSnow}>{onSnow}</div>
                          {out > 0 ? <div className={s.fcOut}>{out} out</div> : null}
                        </div>
                      </td>
                    );
                  })}
                </tr>
              </tfoot>
            ) : null}
          </table>
        </div>
      </div>

      <div className={s.legend}>
        <span><i className={`${s.dot} ${s.dotSnow}`} /> On snow</span>
        <span><i className={`${s.dot} ${s.dotOut}`} /> Out</span>
        <span><i className={`${s.dot} ${s.dotBooked}`} /> Busy / Booked</span>
        <span><i className={`${s.dot} ${s.dotClear}`} /> Clear</span>
      </div>

      <p className={s.note}>
        Pulled from each crew member&rsquo;s Google Calendar. Scroll sideways to see all 14 days — the forecast sits right above each day&rsquo;s
        column. <b>On snow</b> = already slotted for a snow shift that day. <b>Out</b> = away. <b>Busy</b> / <b>Booked</b> = other work on the books,
        but could be pulled. <b>Clear</b> = nothing on their calendar. Tap any block to see the details or set it to busy, on snow, or out by hand;
        a hand-set block has a dashed edge and stays until someone puts it back to the calendar. Snow days (forecast snow) are highlighted in ice
        blue. Always confirm the morning of.
      </p>

      {/* ---------- detail sheet ---------- */}
      <div ref={back} className={`${s.sheetBg} ${sheet ? s.sheetBgShow : ""}`} onClick={dismiss} />
      <div ref={panel} className={`${s.sheet} ${sheet ? s.sheetShow : ""}`} role="dialog" aria-modal="true" aria-hidden={!sheet}>
        <button className={s.closex} aria-label="Close" onClick={dismiss}>
          &times;
        </button>
        {shown && sheetRec ? (
          <>
            <h3 className={s.sheetName}>{shown.name}</h3>
            <div className={s.sheetWhen}>{shown.day.long}</div>

            {/* ---- set a status by hand ---- */}
            {canSet ? (
              <div className={s.setBox}>
                <div className={s.setHead}>
                  {sheetRec.set ? (
                    <>
                      Set to <b>{SET_LABEL[sheetRec.set.kind]}</b>
                      {sheetRec.set.byName ? ` by ${sheetRec.set.byName}` : ""}
                      {sheetRec.set.at ? ` · ${setWhen(sheetRec.set.at)}` : ""}
                    </>
                  ) : (
                    "Tap a status to set this day"
                  )}
                </div>
                <div className={s.setBtns}>
                  {SET_KINDS.map((k) => (
                    <button
                      key={k}
                      type="button"
                      className={`${s.setBtn} ${s["setBtn_" + k]} ${sheetRec.set?.kind === k ? s.setBtnOn : ""}`}
                      aria-pressed={sheetRec.set?.kind === k}
                      disabled={!!saving}
                      onClick={() => saveSet(k)}
                    >
                      {saving === k ? "Saving…" : SET_LABEL[k]}
                    </button>
                  ))}
                </div>
                <input
                  className={s.setNote}
                  type="text"
                  value={note}
                  maxLength={MAX_SET_NOTE}
                  placeholder="Note (optional), e.g. Bridger job till 2"
                  onChange={(e) => setNote(e.target.value)}
                  aria-label="Note"
                />
                {sheetRec.set ? (
                  <button type="button" className={s.setClear} disabled={!!saving} onClick={clearSet}>
                    {saving === "clear" ? "Clearing…" : "Back to calendar"}
                  </button>
                ) : null}
                {saveError ? <div className={s.setErr}>{saveError}</div> : null}
              </div>
            ) : (
              <div className={s.sheetWhen}>Setting a status here isn&rsquo;t switched on yet.</div>
            )}

            {/* ---- what the calendar says ---- */}
            <div className={s.calHead}>From calendar</div>
            {(() => {
              const calKind = sheetRec.set ? sheetRec.calKind ?? "clear" : sheetRec.kind;
              const calLabel = sheetRec.set ? sheetRec.calLabel ?? "" : sheetRec.label;
              return (
                <>
                  {calKind === "out" ? (
                    <div className={`${s.allday} ${s.alldayOut}`}>Out{calLabel ? ` — ${calLabel}` : ""}</div>
                  ) : sheetRec.allDay ? (
                    <div className={s.allday}>{sheetRec.allDay}</div>
                  ) : null}
                  {!sheetRec.events.length && calKind !== "out" && !sheetRec.allDay ? <div className={s.sheetWhen}>Nothing on the calendar.</div> : null}
                </>
              );
            })()}
            {sheetRec.events.map((ev, i) => (
              <div key={i} className={s.ev}>
                <div className={s.evAt}>{ev.at || "—"}</div>
                <div className={s.evT}>{ev.t}</div>
              </div>
            ))}
          </>
        ) : null}
      </div>
    </div>
  );
}
