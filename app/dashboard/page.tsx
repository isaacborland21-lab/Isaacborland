"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import AliveBackground from "../AliveBackground";
import { SheetTop, useSwipeClose } from "../swipeClose";
import styles from "./dashboard.module.css";

// ============================================================
// Room dashboard — meant to live full-screen on a spare screen, but also
// works as an ordinary signed-in page. Clock, weather, calendar "next up",
// and reminders — every account-specific piece follows whoever's signed
// in: weather follows wherever that account is currently logged in from
// (IP-based, same lookup the homepage's weather effects use), the
// calendar is whatever iCloud link(s) that account configured via the
// "Calendar" button below, and reminders come from whatever Apple ID that
// account configured via the "Reminders" button — both stored on their
// own Clerk account, never a site-wide feed.
// Keeps the screen awake, dims itself overnight, nudges its layout a few
// pixels every so often (burn-in), and reloads itself every few hours so
// new deploys show up without anyone touching it.
// ============================================================

type Place = { name: string; lat: number; lon: number; tz: string };

// Shown before the signed-in account's own location has resolved (or if
// that lookup fails) — a sane default rather than a blank panel.
const FALLBACK_PLACE: Place = { name: "Bozeman", lat: 45.677, lon: -111.0429, tz: "America/Denver" };

const WEATHER_EVERY_MS = 10 * 60 * 1000;
const CALENDAR_EVERY_MS = 5 * 60 * 1000;
const REMINDERS_EVERY_MS = 5 * 60 * 1000;
const RELOAD_EVERY_MS = 6 * 60 * 60 * 1000;
const NIGHT_START = 23; // 11 pm
const NIGHT_END = 6; // 6 am

// Reminders are switched off for now (2026-10-31). The panel, its toolbar
// button, its settings dialog and its polling are all gated on this one
// flag, and the /api/reminders routes are left exactly as they were — flip
// it back to true to bring the whole thing back.
const SHOW_REMINDERS = false;

// ---------------- Types ----------------

type CalEvent = {
  id: string;
  title: string;
  location: string | null;
  calendar: string | null;
  start: string;
  end: string;
  allDay: boolean;
};

type CalState =
  | { status: "loading" }
  | { status: "unconfigured" }
  | { status: "signed-out" }
  | { status: "error"; message: string }
  | { status: "ok"; events: CalEvent[]; errors: string[] };

type ReminderItem = {
  id: string;
  title: string;
  due: string | null;
  completed: boolean;
  priority: number | null;
  list: string;
};

type ReminderList = { name: string; items: ReminderItem[] };

type RemState =
  | { status: "loading" }
  | { status: "unconfigured" }
  | { status: "signed-out" }
  | { status: "error"; message: string }
  | { status: "ok"; lists: ReminderList[]; errors: string[] };

type Weather = {
  current: {
    time: string;
    temperature_2m: number;
    apparent_temperature: number;
    weather_code: number;
    wind_speed_10m: number;
    wind_gusts_10m: number;
    relative_humidity_2m: number;
    is_day: number;
  };
  hourly: { time: string[]; temperature_2m: number[]; weather_code: number[]; precipitation_probability: number[] };
  daily: {
    time: string[];
    weather_code: number[];
    temperature_2m_max: number[];
    temperature_2m_min: number[];
    precipitation_probability_max: number[];
    sunrise: string[];
    sunset: string[];
  };
};

type Kind = "clear" | "partly" | "cloudy" | "fog" | "rain" | "snow" | "thunder";

// ---------------- Weather helpers ----------------

function kindOf(code: number): Kind {
  if (code === 0) return "clear";
  if (code === 1 || code === 2) return "partly";
  if (code === 3) return "cloudy";
  if (code === 45 || code === 48) return "fog";
  if ([71, 73, 75, 77, 85, 86].includes(code)) return "snow";
  if ([95, 96, 99].includes(code)) return "thunder";
  return "rain";
}

function describe(code: number): string {
  const map: Record<number, string> = {
    0: "Clear",
    1: "Mostly clear",
    2: "Partly cloudy",
    3: "Overcast",
    45: "Fog",
    48: "Freezing fog",
    51: "Light drizzle",
    53: "Drizzle",
    55: "Heavy drizzle",
    56: "Freezing drizzle",
    57: "Freezing drizzle",
    61: "Light rain",
    63: "Rain",
    65: "Heavy rain",
    66: "Freezing rain",
    67: "Freezing rain",
    71: "Light snow",
    73: "Snow",
    75: "Heavy snow",
    77: "Snow grains",
    80: "Rain showers",
    81: "Rain showers",
    82: "Heavy showers",
    85: "Snow showers",
    86: "Heavy snow showers",
    95: "Thunderstorms",
    96: "Storms with hail",
    99: "Storms with hail",
  };
  return map[code] ?? "—";
}

// Open-Meteo returns local wall-clock strings like "2026-09-27T22:00".
function hourLabel(local: string): string {
  const h = parseInt(local.slice(11, 13), 10);
  const suffix = h < 12 ? "a" : "p";
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}${suffix}`;
}

function clockLabel(local: string): string {
  const h = parseInt(local.slice(11, 13), 10);
  const m = local.slice(14, 16);
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${m} ${h < 12 ? "AM" : "PM"}`;
}

function dayLabel(localDate: string, i: number): string {
  if (i === 0) return "Today";
  const [y, m, d] = localDate.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d, 12)).toLocaleDateString("en-US", { weekday: "short", timeZone: "UTC" });
}

