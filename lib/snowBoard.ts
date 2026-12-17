// Shared, client-safe types + helpers for the Snow Day Board (the crew-availability + weather view
// inside the Snow removal tab). The board is read-only here: it shows what the morning refresh task
// pulled from each crew member's Google Calendar into Supabase.

export type BoardKind = "out" | "snow" | "booked" | "clear";

export type BoardEvent = { at: string; t: string };

export type BoardRec = { kind: BoardKind; label: string; allDay: string; events: BoardEvent[] };

export type BoardCrew = { id: string; name: string };

export type BoardData = { syncedAt: string | null; crew: BoardCrew[]; sched: Record<string, BoardRec> };

export const BOZEMAN = { lat: 45.6793, lon: -111.0373 };
export const BOARD_DAYS = 14;

export const KIND_LABEL: Record<BoardKind, string> = { out: "Out", snow: "Snow", booked: "Booked", clear: "—" };

export type Day = { key: string; dow: string; md: string; long: string };

/** Local YYYY-MM-DD for a Date. */
export function isoDay(d: Date): string {
  return d.toLocaleDateString("en-CA");
}

/** The rolling window of days (today .. today+n-1) in the viewer's local time. */
export function windowDays(from: Date = new Date(), n: number = BOARD_DAYS): Day[] {
  const out: Day[] = [];
  for (let i = 0; i < n; i++) {
    const d = new Date(from);
    d.setDate(from.getDate() + i);
    out.push({
      key: isoDay(d),
      dow: d.toLocaleDateString(undefined, { weekday: "short" }),
      md: `${d.getMonth() + 1}/${d.getDate()}`,
      long: d.toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric" }),
    });
  }
  return out;
}

// ---- weather (Open-Meteo, client-side, no key) ----

export type WxDay = { code: number; hi: number; lo: number; snow: number; pop: number | null };

export const WEATHER_URL =
  `https://api.open-meteo.com/v1/forecast?latitude=${BOZEMAN.lat}&longitude=${BOZEMAN.lon}` +
  `&daily=weather_code,temperature_2m_max,temperature_2m_min,snowfall_sum,precipitation_probability_max` +
  `&temperature_unit=fahrenheit&precipitation_unit=inch&timezone=America%2FDenver&forecast_days=14`;

export function wmoIcon(code: number, snow: number): string {
  if (snow > 0) return "❄️";
  if (code === 0) return "☀️";
  if (code === 1 || code === 2) return "⛅";
  if (code === 3) return "☁️";
  if (code === 45 || code === 48) return "\u{1F32B}️";
  if (code >= 51 && code <= 67) return "\u{1F327}️";
  if (code >= 71 && code <= 77) return "❄️";
  if (code >= 80 && code <= 82) return "\u{1F326}️";
  if (code >= 85 && code <= 86) return "❄️";
  if (code >= 95) return "⛈️";
  return "☁️";
}

export function snowText(inches: number): string {
  return `${inches < 0.1 ? "<0.1" : inches.toFixed(inches < 1 ? 1 : 0)}" snow`;
}
