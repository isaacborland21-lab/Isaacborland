import { Fail, Fields, Ok, clean, csvSafe, isDate, localDate, localParts } from "@/lib/graffiti";

// Pure logic for the Delinquent sidewalks tab. No database, no Next.js: the API routes, the tab and the tests
// all share this file, so keep it safe to load in the browser.
//
// What it replaces: the crew's "Delinquent Sidewalk Snow Removal Property Completion Form" (Google Form).
// One row = one property the crew cleared (or started to clear) because the owner didn't. The form asked for:
//   address · date of removal · time arrived · time left · square feet cleared · asked to leave by the owner? · notes
// Here the phone fills most of it: GPS gives the address, "Arrived" stamps the arrival time and the date,
// "Done" stamps the time left. The crew only types the square feet and answers the yes/no.
// The city bills these in half-month periods (Feb 1-15, Feb 16-28...), so the report works in those.

export const SIDEWALK_STATUSES = ["on_site", "done"] as const;
export type SidewalkStatus = (typeof SIDEWALK_STATUSES)[number];
export const SIDEWALK_STATUS_LABEL: Record<SidewalkStatus, string> = { on_site: "On site", done: "Done" };

// ---------- Job status (what the crew did at the property) ----------
//
// Separate from status above (on site / done, which drives the clock). Set any time after the before photo, so
// on site or done. Optional: blank until someone picks one, and never required to tap Done.
export const JOB_STATUSES = ["cleared", "salted", "cleared_salted", "partial", "return", "no_access"] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];
export const JOB_STATUS_LABEL: Record<JobStatus, string> = {
  cleared: "Cleared",
  salted: "Salted",
  cleared_salted: "Cleared + salted",
  partial: "Partly cleared",
  return: "Needs a return trip",
  no_access: "Couldn't access",
};
export function isJobStatus(v: unknown): v is JobStatus {
  return typeof v === "string" && (JOB_STATUSES as readonly string[]).includes(v);
}
/** "cleared_salted" -> JobStatus. Blank -> null (no status). */
export function parseJobStatus(v: string | null | undefined): Ok<{ value: JobStatus | null }> | Fail {
  const s = (v ?? "").trim();
  if (s === "") return { ok: true, value: null };
  if (!isJobStatus(s)) return { ok: false, error: "Pick a job status from the list." };
  return { ok: true, value: s };
}
export const jobStatusText = (v: JobStatus | null | undefined) => (v ? JOB_STATUS_LABEL[v] : "");

/** A typo guard (a city block of sidewalk is a few thousand sq ft), not a business limit. */
export const MAX_SQFT = 1_000_000;
/** A property visit longer than this is almost certainly a wrong time typed in. */
export const MAX_VISIT_MIN = 16 * 60;
export const MAX_DAYS_BACK = 366;

/** One photo beyond before / after. `at` = when it was added. */
export type SidewalkPhoto = { id: number; name: string; at: string; by: string | null };
export const MAX_MORE_PHOTOS = 30;

export type Sidewalk = {
  id: number;
  status: SidewalkStatus;
  address: string;
  lat: number | null;
  lng: number | null;
  /** Date of removal, a local calendar day YYYY-MM-DD. */
  work_date: string;
  arrived_at: string | null;
  left_at: string | null;
  /** Times the crew paused the job and went away, oldest first. The last one has back: null while still away. */
  breaks: Break[] | null;
  sqft: number | null;
  /** Asked to leave by the owner before the work was finished. Null until answered. */
  asked_to_leave: boolean | null;
  notes: string | null;
  /** What the crew did there (cleared, salted...). Null until someone picks one. */
  job_status: JobStatus | null;
  /** The measured pieces of sidewalk (length x width, feet). Null for rows typed as one total before measurements existed. */
  sections: Section[] | null;
  /** Photo file names in the private bucket (see /api/sidewalks/photo/[name]). */
  before_photo: string | null;
  after_photo: string | null;
  /** Extra photos, oldest first. */
  photos: SidewalkPhoto[];
  created_at: string;
  created_by_name: string | null;
  done_by_name: string | null;
  /** Set by the server: true when the signed-in person logged it. */
  mine?: boolean;
};

type Meta = { owner?: boolean; tabAdmin?: Record<string, boolean | undefined> } | null | undefined;

/** May log and see delinquent sidewalks: the owner, or anyone given the "sidewalks" switch in the Admin tab. */
export function canUseSidewalks(meta: Meta): boolean {
  if (!meta) return false;
  return meta.owner === true || meta.tabAdmin?.sidewalks === true;
}

/** May open the period report (totals + CSV for billing): the owner, or the sidewalks switch AND the invoice switch. */
export function canReportSidewalks(meta: Meta): boolean {
  if (!meta) return false;
  return meta.owner === true || (meta.tabAdmin?.sidewalks === true && meta.tabAdmin?.invoice === true);
}

export function isSidewalkStatus(v: unknown): v is SidewalkStatus {
  return typeof v === "string" && (SIDEWALK_STATUSES as readonly string[]).includes(v);
}

// ---------- Measurements: length x width sections ----------