function WeatherIcon({ kind, day = true, size = 48 }: { kind: Kind; day?: boolean; size?: number }) {
  const p = {
    width: size,
    height: size,
    viewBox: "0 0 48 48",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 2.4,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true,
  };
  const sun = (
    <g stroke="#f2b35a">
      <circle cx="24" cy="24" r="8" />
      {[0, 45, 90, 135, 180, 225, 270, 315].map((a) => (
        <line key={a} x1="24" y1="7" x2="24" y2="11" transform={`rotate(${a} 24 24)`} />
      ))}
    </g>
  );
  const moon = <path stroke="#dfe6f2" d="M30 9a14 14 0 1 0 9 22A12 12 0 0 1 30 9Z" />;
  const cloud = (dx = 0, dy = 0) => (
    <path
      transform={`translate(${dx} ${dy})`}
      d="M14 36h20a8 8 0 0 0 0-16 11 11 0 0 0-21 3 6.5 6.5 0 0 0 1 13Z"
      style={{ fill: "color-mix(in srgb, var(--surface) 70%, transparent)" }}
    />
  );
  switch (kind) {
    case "clear":
      return <svg {...p}>{day ? sun : moon}</svg>;
    case "partly":
      return (
        <svg {...p}>
          <g transform="translate(-6 -7) scale(0.8)">{day ? sun : moon}</g>
          {cloud(2, 3)}
        </svg>
      );
    case "cloudy":
      return <svg {...p}>{cloud(0, 0)}</svg>;
    case "fog":
      return (
        <svg {...p}>
          {cloud(0, -6)}
          <line x1="9" y1="38" x2="39" y2="38" />
          <line x1="14" y1="43" x2="34" y2="43" />
        </svg>
      );
    case "rain":
      return (
        <svg {...p}>
          {cloud(0, -6)}
          <g stroke="#8ec5ff">
            <line x1="17" y1="36" x2="15" y2="42" />
            <line x1="25" y1="36" x2="23" y2="42" />
            <line x1="33" y1="36" x2="31" y2="42" />
          </g>
        </svg>
      );
    case "snow":
      return (
        <svg {...p}>
          {cloud(0, -6)}
          <g stroke="#e6f4ff" strokeWidth={3}>
            <line x1="16" y1="39" x2="16" y2="39.1" />
            <line x1="24" y1="42" x2="24" y2="42.1" />
            <line x1="32" y1="39" x2="32" y2="39.1" />
          </g>
        </svg>
      );
    case "thunder":
      return (
        <svg {...p}>
          {cloud(0, -6)}
          <path stroke="#f2b35a" d="m25 32-4 7h6l-4 7" />
        </svg>
      );
  }
}

// ---------------- Calendar helpers ----------------

function dateKey(d: Date): string {
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

function timeOf(iso: string): string {
  return new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function span(mins: number): string {
  if (mins < 1) return "less than a minute";
  if (mins < 60) return `${mins} min`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h >= 24) {
    const d = Math.round(h / 24);
    return `${d} day${d === 1 ? "" : "s"}`;
  }
  return m ? `${h} hr ${m} min` : `${h} hr`;
}

function whenLabel(ev: CalEvent, now: Date): string {
  const start = new Date(ev.start);
  const today = dateKey(now);
  const tomorrow = dateKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1));
  const k = dateKey(start);
  if (k === today) return `Today · ${timeOf(ev.start)}`;
  if (k === tomorrow) return `Tomorrow · ${timeOf(ev.start)}`;
  return `${start.toLocaleDateString([], { weekday: "long" })} · ${timeOf(ev.start)}`;
}

// ---------------- Hooks ----------------

function useWakeLock() {
  const [held, setHeld] = useState(false);
  useEffect(() => {
    type Sentinel = { release: () => Promise<void>; addEventListener: (t: "release", cb: () => void) => void };
    type WakeNav = Navigator & { wakeLock?: { request: (t: "screen") => Promise<Sentinel> } };
    const nav = navigator as WakeNav;
    if (!nav.wakeLock) return;
    let sentinel: Sentinel | null = null;
    let stopped = false;

    const acquire = async () => {
      if (stopped || document.visibilityState !== "visible") return;
      try {
        sentinel = await nav.wakeLock!.request("screen");
        setHeld(true);
        sentinel.addEventListener("release", () => setHeld(false));
      } catch {
        setHeld(false);
      }
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") acquire();
    };
    acquire();
    document.addEventListener("visibilitychange", onVisible);
    // Some browsers only grant it after a tap — try again on the first one.
    window.addEventListener("pointerdown", acquire, { once: true });
    return () => {
      stopped = true;
      document.removeEventListener("visibilitychange", onVisible);
      sentinel?.release().catch(() => {});
    };
  }, []);
  return held;
}

function useTicker(everyMs: number) {
  const [now, setNow] = useState<Date | null>(null);
  useEffect(() => {
    setNow(new Date());
    const t = window.setInterval(() => setNow(new Date()), everyMs);
    return () => window.clearInterval(t);
  }, [everyMs]);
  return now;
}

// ---------------- Halloween decor ----------------
// Hand-drawn inline SVG and CSS only (no images, no libraries). Everything
// here is aria-hidden and pointer-events: none, so it can never get in the
// way of the board. The palette itself (purple, pumpkin orange, slime green)
// is set on .root in the CSS module, which also recolors the shared living
// background, so the whole page changes together.

