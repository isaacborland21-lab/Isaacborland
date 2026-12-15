"use client";

import { useEffect, useMemo, useState } from "react";
import s from "./snowboard.module.css";
import {
  BOARD_DAYS,
  BoardData,
  BoardRec,
  Day,
  KIND_LABEL,
  WEATHER_URL,
  WxDay,
  snowText,
  windowDays,
  wmoIcon,
} from "@/lib/snowBoard";

// The Snow Day Board: who's around for a snow day + the 7-day Bozeman forecast. Read-only — it shows
// what the morning refresh task pulled from each crew member's Google Calendar into Supabase.

type SheetState = { name: string; day: Day; rec: BoardRec } | null;

export default function SnowBoard({ active = true }: { active?: boolean }) {
  const [data, setData] = useState<BoardData | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [wx, setWx] = useState<Record<string, WxDay>>({});
  const [wxFailed, setWxFailed] = useState(false);
  const [sheet, setSheet] = useState<SheetState>(null);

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

  const syncedLabel = useMemo(() => {
    if (!data?.syncedAt) return "refreshes each morning";
    const dt = new Date(data.syncedAt);
    if (isNaN(dt.getTime())) return "refreshes each morning";
    return (
      "synced " +
      dt.toLocaleDateString(undefined, { month: "short", day: "numeric" }) +
      ", " +
      dt.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }) +
      " · refreshes each morning"
    );
  }, [data?.syncedAt]);

  function cellClass(kind: string): string {
    if (kind === "out") return `${s.mk} ${s.out}`;
    if (kind === "snow") return `${s.mk} ${s.snow}`;
    if (kind === "booked") return `${s.mk} ${s.booked}`;
    return `${s.mk} ${s.clear}`;
  }

  function recFor(crewId: string, dayKey: string): BoardRec {
    return sched[`${crewId}__${dayKey}`] ?? { kind: "clear", label: "", allDay: "", events: [] };
  }

  return (
    <div className={s.root}>
      {/* ---------- weather ---------- */}
      <div className={s.bar}>
        <p className={s.secTitle}>7-day outlook</p>
      </div>
      {wxFailed ? (
        <div className={s.wxmsg}>
          Couldn&rsquo;t load the live forecast here. Check{" "}
          <a href="https://forecast.weather.gov/MapClick.php?lat=45.6793&lon=-111.0373" target="_blank" rel="noreferrer">
            weather.gov for Bozeman
          </a>
          . The schedule below still works.
        </div>
      ) : (
        <div className={s.wx}>
          {days.map((day) => {
            const w = wx[day.key];
            const snowy = !!(w && w.snow > 0);
            return (
              <div key={day.key} className={`${s.day} ${snowy ? s.daySnow : ""}`}>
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
                  <>
                    <div className={s.ico}>&hellip;</div>
                    <div className={`${s.temps} ${s.lo}`}>&mdash;</div>
                  </>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* ---------- crew schedule ---------- */}
      <div className={s.bar} style={{ marginTop: 24 }}>
        <p className={s.secTitle}>Crew schedule</p>
        <span className={s.synced}>{syncedLabel}</span>
      </div>

      <div className={s.boardwrap}>
        <div className={s.scroll}>
          <table className={s.table}>
            <thead>
              <tr>
                <th className={`${s.thd} ${s.namehead} ${s.namecol}`}>Crew</th>
                {days.map((day) => {
                  const snowy = !!(wx[day.key] && wx[day.key].snow > 0);
                  return (
                    <th key={day.key} className={`${s.thd} ${snowy ? s.thdSnow : ""}`}>
                      {day.dow}
                      <span className={s.d2}>{day.md}</span>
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
                      const hasDetail = rec.events.length > 0 || rec.kind === "out" || !!rec.allDay;
                      return (
                        <td key={day.key} className={s.cell}>
                          <div
                            className={`${cellClass(rec.kind)} ${hasDetail ? s.tap : ""}`}
                            role={hasDetail ? "button" : undefined}
                            tabIndex={hasDetail ? 0 : undefined}
                            aria-label={hasDetail ? `${m.name} ${day.long}: ${KIND_LABEL[rec.kind]}` : undefined}
                            onClick={hasDetail ? () => setSheet({ name: m.name, day, rec }) : undefined}
                            onKeyDown={
                              hasDetail
                                ? (e) => {
                                    if (e.key === "Enter" || e.key === " ") {
                                      e.preventDefault();
                                      setSheet({ name: m.name, day, rec });
                                    }
                                  }
                                : undefined
                            }
                          >
                            <div className={s.lab}>{KIND_LABEL[rec.kind]}</div>
                            {rec.label ? <div className={s.metaLine}>{rec.label}</div> : null}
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
                      <td key={day.key}>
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
        <span><i className={`${s.dot} ${s.dotBooked}`} /> Booked</span>
        <span><i className={`${s.dot} ${s.dotClear}`} /> Clear</span>
      </div>

      <p className={s.note}>
        Pulled from each crew member&rsquo;s Google Calendar. <b>On snow</b> = already slotted for a snow shift that day. <b>Out</b> = away.{" "}
        <b>Booked</b> = other work on the books, but could be pulled. <b>Clear</b> = nothing on their calendar. Tap any day with a marker to see the
        details. Snow-day columns (forecast snow) are highlighted in ice blue. Always confirm the morning of.
      </p>

      {/* ---------- detail sheet ---------- */}
      <div className={`${s.sheetBg} ${sheet ? s.sheetBgShow : ""}`} onClick={() => setSheet(null)} />
      <div className={`${s.sheet} ${sheet ? s.sheetShow : ""}`} role="dialog" aria-modal="true" aria-hidden={!sheet}>
        <button className={s.closex} aria-label="Close" onClick={() => setSheet(null)}>
          &times;
        </button>
        {sheet ? (
          <>
            <h3 className={s.sheetName}>{sheet.name}</h3>
            <div className={s.sheetWhen}>{sheet.day.long}</div>
            {sheet.rec.kind === "out" ? (
              <div className={`${s.allday} ${s.alldayOut}`}>Out{sheet.rec.label ? ` — ${sheet.rec.label}` : ""}</div>
            ) : sheet.rec.allDay ? (
              <div className={s.allday}>{sheet.rec.allDay}</div>
            ) : null}
            {!sheet.rec.events.length && sheet.rec.kind !== "out" ? (
              <div className={s.sheetWhen}>No timed events.</div>
            ) : null}
            {sheet.rec.events.map((ev, i) => (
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