/** One measured piece of sidewalk, in feet. A corner lot is usually two: the front walk and the side walk. */
export type Section = { l: number; w: number };
export const MAX_SECTIONS = 20;
/** Feet. A typo guard: no single run of sidewalk is longer than this. */
export const MAX_SIDE_FT = 5000;

const sideNum = (v: unknown): number | null | "bad" => {
  const s = typeof v === "number" ? String(v) : typeof v === "string" ? v.trim().replace(/\s*(ft|feet|')\s*$/i, "") : "";
  if (s === "") return null;
  if (!/^\d+(\.\d+)?$|^\.\d+$/.test(s)) return "bad";
  const n = Number(s);
  if (!(n > 0) || n > MAX_SIDE_FT) return "bad";
  return Math.round(n * 100) / 100;
};

/** Square feet of a set of sections, rounded to a whole number. */
export const sectionsArea = (secs: Section[]) => Math.round(secs.reduce((n, x) => n + x.l * x.w, 0));

/**
 * The measurement boxes, sent as JSON: [{"l":"42","w":"5"},{"l":"30","w":"4.5"}]. Rows with both boxes blank are
 * ignored; a row with only one filled in is an error. No rows at all -> sections [] (the caller decides if that's ok).
 */
export function parseSections(raw: string | undefined): Ok<{ sections: Section[]; sqft: number }> | Fail {
  let list: unknown;
  try {
    list = JSON.parse((raw ?? "").trim() || "[]");
  } catch {
    return { ok: false, error: "The measurements didn't come through. Try again." };
  }
  if (!Array.isArray(list)) return { ok: false, error: "The measurements didn't come through. Try again." };
  const out: Section[] = [];
  for (let i = 0; i < list.length; i++) {
    const item = (list[i] ?? {}) as { l?: unknown; w?: unknown };
    const l = sideNum(item.l);
    const w = sideNum(item.w);
    if (l === null && w === null) continue;
    const n = i + 1;
    if (l === "bad" || w === "bad") return { ok: false, error: `Section ${n}: length and width must be feet, like 42 or 4.5.` };
    if (l === null) return { ok: false, error: `Section ${n} needs a length.` };
    if (w === null) return { ok: false, error: `Section ${n} needs a width.` };
    out.push({ l, w });
  }
  if (out.length > MAX_SECTIONS) return { ok: false, error: `At most ${MAX_SECTIONS} sections.` };
  const sqft = sectionsArea(out);
  if (sqft > MAX_SQFT) return { ok: false, error: "That's too many square feet. Check the measurements." };
  return { ok: true, sections: out, sqft };
}

const ftText = (n: number) => String(n);
/** "42 x 5 + 30 x 4.5" */
export function sectionsText(secs: Section[] | null | undefined): string {
  if (!secs || secs.length === 0) return "";
  return secs.map((x) => `${ftText(x.l)} x ${ftText(x.w)}`).join(" + ");
}

/**
 * Square feet from the request: the sections when sent (the normal case), else the old single number (kept so an
 * older copy of the app, or a row typed before measurements, still works).
 */
function areaFrom(fields: Fields): Ok<{ sqft: number | null; sections: Section[] | null; sent: boolean }> | Fail {
  if (Object.prototype.hasOwnProperty.call(fields, "sections")) {
    const p = parseSections(fields.sections);
    if (!p.ok) return p;
    if (p.sections.length > 0) return { ok: true, sqft: p.sqft, sections: p.sections, sent: true };
    if ((fields.sqft ?? "").trim() === "") return { ok: true, sqft: null, sections: null, sent: true };
  }
  if (Object.prototype.hasOwnProperty.call(fields, "sqft")) {
    const sq = parseSqft(fields.sqft);
    if (!sq.ok) return sq;
    return { ok: true, sqft: sq.value, sections: null, sent: true };
  }
  return { ok: true, sqft: null, sections: null, sent: false };
}

// ---------- Small parsers ----------

/** "1,250" / "1250 sq ft" -> 1250. Blank -> null. Whole square feet, 0 allowed (asked to leave before starting). */
export function parseSqft(v: string | null | undefined): Ok<{ value: number | null }> | Fail {
  const s = (v ?? "").trim().replace(/,/g, "").replace(/\s*(sq\.?\s*ft\.?|sqft|ft2|sf)\s*$/i, "");
  if (s === "") return { ok: true, value: null };
  if (!/^\d+(\.\d+)?$/.test(s)) return { ok: false, error: "Square feet must be a number, like 450." };
  const n = Math.round(Number(s));
  if (n > MAX_SQFT) return { ok: false, error: "That's too many square feet. Check the number." };
  return { ok: true, value: n };
}

/** "yes" / "no" (also true/false) -> boolean. Blank -> null. */
export function parseYesNo(v: string | null | undefined): Ok<{ value: boolean | null }> | Fail {
  const s = (v ?? "").trim().toLowerCase();
  if (s === "") return { ok: true, value: null };
  if (s === "yes" || s === "true") return { ok: true, value: true };
  if (s === "no" || s === "false") return { ok: true, value: false };
  return { ok: false, error: "Answer yes or no: were you asked to leave?" };
}

/** "07:30" / "7:30" / "19:05" (24-hour, what a phone's time picker sends) -> minutes after midnight. */
export function parseClock(v: string | null | undefined): number | null {
  const m = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec((v ?? "").trim());
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (h > 23 || mi > 59) return null;
  return h * 60 + mi;
}

const iso = (ms: number) => new Date(ms).toISOString();
const DAY_MS = 86_400_000;

/** The instant a wall-clock time happens on a calendar day in `tz` (daylight saving handled). */
export function zonedMs(day: string, minuteOfDay: number, tz: string): number {
  const [y, mo, d] = day.split("-").map(Number);
  const guess = Date.UTC(y, mo - 1, d, Math.floor(minuteOfDay / 60), minuteOfDay % 60, 0);
  let ms = guess;
  for (let i = 0; i < 2; i++) {
    const p = localParts(iso(ms), tz);
    ms = guess - (Date.UTC(Number(p.y), Number(p.mo) - 1, Number(p.d), Number(p.h), Number(p.mi), Number(p.s)) - ms);
  }
  return ms;
}

/** "07:30" for an instant in `tz` (to prefill the time boxes when editing). */
export function clockOf(isoStr: string | null, tz: string): string {
  if (!isoStr) return "";
  const p = localParts(isoStr, tz);
  return `${p.h}:${p.mi}`;
}

/** The day after YYYY-MM-DD. */
export function nextDay(day: string): string {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d) + DAY_MS).toISOString().slice(0, 10);
}