function Pumpkin({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 100 92" aria-hidden="true">
      <ellipse cx="27" cy="55" rx="22" ry="31" fill="#d9560c" />
      <ellipse cx="73" cy="55" rx="22" ry="31" fill="#d9560c" />
      <ellipse cx="40" cy="55" rx="21" ry="34" fill="#ef7414" />
      <ellipse cx="60" cy="55" rx="21" ry="34" fill="#ef7414" />
      <ellipse cx="50" cy="55" rx="17" ry="35" fill="#ff8f2a" />
      <path d="M39 22C33 38 33 72 39 88M61 22C67 38 67 72 61 88" stroke="#a8420a" strokeOpacity="0.55" strokeWidth="1.4" fill="none" />
      <path d="M45 21C45 12 50 7 58 4L61 11C56 13 55 17 56 22Z" fill="#55721f" />
      <g fill="#ffe27a">
        <path d="M35 39L44 53H26Z" />
        <path d="M65 39L74 53H56Z" />
        <path d="M50 55L45 62H55Z" />
        <path d="M27 66H36L39 71L44 66H50L53 71L58 66H64L67 71L71 66H73Q70 83 50 84Q30 83 27 66Z" />
      </g>
    </svg>
  );
}

function Bat({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 64 32" aria-hidden="true">
      <path
        d="M32 10L35 5L36 11C42 6 52 4 62 9C57 11 56 15 55 20C52 17 48 17 45 21C43 18 40 18 38 22C36 20 34 21 32 26C30 21 28 20 26 22C24 18 21 18 19 21C16 17 12 17 9 20C8 15 7 11 2 9C12 4 22 6 28 11L29 5Z"
        fill="#1a0b2e"
        stroke="#7c4bc4"
        strokeWidth="1"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function Ghost({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 60 72" aria-hidden="true">
      <path
        d="M30 4C14 4 6 16 6 32V64C6 68 9 68 11 65C14 61 17 61 20 65C23 69 26 69 30 65C34 69 37 69 40 65C43 61 46 61 49 65C51 68 54 68 54 64V32C54 16 46 4 30 4Z"
        fill="#f4efff"
      />
      <ellipse cx="22" cy="30" rx="4" ry="6" fill="#1b0f2a" />
      <ellipse cx="38" cy="30" rx="4" ry="6" fill="#1b0f2a" />
      <ellipse cx="30" cy="45" rx="5" ry="7" fill="#1b0f2a" />
    </svg>
  );
}

function Spider({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" aria-hidden="true">
      <g stroke="#8a63c9" strokeWidth="1.1" strokeLinecap="round" fill="none">
        <path d="M9 12L3 8L2 11M9 14L2 14L1 18M10 16L5 21L4 23M10 10L5 4L7 2" />
        <path d="M15 12L21 8L22 11M15 14L22 14L23 18M14 16L19 21L20 23M14 10L19 4L17 2" />
      </g>
      <circle cx="12" cy="15" r="5" fill="#2a1840" stroke="#8a63c9" strokeWidth="0.9" />
      <circle cx="12" cy="9.5" r="3" fill="#2a1840" stroke="#8a63c9" strokeWidth="0.9" />
      <circle cx="10.8" cy="9" r="0.8" fill="#ff4a3d" />
      <circle cx="13.2" cy="9" r="0.8" fill="#ff4a3d" />
    </svg>
  );
}

// A web in the top-left corner; the right one is the same drawing mirrored in CSS.
function Cobweb({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 100 100" aria-hidden="true">
      <g stroke="rgba(255,255,255,0.34)" strokeWidth="1" fill="none" strokeLinecap="round">
        <path d="M0 0H100M0 0L92 38M0 0L70 70M0 0L38 92M0 0V100" />
        <path d="M30 0Q25.3 5 27.6 11.4Q21.4 14.3 21 21Q14.3 21.4 11.4 27.6Q5 25.3 0 30" />
        <path d="M55 0Q46.5 9.2 50.6 20.9Q39.2 26.1 38.5 38.5Q26.1 39.2 20.9 50.6Q9.2 46.5 0 55" />
        <path d="M80 0Q67.6 13.4 73.6 30.4Q57 38 56 56Q38 57 30.4 73.6Q13.4 67.6 0 80" />
        <path d="M100 0Q84.5 16.7 92 38Q71.3 47.5 70 70Q47.5 71.3 38 92Q16.7 84.5 0 100" />
      </g>
    </svg>
  );
}

// How the bats and the ghost cross the screen: where, how big, how often.
const BATS = [
  { top: "7vh", scale: 1, dur: 38, delay: -4 },
  { top: "19vh", scale: 0.75, dur: 52, delay: -21 },
  { top: "47vh", scale: 1.15, dur: 66, delay: -40 },
];

function HalloweenDecor() {
  return (
    <>
      {/* Behind the board: moon glow and corner cobwebs. */}
      <div className={styles.decorBack} aria-hidden="true">
        <div className={styles.moon} />
        <Cobweb className={`${styles.web} ${styles.webLeft}`} />
        <Cobweb className={`${styles.web} ${styles.webRight}`} />
      </div>
      {/* In front of the board, but tiny and never clickable. */}
      <div className={styles.decorFront} aria-hidden="true">
        {BATS.map((b, i) => (
          <div
            key={i}
            className={styles.batFly}
            style={{ top: b.top, "--s": b.scale, "--dur": `${b.dur}s`, "--delay": `${b.delay}s` } as React.CSSProperties}
          >
            <Bat className={styles.bat} />
          </div>
        ))}
        <div className={styles.ghostFly}>
          <Ghost className={styles.ghost} />
        </div>
        <div className={styles.spiderDrop}>
          <div className={styles.spiderThread} />
          <Spider className={styles.spider} />
        </div>
        <Pumpkin className={`${styles.pumpkin} ${styles.pumpkinLeft}`} />
        <Pumpkin className={`${styles.pumpkin} ${styles.pumpkinRight}`} />
      </div>
    </>
  );
}

// ---------------- Pieces ----------------

function Clock() {
  const now = useTicker(1000);
  if (!now) return <div className={styles.clockBlock} />;
  const h = now.getHours();
  const h12 = h % 12 === 0 ? 12 : h % 12;
  const mm = String(now.getMinutes()).padStart(2, "0");
  const ss = String(now.getSeconds()).padStart(2, "0");
  const isHalloween = now.getMonth() === 9 && now.getDate() === 31;
  return (
    <div className={styles.clockBlock}>
      <div className={styles.time}>
        <span>
          {h12}
          <span className={styles.colon}>:</span>
          {mm}
        </span>
        <span className={styles.timeSide}>
          <span className={styles.ampm}>{h < 12 ? "AM" : "PM"}</span>
          <span className={styles.seconds}>{ss}</span>
        </span>
      </div>
      <div className={styles.date}>{now.toLocaleDateString([], { weekday: "long", month: "long", day: "numeric" })}</div>
      {isHalloween && (
        <div className={styles.tagline}>
          <Pumpkin className={styles.taglinePumpkin} />
          Happy Halloween
        </div>
      )}
    </div>
  );
}

function NextUp({ cal, now }: { cal: CalState; now: Date }) {
  if (cal.status !== "ok") {
    return (
      <section className={`card ${styles.nextCard}`}>
        <p className={styles.eyebrow}>Next up</p>
        <CalendarStatus cal={cal} />
      </section>
    );
  }

  const nowMs = now.getTime();
  const timed = cal.events.filter((e) => !e.allDay && new Date(e.end).getTime() > nowMs);
  const current = timed.find((e) => new Date(e.start).getTime() <= nowMs) ?? null;
  const upcoming = timed.filter((e) => new Date(e.start).getTime() > nowMs);
  const main = current ?? upcoming[0] ?? null;
  const after = current ? upcoming[0] ?? null : upcoming[1] ?? null;

  if (!main) {
    return (
      <section className={`card ${styles.nextCard}`}>
        <p className={styles.eyebrow}>Next up</p>
        <p className={styles.nextTitle}>Nothing lurking</p>
        <p className={styles.nextMeta}>The coast is clear… for now.</p>
      </section>
    );
  }

  const startMs = new Date(main.start).getTime();
  const endMs = new Date(main.end).getTime();
  const live = startMs <= nowMs;
  const mins = Math.max(0, Math.round(((live ? endMs : startMs) - nowMs) / 60000));
  const soon = !live && mins <= 15;
  const pct = live && endMs > startMs ? Math.min(100, ((nowMs - startMs) / (endMs - startMs)) * 100) : 0;

  return (
    <section className={`card ${styles.nextCard} ${live ? styles.live : ""} ${soon ? styles.soon : ""}`}>
      <div className={styles.nextHead}>
        <p className={styles.eyebrow}>{live ? "Happening now" : "Next up"}</p>
        <span className={styles.countdown}>{live ? `ends in ${span(mins)}` : `in ${span(mins)}`}</span>
      </div>
      <p className={styles.nextTitle}>{main.title}</p>
      <p className={styles.nextMeta}>
        {live ? `${timeOf(main.start)} – ${timeOf(main.end)}` : `${whenLabel(main, now)} – ${timeOf(main.end)}`}
        {main.location ? <span className={styles.loc}> · {main.location.split("\n")[0]}</span> : null}
      </p>
      {live && (
        <div className="progress" style={{ marginTop: 18 }}>
          <div className="progress-fill" style={{ width: `${pct}%` }} />
        </div>
      )}
      {after && (
        <p className={styles.after}>
          Then <strong>{after.title}</strong> · {whenLabel(after, now)}
        </p>
      )}
    </section>
  );
}

function CalendarStatus({ cal }: { cal: CalState }) {
  if (cal.status === "loading") return <p className={styles.muted}>Loading calendar…</p>;
  if (cal.status === "unconfigured")
    return (
      <p className={styles.muted}>
        Your calendar isn&apos;t connected yet. Open <strong>Calendar</strong> (top right) to add your iCloud link —
        it&apos;s tied to your account, so only you&apos;ll see it.
      </p>
    );
  if (cal.status === "signed-out")
    return (
      <p className={styles.muted}>
        Signed out. <Link href="/sign-in">Sign in again</Link> to load your calendar.
      </p>
    );
  if (cal.status === "error") return <p className={styles.muted}>{cal.message}</p>;
  return null;
}

function Agenda({ cal, now }: { cal: CalState; now: Date }) {
  const groups = useMemo(() => {
    if (cal.status !== "ok") return null;
    const nowMs = now.getTime();
    const today = dateKey(now);
    const tmr = dateKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1));
    const pick = (k: string) => {
      const evs = cal.events.filter((e) => dateKey(new Date(e.start)) === k || (e.allDay && k === today && new Date(e.start).getTime() <= nowMs && new Date(e.end).getTime() > nowMs));
      return {
        allDay: evs.filter((e) => e.allDay),
        timed: evs.filter((e) => !e.allDay && (k !== today || new Date(e.end).getTime() > nowMs)),
      };
    };
    return [
      { label: "Today", ...pick(today) },
      { label: "Tomorrow", ...pick(tmr) },
    ];
  }, [cal, now]);

  return (
    <section className={`card ${styles.agendaCard}`}>
      {!groups ? (
        <CalendarStatus cal={cal} />
      ) : (
        groups.map((g) => (
          <div key={g.label} className={styles.agendaGroup}>
            <p className={styles.eyebrow}>{g.label}</p>
            {g.allDay.length > 0 && (
              <div className={styles.chips}>
                {g.allDay.map((e) => (
                  <span key={e.id} className={styles.allDayChip}>
                    {e.title}
                  </span>
                ))}
              </div>
            )}
            {g.timed.length === 0 && g.allDay.length === 0 && <p className={styles.muted}>Nothing lurking</p>}
            <ul className={styles.agendaList}>
              {g.timed.slice(0, 6).map((e) => {
                const live = new Date(e.start).getTime() <= now.getTime();
                return (
                  <li key={e.id} className={live ? styles.agendaLive : undefined}>
                    <span className={styles.agendaTime}>{timeOf(e.start)}</span>
                    <span className={styles.agendaTitle}>{e.title}</span>
                  </li>
                );
              })}
              {g.timed.length > 6 && <li className={styles.muted}>+{g.timed.length - 6} more</li>}
            </ul>
          </div>
        ))
      )}
      {cal.status === "ok" && cal.errors.length > 0 && <p className={styles.warn}>{cal.errors.join(" · ")}</p>}
    </section>
  );
}

