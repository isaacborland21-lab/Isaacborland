// Server-only: turns a crew member's Google Calendar feed into Snow Day Board rows. The rules match the
// "UB Snow Day Board — morning refresh" scheduled task, so a check from the site and the morning run agree.
import { eventsBetween, type CalendarEvent } from "@/lib/ical";
import { denverDay } from "@/lib/snowBoardServer";
import { BOARD_DAYS } from "@/lib/snowBoard";

export const BOARD_TZ = "America/Denver";
const DAY_MS = 86_400_000;
const FETCH_MS = 10_000;

export type SchedRow = {
  id: string;
  crew_id: string;
  date: string;
  kind: "out" | "snow" | "booked" | "clear";
  label?: string;
  all_day?: string;
  events?: { at: string; t: string }[];
};

/** The board's day keys: today in Denver and the 13 after it. */
export function boardDays(now: Date = new Date()): string[] {
  const noon = new Date(denverDay(now) + "T12:00:00Z").getTime();
  return Array.from({ length: BOARD_DAYS }, (_, i) => new Date(noon + i * DAY_MS).toISOString().slice(0, 10));
}

/** Only Google's own private calendar feeds: the server fetches this address, so nothing else is let through. */
export function cleanFeedUrl(raw: string): string | null {
  try {
    const u = new URL(raw.trim().replace(/^webcals?:/i, "https:"));
    if (u.protocol !== "https:" || u.hostname !== "calendar.google.com" || u.port || u.username || u.password) return null;
    if (!/^\/calendar\/ical\/[^/]+\/(private-[^/]+|public)\/(basic|full)\.ics$/.test(u.pathname)) return null;
    return u.origin + u.pathname;
  } catch {
    return null;
  }
}

/** The feed's text, or null if Google didn't give back a calendar. */
export async function fetchFeed(url: string): Promise<string | null> {
  try {
    const res = await fetch(url, { cache: "no-store", redirect: "error", headers: { Accept: "text/calendar" }, signal: AbortSignal.timeout(FETCH_MS) });
    if (!res.ok) return null;
    const text = await res.text();
    return text.includes("BEGIN:VCALENDAR") ? text : null;
  } catch {
    return null;
  }
}

const isOut = (title: string) => /\bout\b/i.test(title) || /vacation|pto|time off/i.test(title);
const capWords = (t: string) => (t === t.toLowerCase() ? t.replace(/(^|\s)\S/g, (c) => c.toUpperCase()) : t);

/** "Micheal Out for Christmas (walla walla)" → "Christmas — Walla Walla"; "Stevie Out - Denver" → "Denver". */
export function outLabel(title: string): string {
  const inParens = /\(([^)]+)\)/.exec(title)?.[1].trim() ?? "";
  const rest = title.replace(/\([^)]*\)/g, " ").replace(/\s+/g, " ").trim();
  const after = /\bout\b(.*)$/i.exec(rest)?.[1].replace(/^[\s\-–—:,]+/, "").replace(/^for\s+/i, "").trim() ?? "";
  return [after, inParens].filter(Boolean).map(capWords).join(" — ") || title.trim();
}

function clock(iso: string): string {
  return new Date(iso).toLocaleTimeString("en-US", { timeZone: BOARD_TZ, hour: "numeric", minute: "2-digit" }).replace(/\s/g, " ");
}

/** One person's rows for the given days. A day with nothing on it gets no row. */
export function rowsFor(crewId: string, feed: string, days: string[]): SchedRow[] {
  const first = new Date(days[0] + "T00:00:00Z").getTime();
  // a day of slack each side covers the Denver offset; the day keys below do the exact cut
  const events = eventsBetween(feed, new Date(first - DAY_MS), new Date(first + (days.length + 1) * DAY_MS), BOARD_TZ);
  const allDay = events.filter((e) => e.allDay);
  const timed = events.filter((e) => !e.allDay).sort((a, b) => a.start.localeCompare(b.start));
  // An all-day event's end is the morning after its last day.
  const covers = (e: CalendarEvent, day: string) => {
    const from = denverDay(new Date(e.start));
    return day === from || (day > from && day < denverDay(new Date(e.end)));
  };

  const rows: SchedRow[] = [];
  for (const day of days) {
    const whole = allDay.filter((e) => covers(e, day));
    const work = timed.filter((e) => denverDay(new Date(e.start)) === day);
    const away = whole.find((e) => isOut(e.title));
    const notes = whole.filter((e) => !isOut(e.title)).map((e) => e.title.trim());
    if (!whole.length && !work.length) continue;

    const row: SchedRow = { id: `${crewId}__${day}`, crew_id: crewId, date: day, kind: "clear" };
    const snow = work.find((e) => /snow/i.test(e.title));
    if (away) {
      row.kind = "out";
      row.label = outLabel(away.title);
    } else if (snow) {
      row.kind = "snow";
      row.label = `${clock(snow.start)} shift`;
    } else if (work.length) {
      row.kind = "booked";
      row.label = `${work.length} task${work.length === 1 ? "" : "s"}`;
    }
    if (notes.length) row.all_day = notes.join(" · ");
    if (work.length) row.events = work.map((e) => ({ at: clock(e.start), t: e.title.trim() }));
    rows.push(row);
  }
  return rows;
}