/** A date of removal: a real date, not in the future, not more than a year back (catches 2025 typed for 2026). */
export function checkWorkDate(raw: string | undefined, nowMs: number, tz: string): Ok<{ day: string }> | Fail {
  const day = (raw ?? "").trim();
  if (!isDate(day)) return { ok: false, error: "Pick the date of removal." };
  const today = localDate(iso(nowMs), tz);
  if (day > today) return { ok: false, error: "The date of removal can't be in the future." };
  const [y, m, d] = day.split("-").map(Number);
  if (nowMs - Date.UTC(y, m - 1, d) > MAX_DAYS_BACK * DAY_MS) return { ok: false, error: "That date is more than a year back. Check the year." };
  return { ok: true, day };
}

/**
 * Arrived / left typed as clock times on the date of removal. A "left" earlier than "arrived" is read as
 * crossing midnight (11:40 PM -> 12:20 AM), as long as the visit stays under MAX_VISIT_MIN.
 */
export function visitTimes(day: string, arrived: string | undefined, left: string | undefined, tz: string): Ok<{ arrived_at: string; left_at: string | null }> | Fail {
  const a = parseClock(arrived);
  if (a === null) return { ok: false, error: "Enter the time you arrived." };
  const arrivedMs = zonedMs(day, a, tz);
  if ((left ?? "").trim() === "") return { ok: true, arrived_at: iso(arrivedMs), left_at: null };
  const l = parseClock(left);
  if (l === null) return { ok: false, error: "Enter the time you left." };
  let leftMs = zonedMs(day, l, tz);
  if (leftMs < arrivedMs) leftMs = zonedMs(nextDay(day), l, tz);
  if (leftMs - arrivedMs > MAX_VISIT_MIN * 60_000) return { ok: false, error: "Time left is before time arrived. Check both times (and AM / PM)." };
  return { ok: true, arrived_at: iso(arrivedMs), left_at: iso(leftMs) };
}

// ---------- Pausing (leave and come back) ----------

/** One stretch away from the property. back is null while the crew is still away. */
export type Break = { out: string; back: string | null };
export const MAX_BREAKS = 50;

/** When the current pause started, or null when the clock is running (or the job is done). */
export function pausedSince(r: { status: SidewalkStatus; breaks?: Break[] | null }): string | null {
  if (r.status !== "on_site" || !r.breaks || r.breaks.length === 0) return null;
  const last = r.breaks[r.breaks.length - 1];
  return last.back === null ? last.out : null;
}

/** Milliseconds spent away between two moments. Only the part of a break inside the visit counts. */
export function awayMs(breaks: Break[] | null | undefined, fromMs: number, toMs: number): number {
  return (breaks ?? []).reduce((n, b) => {
    const start = Math.max(fromMs, Date.parse(b.out));
    const end = Math.min(toMs, b.back === null ? toMs : Date.parse(b.back));
    return end > start ? n + (end - start) : n;
  }, 0);
}

/** Milliseconds actually worked so far: arrival to now (or to the time left), minus time away. */
export function workedMs(r: { arrived_at: string | null; left_at: string | null; breaks?: Break[] | null }, nowMs: number): number {
  if (!r.arrived_at) return 0;
  const a = Date.parse(r.arrived_at);
  const b = r.left_at ? Date.parse(r.left_at) : nowMs;
  return Math.max(0, b - a - awayMs(r.breaks, a, b));
}

/** Whole minutes away during a finished visit (0 when it was never paused). */
export function minutesAway(r: { arrived_at: string | null; left_at: string | null; breaks?: Break[] | null }): number {
  if (!r.arrived_at || !r.left_at) return 0;
  return Math.round(awayMs(r.breaks, Date.parse(r.arrived_at), Date.parse(r.left_at)) / 60_000);
}