function RemindersStatus({ rem }: { rem: RemState }) {
  if (rem.status === "loading") return <p className={styles.muted}>Loading reminders…</p>;
  if (rem.status === "unconfigured")
    return (
      <p className={styles.muted}>
        Reminders aren&apos;t connected yet. Open <strong>Reminders</strong> (top right) to add your Apple ID —
        it&apos;s tied to your account, so only you&apos;ll see it.
      </p>
    );
  if (rem.status === "signed-out")
    return (
      <p className={styles.muted}>
        Signed out. <Link href="/sign-in">Sign in again</Link> to load your reminders.
      </p>
    );
  if (rem.status === "error") return <p className={styles.muted}>{rem.message}</p>;
  return null;
}

function RemindersPanel({ rem, now }: { rem: RemState; now: Date }) {
  const flat = useMemo(() => {
    if (rem.status !== "ok") return [];
    return rem.lists.flatMap((l) => l.items).slice(0, 8);
  }, [rem]);

  return (
    <section className={`card ${styles.remCard}`}>
      <p className={styles.eyebrow}>Reminders</p>
      {rem.status !== "ok" ? (
        <RemindersStatus rem={rem} />
      ) : flat.length === 0 ? (
        <p className={styles.muted}>Nothing outstanding.</p>
      ) : (
        <ul className={styles.remList}>
          {flat.map((it) => {
            const overdue = it.due ? new Date(it.due).getTime() < now.getTime() : false;
            return (
              <li key={it.id} className={overdue ? styles.remOverdue : undefined}>
                <span className={styles.remDot} />
                <span className={styles.remTitle}>{it.title}</span>
                <span className={styles.remMeta}>
                  {it.due ? new Date(it.due).toLocaleDateString([], { month: "short", day: "numeric" }) : it.list}
                </span>
              </li>
            );
          })}
        </ul>
      )}
      {rem.status === "ok" && rem.errors.length > 0 && <p className={styles.warn}>{rem.errors.join(" · ")}</p>}
    </section>
  );
}

