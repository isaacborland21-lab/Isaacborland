import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import { csvSafe, isDate } from "@/lib/graffiti";
import { fail, isResponse } from "@/lib/graffitiServer";
import { loadTz } from "@/lib/sidewalksServer";
import { LOG_COLS, dbError, noStore, requireDispatch } from "@/lib/snowDispatchServer";

export const dynamic = "force-dynamic";
export const revalidate = 0;
export const fetchCache = "force-no-store";

const MAX_ROWS = 5000;
const ACTION_LABEL: Record<string, string> = {
  start: "Started",
  finish: "Finished",
  reopen: "Reopened",
  reset: "Reset spot",
  board_reset: "Board reset (saved)",
};

type LogRow = {
  id: number;
  at: string;
  action: string;
  location_id: number | null;
  location_name: string | null;
  route_name: string | null;
  address: string | null;
  lat: number | null;
  lng: number | null;
  snow_type: string | null;
  by_name: string | null;
  started_at: string | null;
  started_by_name: string | null;
  done_at: string | null;
  done_by_name: string | null;
};

function csvCell(v: string | number | null | undefined): string {
  const s = v === null || v === undefined ? "" : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function local(isoStr: string | null, tz: string): string {
  if (!isoStr) return "";
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString("en-US", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "numeric", minute: "2-digit" });
}

function minutesBetween(a: string | null, b: string | null): number | null {
  if (!a || !b) return null;
  const m = Math.round((Date.parse(b) - Date.parse(a)) / 60000);
  return Number.isFinite(m) && m >= 0 ? m : null;
}

/**
 * GET — the plow log, newest first (owner only). Optional ?from=YYYY-MM-DD&to=YYYY-MM-DD (by the day logged,
 * UTC). With &format=csv it downloads as a spreadsheet: one line per tap, with the spot, route, who, when,
 * and for finished spots the start, finish and minutes.
 */
export async function GET(request: Request) {
  const who = await requireDispatch(true);
  if (isResponse(who)) return who;
  const url = new URL(request.url);
  const from = url.searchParams.get("from");
  const to = url.searchParams.get("to");
  if ((from !== null && !isDate(from)) || (to !== null && !isDate(to))) return fail("Pick valid dates.", 400);

  const db = getSupabaseAdmin();
  let q = db.from("snow_dispatch_log").select(LOG_COLS).order("at", { ascending: false }).order("id", { ascending: false }).limit(MAX_ROWS);
  if (from) q = q.gte("at", `${from}T00:00:00Z`);
  if (to) q = q.lt("at", new Date(Date.parse(`${to}T00:00:00Z`) + 86_400_000).toISOString());
  const { data, error } = await q;
  if (error) {
    if (/snow_dispatch_log/.test(error.message) && /(does not exist|schema cache|not find)/i.test(error.message)) {
      return fail("The plow log table isn't set up yet. Run supabase/snow_dispatch_log.sql in the Supabase SQL editor.", 500);
    }
    return dbError(error.message);
  }
  const rows = (data ?? []) as unknown as LogRow[];

  if (url.searchParams.get("format") !== "csv") {
    return NextResponse.json({ rows, truncated: rows.length >= MAX_ROWS }, { headers: noStore });
  }

  const tz = await loadTz(db);
  const head = ["When", "Action", "Spot", "Route", "Address", "Snow", "Tapped by", "Started", "Started by", "Finished", "Finished by", "Minutes", "Lat", "Lng"];
  const lines = [head.map(csvCell).join(",")];
  for (const r of rows) {
    lines.push(
      [
        local(r.at, tz),
        ACTION_LABEL[r.action] ?? r.action,
        csvSafe(r.location_name),
        csvSafe(r.route_name),
        csvSafe(r.address),
        r.snow_type ?? "",
        csvSafe(r.by_name),
        local(r.started_at, tz),
        csvSafe(r.started_by_name),
        local(r.done_at, tz),
        csvSafe(r.done_by_name),
        minutesBetween(r.started_at, r.done_at),
        r.lat,
        r.lng,
      ]
        .map(csvCell)
        .join(","),
    );
  }
  const name = `plow-log${from ? `-${from}` : ""}${to ? `-to-${to}` : ""}.csv`;
  return new Response("﻿" + lines.join("\r\n") + "\r\n", {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${name}"`,
      "Cache-Control": "no-store",
    },
  });
}