/** Whole minutes on site not counting time away, or null while still there. */
export function minutesOnSite(r: { arrived_at: string | null; left_at: string | null; breaks?: Break[] | null }): number | null {
  if (!r.arrived_at || !r.left_at) return null;
  const a = Date.parse(r.arrived_at);
  const b = Date.parse(r.left_at);
  if (Number.isNaN(a) || Number.isNaN(b) || b < a) return null;
  return Math.round(workedMs(r, b) / 60_000);
}

function parseCoord(v: string | undefined, limit: number): number | null {
  const s = (v ?? "").trim();
  if (s === "") return null;
  const n = Number(s);
  if (!Number.isFinite(n) || Math.abs(n) > limit) return null;
  return n;
}
function pinOf(fields: Fields): { lat: number | null; lng: number | null } {
  const lat = parseCoord(fields.lat, 90);
  const lng = parseCoord(fields.lng, 180);
  if (lat === null || lng === null) return { lat: null, lng: null };
  return { lat: Math.round(lat * 1e6) / 1e6, lng: Math.round(lng * 1e6) / 1e6 };
}

const ADDRESS_MAX = 200;
const NOTES_MAX = 2000;

/** What a finished visit must have, as the crew would read it. */
function missingForDone(v: { sqft: number | null; asked_to_leave: boolean | null }): string[] {
  const out: string[] = [];
  if (v.sqft === null) out.push("the sidewalk measurements (length and width)");
  if (v.asked_to_leave === null) out.push("whether the owner asked you to leave");
  return out;
}
const needMsg = (missing: string[]) => `Fill in ${missing.join(" and ")}.`;

// ---------- Create ----------

export type NewSidewalk = {
  status: SidewalkStatus;
  address: string;
  lat: number | null;
  lng: number | null;
  work_date: string;
  arrived_at: string;
  left_at: string | null;
  sqft: number | null;
  sections: Section[] | null;
  asked_to_leave: boolean | null;
  notes: string | null;
  job_status: JobStatus | null;
};

/**
 * mode "arrive" (default): the crew just got to the property. Address required; the date of removal and the
 *   arrival time are now. Square feet and the yes/no come when they tap Done.
 * mode "done": logging a property after the fact, like the old form: every field typed in.
 */
export function computeSidewalkCreate(fields: Fields, nowMs: number, tz: string): Ok<{ row: NewSidewalk }> | Fail {
  const address = clean(fields.address, ADDRESS_MAX);
  if (!address) return { ok: false, error: "Enter the property address (or tap Use GPS)." };
  const pin = pinOf(fields);
  const notes = clean(fields.notes, NOTES_MAX);
  const js = parseJobStatus(fields.job_status);
  if (!js.ok) return js;
  const job_status = js.value;

  if (fields.mode !== "done") {
    return {
      ok: true,
      row: { status: "on_site", address, ...pin, work_date: localDate(iso(nowMs), tz), arrived_at: iso(nowMs), left_at: null, sqft: null, sections: null, asked_to_leave: null, notes, job_status },
    };
  }

  const day = checkWorkDate(fields.work_date, nowMs, tz);
  if (!day.ok) return day;
  if ((fields.left ?? "").trim() === "") return { ok: false, error: "Enter the time you left." };
  const t = visitTimes(day.day, fields.arrived, fields.left, tz);
  if (!t.ok) return t;
  if (t.left_at !== null && Date.parse(t.left_at) > nowMs + 5 * 60_000) return { ok: false, error: "Time left can't be in the future." };
  const area = areaFrom(fields);
  if (!area.ok) return area;
  const yn = parseYesNo(fields.asked_to_leave);
  if (!yn.ok) return yn;
  // asked to leave before anything was cleared: 0 square feet, not a missing answer
  const sqft = area.sqft ?? (yn.value === true ? 0 : null);
  const missing = missingForDone({ sqft, asked_to_leave: yn.value });
  if (missing.length) return { ok: false, error: needMsg(missing) };
  return {
    ok: true,
    row: {
      status: "done",
      address,
      ...pin,
      work_date: day.day,
      arrived_at: t.arrived_at,
      left_at: t.left_at,
      sqft,
      sections: area.sections,
      asked_to_leave: yn.value,
      notes,
      job_status,
    },
  };
}

// ---------- Update ----------

export type CurrentSidewalk = Pick<Sidewalk, "status" | "work_date" | "arrived_at" | "left_at" | "sqft" | "asked_to_leave"> & { breaks?: Break[] | null };

export type SidewalkPatch = Partial<Omit<NewSidewalk, "arrived_at"> & { arrived_at: string; breaks: Break[] | null }>;

/**
 * Edited times on a visit that was paused. It can run past midnight or over several days, so the time left stays on
 * the day it was saved on (moved along when the date of removal moves), and the breaks move with the date.
 */