function WeatherPanel({ wx, failed, place }: { wx: Weather | null; failed: boolean; place: Place }) {
  if (!wx) {
    return (
      <section className={`card ${styles.weatherCard}`}>
        <p className={styles.eyebrow}>{place.name}</p>
        <p className={styles.muted}>{failed ? "Weather unavailable right now — retrying." : "Loading weather…"}</p>
      </section>
    );
  }

  const c = wx.current;
  const currentHour = c.time.slice(0, 13);
  let startIdx = wx.hourly.time.findIndex((t) => t.slice(0, 13) >= currentHour);
  if (startIdx < 0) startIdx = 0;
  const hours = wx.hourly.time.slice(startIdx, startIdx + 8).map((t, i) => ({
    t,
    temp: Math.round(wx.hourly.temperature_2m[startIdx + i]),
    code: wx.hourly.weather_code[startIdx + i],
    pop: wx.hourly.precipitation_probability[startIdx + i] ?? 0,
  }));
  const todayIdx = Math.max(0, wx.daily.time.indexOf(c.time.slice(0, 10)));
  const days = wx.daily.time.slice(todayIdx, todayIdx + 5).map((d, i) => ({
    d,
    label: dayLabel(d, i),
    code: wx.daily.weather_code[todayIdx + i],
    hi: Math.round(wx.daily.temperature_2m_max[todayIdx + i]),
    lo: Math.round(wx.daily.temperature_2m_min[todayIdx + i]),
    pop: wx.daily.precipitation_probability_max[todayIdx + i] ?? 0,
  }));
  const allLo = Math.min(...days.map((d) => d.lo));
  const allHi = Math.max(...days.map((d) => d.hi));
  const range = Math.max(1, allHi - allLo);
  const day = c.is_day === 1;
  const sunset = wx.daily.sunset[todayIdx];
  // Before dawn the next sunrise is today's; after sunset it's tomorrow's.
  const nextSunrise =
    wx.daily.sunrise[todayIdx] && c.time < wx.daily.sunrise[todayIdx] ? wx.daily.sunrise[todayIdx] : wx.daily.sunrise[todayIdx + 1];

  return (
    <section className={`card ${styles.weatherCard}`}>
      <div className={styles.wxNow}>
        <div className={styles.wxIcon}>
          <WeatherIcon kind={kindOf(c.weather_code)} day={day} size={96} />
        </div>
        <div>
          <div className={styles.wxTemp}>{Math.round(c.temperature_2m)}°</div>
          <div className={styles.wxCond}>{describe(c.weather_code)}</div>
        </div>
        <div className={styles.wxFacts}>
          <span>{place.name}</span>
          <span>Feels {Math.round(c.apparent_temperature)}°</span>
          <span>
            H {days[0]?.hi}° · L {days[0]?.lo}°
          </span>
          <span>
            Wind {Math.round(c.wind_speed_10m)}
            {c.wind_gusts_10m > c.wind_speed_10m + 8 ? `–${Math.round(c.wind_gusts_10m)}` : ""} mph
          </span>
          {day && sunset && <span>Sunset {clockLabel(sunset)}</span>}
          {!day && nextSunrise && <span>Sunrise {clockLabel(nextSunrise)}</span>}
        </div>
      </div>

      <div className={styles.hourly}>
        {hours.map((h, i) => (
          <div key={h.t} className={styles.hour}>
            <span className={styles.hourLabel}>{i === 0 ? "Now" : hourLabel(h.t)}</span>
            <WeatherIcon kind={kindOf(h.code)} day={parseInt(h.t.slice(11, 13), 10) >= 7 && parseInt(h.t.slice(11, 13), 10) < 20} size={30} />
            <span className={styles.hourTemp}>{h.temp}°</span>
            <span className={styles.pop}>{h.pop >= 20 ? `${h.pop}%` : " "}</span>
          </div>
        ))}
      </div>

      <div className={styles.daily}>
        {days.map((d) => (
          <div key={d.d} className={styles.dayRow}>
            <span className={styles.dayName}>{d.label}</span>
            <WeatherIcon kind={kindOf(d.code)} size={26} />
            <span className={styles.pop}>{d.pop >= 20 ? `${d.pop}%` : ""}</span>
            <span className={styles.lo}>{d.lo}°</span>
            <span className={styles.bar}>
              <span
                className={styles.barFill}
                style={{ left: `${((d.lo - allLo) / range) * 100}%`, right: `${100 - ((d.hi - allLo) / range) * 100}%` }}
              />
            </span>
            <span className={styles.hi}>{d.hi}°</span>
          </div>
        ))}
      </div>
    </section>
  );
}

function CalendarSettings({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const { back, panel, close, dismiss } = useSwipeClose(onClose, { confirmEdits: true });
  const [value, setValue] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/calendar/settings")
      .then((r) => r.json())
      .then((d) => {
        if (!cancelled) setValue(d.calendarUrls ?? "");
      })
      .catch(() => {
        if (!cancelled) setError("Couldn't load your current settings.");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  async function save() {
    setSaving(true);
    setSaved(false);
    setError(null);
    try {
      const res = await fetch("/api/calendar/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ calendarUrls: value }),
      });
      if (!res.ok) {
        const e = await res.json().catch(() => ({}));
        throw new Error(e.error || "Failed to save.");
      }
      setSaved(true);
      onSaved();
      window.setTimeout(close, 700);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div ref={back} className={styles.settingsOverlay} onMouseDown={(e) => e.target === e.currentTarget && dismiss()}>
      <div ref={panel} className={styles.settingsPanel} role="dialog" aria-modal="true" aria-label="Settings">
        <SheetTop onClose={dismiss} />
        <p className={styles.eyebrow}>Your calendar</p>
        <p className={styles.muted}>
          Paste your iCloud &quot;Public Calendar&quot; link (webcal:// or https://). This is saved on your account
          only — nobody else&apos;s dashboard shows it, and you won&apos;t see anyone else&apos;s. For more than one,
          separate with commas; name one with <code>Label=</code>, e.g. <code>Work=webcal://…,Home=webcal://…</code>.
        </p>
        {loading ? (
          <p className={styles.muted}>Loading…</p>
        ) : (
          <>
            <textarea
              className={styles.settingsInput}
              value={value}
              onChange={(e) => setValue(e.target.value)}
              rows={4}
              placeholder="webcal://p01-calendars.icloud.com/published/2/…"
            />
            {error && <p className={styles.warn}>{error}</p>}
            <div style={{ display: "flex", gap: 8, marginTop: 14 }}>
              <button className={styles.toolBtn} disabled={saving} onClick={save}>
                {saving ? "Saving…" : saved ? "Saved" : "Save"}
              </button>
              <button className={styles.toolBtn} onClick={dismiss}>
                Close
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function RemindersSettings({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const { back, panel, close, dismiss } = useSwipeClose(onClose, { confirmEdits: true });
  const [appleId, setAppleId] = useState("");
  const [password, setPassword] = useState("");
  const [hasPassword, setHasPassword] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/reminders/settings")
      .then((r) => r.json())
      .then((d) => {
        if (cancelled) return;
        setAppleId(d.appleId ?? "");
        setHasPassword(Boolean(d.hasPassword));
      })
      .catch(() => {
        if (!cancelled) setError("Couldn't load your current settings.");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  async function save() {
    setSaving(true);
    setSaved(false);
    setError(null);
    try {
      const res = await fetch("/api/reminders/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ appleId, appPassword: password }),
      });
      if (!res.ok) {
        const e = await res.json().catch(() => ({}));
        throw new Error(e.error || "Failed to save.");
      }
      setSaved(true);
      if (password) setHasPassword(true);
      setPassword("");
      onSaved();
      window.setTimeout(close, 700);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  }

  async function disconnect() {
    setSaving(true);
    setError(null);
    try {
      const res = await fetch("/api/reminders/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ appleId: "", clearAll: true }),
      });
      if (!res.ok) throw new Error("Failed to disconnect.");
      setAppleId("");
      setHasPassword(false);
      setPassword("");
      onSaved();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div ref={back} className={styles.settingsOverlay} onMouseDown={(e) => e.target === e.currentTarget && dismiss()}>
      <div ref={panel} className={styles.settingsPanel} role="dialog" aria-modal="true" aria-label="Settings">
        <SheetTop onClose={dismiss} />
        <p className={styles.eyebrow}>Your reminders</p>
        <p className={styles.muted}>
          Apple doesn&apos;t offer a public link for Reminders the way it does for Calendar, so this needs your
          Apple ID plus an <strong>app-specific password</strong> — never your real Apple ID password. Create one at{" "}
          <strong>appleid.apple.com → Sign-In and Security → App-Specific Passwords</strong>. It talks straight to
          Apple and is saved on your account only — nobody else&apos;s dashboard shows it, and you can revoke it
          from your Apple ID any time.
        </p>
        {loading ? (
          <p className={styles.muted}>Loading…</p>
        ) : (
          <>
            <input
              className={styles.settingsInput}
              style={{ resize: "none" }}
              value={appleId}
              onChange={(e) => setAppleId(e.target.value)}
              placeholder="you@icloud.com"
              type="email"
              autoComplete="off"
            />
            <input
              className={styles.settingsInput}
              style={{ resize: "none" }}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder={hasPassword ? "•••••••• (saved — leave blank to keep)" : "abcd-efgh-ijkl-mnop"}
              type="password"
              autoComplete="off"
            />
            {error && <p className={styles.warn}>{error}</p>}
            <div style={{ display: "flex", gap: 8, marginTop: 14, flexWrap: "wrap" }}>
              <button className={styles.toolBtn} disabled={saving} onClick={save}>
                {saving ? "Saving…" : saved ? "Saved" : "Save"}
              </button>
              <button className={styles.toolBtn} onClick={dismiss}>
                Close
              </button>
              {(appleId || hasPassword) && (
                <button className={styles.toolBtn} disabled={saving} onClick={disconnect}>
                  Disconnect
                </button>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

// ---------------- Page ----------------

export default function DashboardPage() {
  const now = useTicker(15_000);
  const awake = useWakeLock();
  const [wx, setWx] = useState<Weather | null>(null);
  const [wxFailed, setWxFailed] = useState(false);
  const [cal, setCal] = useState<CalState>({ status: "loading" });
  const [rem, setRem] = useState<RemState>({ status: "loading" });
  const [updated, setUpdated] = useState<Date | null>(null);
  const [chrome, setChrome] = useState(true);
  const [shift, setShift] = useState({ x: 0, y: 0 });
  const [isFull, setIsFull] = useState(false);
  const [place, setPlace] = useState<Place>(FALLBACK_PLACE);
  const [showCalendarSettings, setShowCalendarSettings] = useState(false);
  const [showRemindersSettings, setShowRemindersSettings] = useState(false);
  const hideTimer = useRef<number | null>(null);

  // Resolve where this account is actually logged in from (IP-based, the
  // same free lookup the homepage's weather effects use), so the weather
  // panel follows whoever's signed in rather than staying pinned to one
  // room's coordinates. Runs once per page load; silently keeps the
  // fallback location if the lookup fails or is slow.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch("https://ipapi.co/json/");
        if (!res.ok) return;
        const geo = await res.json();
        const { latitude, longitude, city, timezone } = geo ?? {};
        if (cancelled || !latitude || !longitude) return;
        setPlace({
          name: typeof city === "string" && city ? city : FALLBACK_PLACE.name,
          lat: latitude,
          lon: longitude,
          tz: typeof timezone === "string" && timezone ? timezone : FALLBACK_PLACE.tz,
        });
      } catch {
        // Keep the fallback location — weather still works, just for
        // Bozeman instead of wherever this account actually signed in from.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const loadWeather = useCallback(async (p: Place) => {
    try {
      const url =
        `https://api.open-meteo.com/v1/forecast?latitude=${p.lat}&longitude=${p.lon}` +
        `&current=temperature_2m,apparent_temperature,weather_code,wind_speed_10m,wind_gusts_10m,relative_humidity_2m,is_day` +
        `&hourly=temperature_2m,weather_code,precipitation_probability` +
        `&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,sunrise,sunset` +
        `&temperature_unit=fahrenheit&wind_speed_unit=mph&timezone=${encodeURIComponent(p.tz)}&forecast_days=7`;
      const res = await fetch(url, { cache: "no-store" });
      if (!res.ok) throw new Error();
      setWx(await res.json());
      setWxFailed(false);
      setUpdated(new Date());
    } catch {
      setWxFailed(true); // keep showing the last good reading if we have one
    }
  }, []);

  const signedOutResponse = (res: Response) =>
    res.status === 401 || res.status === 404 || res.type === "opaqueredirect" || res.status === 307 || res.status === 302;

  const loadCalendar = useCallback(async () => {
    try {
      const res = await fetch("/api/calendar", { cache: "no-store", redirect: "manual" });
      if (signedOutResponse(res)) {
        setCal({ status: "signed-out" });
        return;
      }
      if (!res.ok) throw new Error();
      const data = await res.json();
      if (!data.configured) setCal({ status: "unconfigured" });
      else setCal({ status: "ok", events: data.events ?? [], errors: data.errors ?? [] });
      setUpdated(new Date());
    } catch {
      // Keep the last good calendar on screen; only show an error if we never had one.
      setCal((prev) => (prev.status === "ok" ? prev : { status: "error", message: "Couldn't load the calendar — retrying." }));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const loadReminders = useCallback(async () => {
    try {
      const res = await fetch("/api/reminders", { cache: "no-store", redirect: "manual" });
      if (signedOutResponse(res)) {
        setRem({ status: "signed-out" });
        return;
      }
      if (!res.ok) throw new Error();
      const data = await res.json();
      if (!data.configured) setRem({ status: "unconfigured" });
      else setRem({ status: "ok", lists: data.lists ?? [], errors: data.errors ?? [] });
    } catch {
      // Keep the last good reminders on screen; only show an error if we never had any.
      setRem((prev) => (prev.status === "ok" ? prev : { status: "error", message: "Couldn't load reminders — retrying." }));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Data refresh loops (+ refresh when the screen comes back on, or as soon
  // as the resolved location moves off the fallback and onto the real one).
  useEffect(() => {
    loadWeather(place);
    loadCalendar();
    if (SHOW_REMINDERS) loadReminders();
    const w = window.setInterval(() => loadWeather(place), WEATHER_EVERY_MS);
    const c = window.setInterval(loadCalendar, CALENDAR_EVERY_MS);
    const r = SHOW_REMINDERS ? window.setInterval(loadReminders, REMINDERS_EVERY_MS) : null;
    const onVisible = () => {
      if (document.visibilityState === "visible") {
        loadWeather(place);
        loadCalendar();
        if (SHOW_REMINDERS) loadReminders();
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(w);
      window.clearInterval(c);
      if (r !== null) window.clearInterval(r);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [loadWeather, loadCalendar, loadReminders, place]);

  // Reload every few hours so new deploys and a fresh session get picked up.
  useEffect(() => {
    const t = window.setTimeout(() => window.location.reload(), RELOAD_EVERY_MS);
    return () => window.clearTimeout(t);
  }, []);

  // Burn-in protection: drift the whole layout a few pixels every 10 min.
  useEffect(() => {
    const t = window.setInterval(() => {
      setShift({ x: Math.round((Math.random() - 0.5) * 10), y: Math.round((Math.random() - 0.5) * 10) });
    }, 10 * 60 * 1000);
    return () => window.clearInterval(t);
  }, []);

  // Controls fade out when nobody's touching it.
  useEffect(() => {
    const wake = () => {
      setChrome(true);
      if (hideTimer.current) window.clearTimeout(hideTimer.current);
      hideTimer.current = window.setTimeout(() => setChrome(false), 4000);
    };
    wake();
    const onFs = () => setIsFull(Boolean(document.fullscreenElement));
    window.addEventListener("pointermove", wake);
    window.addEventListener("pointerdown", wake);
    document.addEventListener("fullscreenchange", onFs);
    return () => {
      window.removeEventListener("pointermove", wake);
      window.removeEventListener("pointerdown", wake);
      document.removeEventListener("fullscreenchange", onFs);
      if (hideTimer.current) window.clearTimeout(hideTimer.current);
    };
  }, []);

  const toggleFull = () => {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else document.documentElement.requestFullscreen?.().catch(() => {});
  };

  const hour = now?.getHours() ?? 12;
  const night = hour >= NIGHT_START || hour < NIGHT_END;

  return (
    <div className={`${styles.root} ${night ? styles.night : ""} ${chrome ? "" : styles.idle}`}>
      <AliveBackground />
      <HalloweenDecor />

      <div className={styles.toolbar} data-visible={chrome}>
        <Link href="/" className={styles.toolBtn}>
          ← Home
        </Link>
        <button className={styles.toolBtn} onClick={() => setShowCalendarSettings(true)}>
          Calendar
        </button>
        {SHOW_REMINDERS && (
          <button className={styles.toolBtn} onClick={() => setShowRemindersSettings(true)}>
            Reminders
          </button>
        )}
        <button className={styles.toolBtn} onClick={toggleFull}>
          {isFull ? "Exit full screen" : "Full screen"}
        </button>
      </div>

      <main className={styles.board} style={{ transform: `translate3d(${shift.x}px, ${shift.y}px, 0)` }}>
        <div className={styles.left}>
          <Clock />
          {SHOW_REMINDERS && now && <RemindersPanel rem={rem} now={now} />}
          {now && <NextUp cal={cal} now={now} />}
        </div>
        <div className={styles.right}>
          <WeatherPanel wx={wx} failed={wxFailed} place={place} />
          {now && <Agenda cal={cal} now={now} />}
        </div>
      </main>

      {showCalendarSettings && (
        <CalendarSettings onClose={() => setShowCalendarSettings(false)} onSaved={() => loadCalendar()} />
      )}
      {SHOW_REMINDERS && showRemindersSettings && (
        <RemindersSettings onClose={() => setShowRemindersSettings(false)} onSaved={() => loadReminders()} />
      )}

      <footer className={styles.footer}>
        {updated ? `Updated ${updated.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}` : " "}
        {awake ? " · screen stays on" : ""}
      </footer>
    </div>
  );
}