function pausedVisitTimes(
  row: CurrentSidewalk,
  breaks: Break[],
  day: string,
  fields: Fields,
  status: SidewalkStatus,
  tz: string,
): Ok<{ arrived_at: string; left_at: string | null; breaks: Break[] }> | Fail {
  const has = (k: string) => Object.prototype.hasOwnProperty.call(fields, k);
  const moved = Date.parse(day) - Date.parse(row.work_date);
  const shift = (isoStr: string) => {
    if (moved === 0) return isoStr;
    const newDay = new Date(Date.parse(localDate(isoStr, tz)) + moved).toISOString().slice(0, 10);
    const clock = parseClock(clockOf(isoStr, tz)) ?? 0;
    return iso(zonedMs(newDay, clock, tz) + (Date.parse(isoStr) % 60_000));
  };
  let arrived_at = row.arrived_at ? shift(row.arrived_at) : null;
  if (has("arrived") || !arrived_at) {
    const a = parseClock(fields.arrived);
    if (a === null) return { ok: false, error: "Enter the time you arrived." };
    arrived_at = iso(zonedMs(day, a, tz));
  }
  const shifted = breaks.map((b) => ({ out: shift(b.out), back: b.back === null ? null : shift(b.back) }));
  if (status === "on_site") return { ok: true, arrived_at, left_at: null, breaks: shifted };
  let left_at = row.left_at ? shift(row.left_at) : null;
  if (has("left") || !left_at) {
    const l = parseClock(fields.left);
    if (l === null) return { ok: false, error: "Enter the time you left." };
    const leftDay = left_at ? localDate(left_at, tz) : day;
    let ms = zonedMs(leftDay, l, tz);
    if (ms < Date.parse(arrived_at)) ms = zonedMs(nextDay(leftDay), l, tz);
    left_at = iso(ms);
  }
  const worked = workedMs({ arrived_at, left_at, breaks: shifted }, 0);
  if (Date.parse(left_at) < Date.parse(arrived_at) || worked > MAX_VISIT_MIN * 60_000) {
    return { ok: false, error: "Time left is before time arrived. Check both times (and AM / PM)." };
  }
  return { ok: true, arrived_at, left_at, breaks: shifted };
}

/**
 * act "finish": tap Done on a visit in progress. Stamps the time left as now; square feet and the yes/no are required.
 * act "pause": leaving but coming back. Stops the clock; anything already typed can be sent along so it isn't lost.
 * act "resume": back at the property. The time away is never counted as time on site.
 * act "reopen": back to On site (a mis-tap on Done). Keeps everything typed; clears the time left.
 * Otherwise: an edit. Any of address, work_date, arrived, left (clock times), sqft, asked_to_leave, notes, job_status.
 * A finished visit must still have its square feet, yes/no and both times after the edit.
 */
export function computeSidewalkUpdate(row: CurrentSidewalk, fields: Fields, nowMs: number, tz: string): Ok<{ patch: SidewalkPatch }> | Fail {
  const has = (k: string) => Object.prototype.hasOwnProperty.call(fields, k);
  const patch: SidewalkPatch = {};

  if (has("address")) {
    const a = clean(fields.address, ADDRESS_MAX);
    if (!a) return { ok: false, error: "The address can't be blank." };
    patch.address = a;
  }
  if (has("lat") || has("lng")) Object.assign(patch, pinOf(fields));
  if (has("notes")) patch.notes = clean(fields.notes, NOTES_MAX);
  if (has("sections") || has("sqft")) {
    const area = areaFrom(fields);
    if (!area.ok) return area;
    patch.sqft = area.sqft;
    patch.sections = area.sections;
  }
  if (has("asked_to_leave")) {
    const yn = parseYesNo(fields.asked_to_leave);
    if (!yn.ok) return yn;
    patch.asked_to_leave = yn.value;
  }
  if (has("job_status")) {
    const js = parseJobStatus(fields.job_status);
    if (!js.ok) return js;
    patch.job_status = js.value;
  }

  let status: SidewalkStatus = row.status;
  if (fields.act === "finish") {
    if (row.status === "done") return { ok: false, error: "This property is already marked done." };
    if (pausedSince(row)) return { ok: false, error: "This job is paused. Resume it first, then finish." };
    status = "done";
    let left = nowMs;
    if (row.arrived_at) left = Math.max(left, Date.parse(row.arrived_at));
    // the after photo can carry a slightly older time than the tap on Resume
    for (const b of row.breaks ?? []) if (b.back) left = Math.max(left, Date.parse(b.back));
    patch.left_at = iso(left);
  } else if (fields.act === "pause") {
    if (row.status === "done") return { ok: false, error: "This property is already marked done." };
    if (pausedSince(row)) return { ok: false, error: "This job is already paused." };
    const breaks = row.breaks ?? [];
    if (breaks.length >= MAX_BREAKS) return { ok: false, error: "This job has been paused too many times." };
    let out = nowMs;
    if (row.arrived_at) out = Math.max(out, Date.parse(row.arrived_at));
    patch.breaks = [...breaks, { out: iso(out), back: null }];
  } else if (fields.act === "resume") {
    const since = pausedSince(row);
    if (!since) return { ok: false, error: "This job isn't paused." };
    patch.breaks = [...(row.breaks ?? []).slice(0, -1), { out: since, back: iso(Math.max(nowMs, Date.parse(since))) }];
  } else if (fields.act === "reopen") {
    if (row.status !== "done") return { ok: false, error: "This property is not marked done." };
    status = "on_site";
    patch.left_at = null;
  }
  if (status !== row.status) patch.status = status;

  // typed date / times (the edit form): rebuild both times from the day + clock times, keeping what wasn't sent
  if (fields.act === undefined && (has("work_date") || has("arrived") || has("left"))) {
    const day = has("work_date") ? checkWorkDate(fields.work_date, nowMs, tz) : ({ ok: true, day: row.work_date } as const);
    if (!day.ok) return day;
    const arrived = has("arrived") ? fields.arrived : clockOf(row.arrived_at, tz);
    let left = has("left") ? fields.left : clockOf(row.left_at, tz);
    if (status === "on_site") left = ""; // still there: no time left yet
    if (status === "done" && (left ?? "").trim() === "") return { ok: false, error: "Enter the time you left." };
    const paused = row.breaks && row.breaks.length > 0 ? pausedVisitTimes(row, row.breaks, day.day, fields, status, tz) : null;
    const t = paused ?? visitTimes(day.day, arrived, left, tz);
    if (!t.ok) return t;
    if (t.left_at !== null && Date.parse(t.left_at) > nowMs + 5 * 60_000) return { ok: false, error: "Time left can't be in the future." };
    if (paused && paused.ok && day.day !== row.work_date) patch.breaks = paused.breaks;
    if (day.day !== row.work_date) patch.work_date = day.day;
    if (t.arrived_at !== row.arrived_at) patch.arrived_at = t.arrived_at;
    if (status === "done" && t.left_at !== row.left_at) patch.left_at = t.left_at;
  }

  if (status === "done") {
    // asked to leave before anything was cleared: 0 square feet, not a missing answer
    const asked = patch.asked_to_leave !== undefined ? patch.asked_to_leave : row.asked_to_leave;
    if (asked === true && (patch.sqft !== undefined ? patch.sqft : row.sqft) === null) patch.sqft = 0;
    const missing = missingForDone({
      sqft: patch.sqft !== undefined ? patch.sqft : row.sqft,
      asked_to_leave: patch.asked_to_leave !== undefined ? patch.asked_to_leave : row.asked_to_leave,
    });
    if (missing.length) return { ok: false, error: needMsg(missing) };
  }

  if (Object.keys(patch).length === 0) return { ok: false, error: "Nothing to update." };
  return { ok: true, patch };
}

// ---------- Half-month billing periods ----------

export type Period = { from: string; to: string };

const lastDayOf = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();
const pad = (n: number) => String(n).padStart(2, "0");

/** The half-month a day falls in: the 1st-15th, or the 16th-end of month. */
export function periodOf(day: string): Period {
  const [y, m, d] = day.split("-").map(Number);
  const ym = `${y}-${pad(m)}`;
  return d <= 15 ? { from: `${ym}-01`, to: `${ym}-15` } : { from: `${ym}-16`, to: `${ym}-${pad(lastDayOf(y, m))}` };
}

/** The half-month before (-1) or after (+1). */
export function shiftPeriod(p: Period, delta: number): Period {
  let [y, m, d] = p.from.split("-").map(Number);
  let half = d === 1 ? 0 : 1;
  let steps = delta;
  while (steps !== 0) {
    if (steps > 0) {
      if (half === 0) half = 1;
      else {
        half = 0;
        m += 1;
        if (m > 12) {
          m = 1;
          y += 1;
        }
      }
      steps--;
    } else {
      if (half === 1) half = 0;
      else {
        half = 1;
        m -= 1;
        if (m < 1) {
          m = 12;
          y -= 1;
        }
      }
      steps++;
    }
  }
  return periodOf(`${y}-${pad(m)}-${half === 0 ? "01" : "16"}`);
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "Feb 1-15, 2026" / "Feb 16-28, 2026". Custom ranges: "Jan 30 - Feb 3, 2026". */
export function periodLabel(p: Period): string {
  const [y1, m1, d1] = p.from.split("-").map(Number);
  const [y2, m2, d2] = p.to.split("-").map(Number);
  if (y1 === y2 && m1 === m2) return `${MONTHS[m1 - 1]} ${d1}–${d2}, ${y1}`;
  if (y1 === y2) return `${MONTHS[m1 - 1]} ${d1} – ${MONTHS[m2 - 1]} ${d2}, ${y1}`;
  return `${MONTHS[m1 - 1]} ${d1}, ${y1} – ${MONTHS[m2 - 1]} ${d2}, ${y2}`;
}

export const inPeriod = (day: string, p: Period) => day >= p.from && day <= p.to;

/** "Feb 3" for a YYYY-MM-DD day. */
export function fmtDay(day: string): string {
  const [, m, d] = day.split("-").map(Number);
  return `${MONTHS[m - 1]} ${d}`;
}

// ---------- Same property twice ----------

const SUFFIX: Record<string, string> = {
  street: "st",
  avenue: "ave",
  av: "ave",
  road: "rd",
  drive: "dr",
  lane: "ln",
  boulevard: "blvd",
  court: "ct",
  place: "pl",
  circle: "cir",
  trail: "trl",
  parkway: "pkwy",
  highway: "hwy",
  north: "n",
  south: "s",
  east: "e",
  west: "w",
};

/** "123 N. Main Street, Bozeman" and "123 n main st" match. Drops a trailing city / state / zip. */
export function addressKey(address: string): string {
  const first = address.split(",")[0];
  return first
    .toLowerCase()
    .replace(/[.#']/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(" ")
    .map((w) => SUFFIX[w] ?? w)
    .join(" ");
}

/** Other visits to the same property in the same half-month (so the crew don't clear it twice, or bill it twice). */
export function sameProperty(address: string, day: string, rows: Sidewalk[], exceptId: number | null = null): Sidewalk[] {
  const key = addressKey(address);
  if (!key) return [];
  const p = periodOf(day);
  return rows.filter((r) => r.id !== exceptId && inPeriod(r.work_date, p) && addressKey(r.address) === key);
}

// ---------- Report ----------

export type SidewalkTotals = { properties: number; sqft: number; minutes: number; askedToLeave: number };

/** Finished visits only. */
export function totals(rows: Sidewalk[]): SidewalkTotals {
  const done = rows.filter((r) => r.status === "done");
  return {
    properties: done.length,
    sqft: done.reduce((n, r) => n + (r.sqft ?? 0), 0),
    minutes: done.reduce((n, r) => n + (minutesOnSite(r) ?? 0), 0),
    askedToLeave: done.filter((r) => r.asked_to_leave === true).length,
  };
}

/** Oldest first, by date of removal then arrival. */
export function sortForReport(rows: Sidewalk[]): Sidewalk[] {
  return [...rows].sort((a, b) => a.work_date.localeCompare(b.work_date) || (a.arrived_at ?? "").localeCompare(b.arrived_at ?? "") || a.id - b.id);
}

function csvCell(v: string | number | null | undefined): string {
  const s = v === null || v === undefined ? "" : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function clock12(isoStr: string | null, tz: string): string {
  if (!isoStr) return "";
  // Some browsers (Safari, newer Chrome) put a narrow no-break space before AM/PM. Excel reads that as garbage
  // ("8:30â€¯AM") when it opens the CSV, so use a plain space.
  return new Date(isoStr).toLocaleTimeString("en-US", { timeZone: tz, hour: "numeric", minute: "2-digit" }).replace(/[\u00a0\u202f]/g, " ");
}

/** The same columns as the old Google Form's response sheet, plus minutes on site and who did it. */
export function buildSidewalkCsv(rows: Sidewalk[], tz: string): string {
  const head = [
    "Address of Property",
    "Date of Removal",
    "Time Arrived",
    "Time Left",
    "Minutes on Site",
    "Square Footage of Sidewalk Cleared",
    "Asked to Leave by Owner",
    "Other Notes",
    "Done By",
    "Measurements (L x W ft)",
    "Minutes Away (paused)",
    "Job Status",
  ];
  const lines = [head.map(csvCell).join(",")];
  const done = sortForReport(rows.filter((r) => r.status === "done"));
  for (const r of done) {
    lines.push(
      [
        csvSafe(r.address),
        r.work_date,
        clock12(r.arrived_at, tz),
        clock12(r.left_at, tz),
        minutesOnSite(r),
        r.sqft,
        r.asked_to_leave === null ? "" : r.asked_to_leave ? "Yes" : "No",
        csvSafe(r.notes),
        csvSafe(r.done_by_name || r.created_by_name),
        sectionsText(r.sections),
        minutesAway(r) || "",
        jobStatusText(r.job_status),
      ]
        .map(csvCell)
        .join(","),
    );
  }
  const t = totals(done);
  lines.push(["TOTAL", "", "", "", t.minutes, t.sqft, `${t.askedToLeave} asked to leave`, `${t.properties} ${t.properties === 1 ? "property" : "properties"}`, "", "", done.reduce((n, r) => n + minutesAway(r), 0) || "", ""].map(csvCell).join(","));
  return lines.join("\r\n") + "\r\n";
}

// ---------- Google My Maps (KML) ----------
//
// Google My Maps has no API, so nothing can drop pins into a map by itself. Instead the Report downloads a .kml
// file, which goes into the map as a new layer each time and the old layer is deleted (the map's shared link stays the
// same). "Reimport and merge" into the old layer drops the photos. Photos are written the way My Maps writes them in its own exports: <img> tags at the top of the
// description plus gx_media_links. Plain web addresses in the text or the data columns only show up as links.

/** The snow season a day falls in: July 1 to June 30 (one My Maps layer per season covers every half-month). */
export function seasonOf(day: string): Period & { label: string } {
  const [y, m] = day.split("-").map(Number);
  const start = m >= 7 ? y : y - 1;
  return { from: `${start}-07-01`, to: `${start + 1}-06-30`, label: `${start}–${String(start + 1).slice(2)} season` };
}

const xml = (s: string | number | null | undefined) =>
  String(s ?? "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

/** "28 Michael Grove, 12/31, 2:55-3:01": address, date, time arrived - time left (no AM / PM). */
export function pinTitle(address: string, r: Pick<Sidewalk, "work_date" | "arrived_at" | "left_at">, tz: string): string {
  const [, m, d] = r.work_date.split("-").map(Number);
  const time = (isoStr: string | null) => clock12(isoStr, tz).replace(/\s*[AP]M$/i, "");
  const times = [time(r.arrived_at), time(r.left_at)].filter(Boolean).join("-");
  return [address, `${m}/${d}`, times].filter(Boolean).join(", ");
}

export type KmlResult = { kml: string; placed: number; noPin: string[] };

/**
 * One pin per property, placed by its typed address (`pinFor` looks the spot up; the phone's and photos' locations are
 * not used). A property done more than once gets one pin, titled with the newest visit and listing every visit. `photoUrl` turns a stored photo name into
 * a public link (the server signs it, see lib/sidewalksServer.ts). Red when the owner asked the crew to leave.
 */
export function buildSidewalkKml(
  rows: Sidewalk[],
  o: { tz: string; title: string; photoUrl: (name: string) => string; keyOf: (address: string) => string; pinFor: (address: string) => { lat: number; lng: number } | null },
): KmlResult {
  const groups = new Map<string, Sidewalk[]>();
  for (const r of sortForReport(rows.filter((x) => x.status === "done"))) {
    const key = o.keyOf(r.address);
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  const noPin: string[] = [];
  const marks: string[] = [];
  const url = (name: string | null) => (name ? o.photoUrl(name) : "");
  groups.forEach((visits) => {
    const newest = visits[visits.length - 1];
    const address = newest.address;
    const pin = o.pinFor(address);
    if (!pin) {
      noPin.push(address);
      return;
    }
    const about = visits.map((r) => {
      const min = minutesOnSite(r);
      const away = minutesAway(r);
      const asked = r.asked_to_leave === null ? "-" : r.asked_to_leave ? "Yes" : "No";
      const leftDay = r.left_at ? localDate(r.left_at, o.tz) : r.work_date;
      return [
        `${fmtDay(r.work_date)}, ${r.work_date.slice(0, 4)} \u00b7 ${clock12(r.arrived_at, o.tz)}\u2013${leftDay !== r.work_date ? `${fmtDay(leftDay)}, ` : ""}${clock12(r.left_at, o.tz)}${min !== null ? ` (${min} min${away ? `, plus ${away} min away` : ""})` : ""}`,
        `${r.sqft === null ? "?" : r.sqft.toLocaleString("en-US")} sq ft${r.sections && r.sections.length ? ` (${sectionsText(r.sections)} ft)` : ""}`,
        `Asked to leave: ${asked}`,
        r.job_status ? `Status: ${jobStatusText(r.job_status)}` : "",
        r.done_by_name || r.created_by_name ? `Done by ${r.done_by_name || r.created_by_name}` : "",
        r.notes ? `Notes: ${r.notes}` : "",
      ]
        .filter(Boolean)
        .map(xml)
        .join("<br>");
    });
    const list = (f: (r: Sidewalk) => string) => visits.map(f).filter(Boolean).join("; ");
    const askedAny = visits.some((r) => r.asked_to_leave === true);
    const data: [string, string][] = [
      ["Date", list((r) => r.work_date)],
      ["Square feet", list((r) => (r.sqft === null ? "" : String(r.sqft)))],
      ["Measurements", list((r) => sectionsText(r.sections))],
      ["Status", list((r) => jobStatusText(r.job_status))],
      ["Asked to leave", askedAny ? "Yes" : visits.some((r) => r.asked_to_leave === false) ? "No" : ""],
      ["Done by", Array.from(new Set(visits.map((r) => r.done_by_name || r.created_by_name || "").filter(Boolean))).join(", ")],
    ];
    const media = visits.flatMap((r) => [url(r.before_photo), url(r.after_photo), ...r.photos.map((p) => url(p.name))]).filter(Boolean);
    const pictures = media.map((u) => `<img src="${xml(u)}" height="200" width="auto" />`);
    // inside CDATA the text is HTML; xml() has escaped every ">" so it can't end the block early
    const description = [...pictures, ...about].join("<br><br>");
    marks.push(
      [
        "    <Placemark>",
        `      <name>${xml(pinTitle(address, newest, o.tz))}</name>`,
        `      <description><![CDATA[${description}]]></description>`,
        `      <styleUrl>#${askedAny ? "asked" : "done"}</styleUrl>`,
        "      <ExtendedData>",
        ...data.map(([k, v]) => `        <Data name="${xml(k)}"><value>${xml(v)}</value></Data>`),
        ...(media.length ? [`        <Data name="gx_media_links"><value><![CDATA[${media.join(" ")}]]></value></Data>`] : []),
        "      </ExtendedData>",
        `      <Point><coordinates>${pin.lng},${pin.lat},0</coordinates></Point>`,
        "    </Placemark>",
      ].join("\n"),
    );
  });
  const style = (id: string, color: string) =>
    `    <Style id="${id}"><IconStyle><color>${color}</color><scale>1.1</scale><Icon><href>https://www.gstatic.com/mapspro/images/stock/503-wht-blank_maps.png</href></Icon></IconStyle></Style>`;
  const kml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<kml xmlns="http://www.opengis.net/kml/2.2">',
    "  <Document>",
    `    <name>${xml(o.title)}</name>`,
    style("done", "ff1e88e5"), // KML colors are aabbggrr: this is orange
    style("asked", "ff3c3ce5"), // red
    ...marks,
    "  </Document>",
    "</kml>",
    "",
  ].join("\n");
  return { kml, placed: marks.length, noPin };
}
