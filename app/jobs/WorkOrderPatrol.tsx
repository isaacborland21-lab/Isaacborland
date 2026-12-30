"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { TILE_ATTRIBUTION, TILE_URL, apiJson, loadLeaflet } from "../graffiti/clientUtil";
import { KEEP_DAYS, MAX_ACCURACY_M, PATROL_ENABLED, PatrolPoint, WO_PATROL_PREFIX, meters } from "@/lib/patrol";
import { BgLocation, backgroundGps, isNativeApp } from "@/lib/native";

// Work order patrol TEST (owner only): records where this phone goes while the switch is on.
// In the crew app the phone's own background GPS writes every fix to a log on the phone, so it keeps recording with the
// screen locked or another app open even if iOS pauses this page. The page reads that log, whenever it runs, and uploads.
// iOS stops all tracking if the person force-quits the app (swipes it away); it picks up again when Work orders is reopened.
// In a normal browser it can only record while the page is on screen.

const STATE_KEY = "wo_patrol_state";
const QUEUE_KEY = "wo_patrol_queue";
const URL_ = "/api/jobs/patrol";
const EVERY_M = 40;
const MAX_MS = 10 * 3_600_000;
const FLUSH_MS = 30_000;

type State = {
  session: string;
  startedAt: number;
  meters: number;
  count: number;
  /** points recorded while the app was not on screen: the thing this test is for */
  away: number;
  /** when the app was off screen (the last one is open-ended while it still is) */
  windows: [number, number | null][];
  last: PatrolPoint | null;
  /** last entry read from the phone's GPS log */
  cursor: number;
};
type Queued = PatrolPoint & { session: string };
type Route = { points: PatrolPoint[]; lines: [number, number][][] };

const read = <T,>(k: string): T | null => {
  try {
    return JSON.parse(window.localStorage.getItem(k) ?? "null") as T | null;
  } catch {
    return null;
  }
};
const write = (k: string, v: unknown) => {
  try {
    if (v === null) window.localStorage.removeItem(k);
    else window.localStorage.setItem(k, JSON.stringify(v));
  } catch {
    /* private mode: keep going in memory */
  }
};
const newSession = () => `${WO_PATROL_PREFIX}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
const time = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

const btn = (bg: string, fg = "#fff"): React.CSSProperties => ({
  font: "inherit",
  fontWeight: 700,
  fontSize: 15,
  minHeight: 44,
  padding: "8px 14px",
  borderRadius: 12,
  border: bg === "transparent" ? "1px solid currentColor" : "none",
  cursor: "pointer",
  background: bg,
  color: fg,
});

export default function WorkOrderPatrol({ allowSimulated = false }: { allowSimulated?: boolean }) {
  const [state, setState] = useState<State | null>(null);
  const [gps, setGps] = useState<"waiting" | "ok" | "weak" | "denied" | "error">("waiting");
  const [pending, setPending] = useState(0);
  const [isApp, setIsApp] = useState(false);
  const [showRoute, setShowRoute] = useState(false);
  const [uploads, setUploads] = useState(0);

  const cur = useRef<State | null>(null);
  const queue = useRef<Queued[]>([]);
  const watchId = useRef<number | null>(null);
  const sending = useRef(false);
  const draining = useRef<Promise<void> | null>(null);
  const drainAgain = useRef(false);
  const alive = useRef(true);

  const save = useCallback(() => {
    write(STATE_KEY, cur.current);
    write(QUEUE_KEY, queue.current.length ? queue.current : null);
    if (!alive.current) return;
    setState(cur.current ? { ...cur.current } : null);
    setPending(queue.current.length);
  }, []);

  const flush = useCallback(async () => {
    if (sending.current) return;
    sending.current = true;
    try {
      while (queue.current.length > 0) {
        const session = queue.current[0].session;
        const batch = queue.current.filter((p) => p.session === session).slice(0, 500);
        await apiJson(URL_, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ session, points: batch.map(({ lat, lng, acc, at }) => ({ lat, lng, acc, at })) }),
        });
        const sent = new Set(batch);
        queue.current = queue.current.filter((p) => !sent.has(p));
        save();
        if (alive.current) setUploads((n) => n + 1);
      }
    } catch {
      /* no signal, or the sign-in needs refreshing: the points stay on the phone and go up next time */
    } finally {
      sending.current = false;
    }
  }, [save]);

  /** One GPS fix. Returns false once the 10-hour limit is reached. */
  const take = useCallback(
    (f: BgLocation): boolean => {
      const s = cur.current;
      if (!s || (f.simulated && !allowSimulated)) return true;
      const t = f.time ?? Date.now();
      if (t > s.startedAt + MAX_MS) return false;
      if (t < s.startedAt - 5000 || (s.last && t <= Date.parse(s.last.at))) return true;
      if (f.accuracy > MAX_ACCURACY_M) {
        setGps("weak");
        return true;
      }
      setGps("ok");
      const d = s.last ? meters(s.last.lat, s.last.lng, f.latitude, f.longitude) : Infinity;
      if (d < EVERY_M) return true;
      const p: PatrolPoint = { lat: f.latitude, lng: f.longitude, acc: Math.round(f.accuracy), at: new Date(t).toISOString() };
      if (s.last && d < 5000) s.meters += d;
      s.last = p;
      s.count += 1;
      if (s.windows.some(([from, to]) => t >= from && (to === null || t <= to))) s.away += 1;
      queue.current.push({ ...p, session: s.session });
      return true;
    },
    [allowSimulated],
  );

  const stopRef = useRef<() => Promise<void>>(async () => {});

  /** Read everything new from the phone's GPS log (one reader at a time). */
  const drain = useCallback((): Promise<void> => {
    if (draining.current) {
      drainAgain.current = true;
      return draining.current;
    }
    const run = async () => {
      const native = backgroundGps();
      let within = true;
      try {
        do {
          drainAgain.current = false;
          for (;;) {
            const s = cur.current;
            if (!native || !s) return;
            const { entries } = await native.getLocationLog({ afterId: s.cursor, limit: 500 });
            if (cur.current !== s) return;
            for (const e of entries) {
              within = take(e) && within;
              s.cursor = e.id;
            }
            if (entries.length === 0) break;
            save(); // on the phone's disk before the log is trimmed, so nothing is lost in between
            await native.clearLocationLog({ upToId: s.cursor });
          }
        } while (drainAgain.current);
      } catch {
        /* try again on the next fix */
      } finally {
        draining.current = null;
        if (!within) void stopRef.current();
      }
    };
    const p = run();
    // run() may already have finished (and cleared the slot) only if it returned before its first await
    draining.current = p;
    void p.then(() => {
      if (draining.current === p) draining.current = null;
    });
    return p;
  }, [save, take]);

  const listen = useCallback(async () => {
    const native = backgroundGps();
    setGps("waiting");
    if (native) {
      await native.stop().catch(() => {}); // a page reload leaves the phone's GPS running: take it over cleanly
      if (!alive.current || !cur.current) return;
      native
        .start(
          {
            backgroundTitle: "Patrolling",
            backgroundMessage: "Recording your route. Tap to open the crew app.",
            requestPermissions: true,
            stale: false,
            distanceFilter: EVERY_M / 2,
            locationLog: true,
          },
          (_loc, err) => {
            if (!alive.current) return;
            if (err) return setGps(err.code === "NOT_AUTHORIZED" ? "denied" : "error");
            void drain().then(() => {
              if (queue.current.length >= 10) void flush();
            });
          },
        )
        .catch(() => setGps("error"));
      return;
    }
    if (!("geolocation" in navigator)) return setGps("error");
    if (watchId.current !== null) navigator.geolocation.clearWatch(watchId.current);
    watchId.current = navigator.geolocation.watchPosition(
      (pos) => {
        const ok = take({ latitude: pos.coords.latitude, longitude: pos.coords.longitude, accuracy: pos.coords.accuracy, time: pos.timestamp });
        save();
        if (!ok) void stopRef.current();
      },
      (err) => setGps(err.code === 1 ? "denied" : "error"),
      { enableHighAccuracy: true, maximumAge: 5000, timeout: 30_000 },
    );
  }, [drain, flush, save, take]);

  const start = async () => {
    await backgroundGps()?.clearLocationLog().catch(() => {});
    cur.current = { session: newSession(), startedAt: Date.now(), meters: 0, count: 0, away: 0, windows: [], last: null, cursor: 0 };
    save();
    await listen();
  };

  const stop = useCallback(async () => {
    const native = backgroundGps();
    if (watchId.current !== null) navigator.geolocation.clearWatch(watchId.current);
    watchId.current = null;
    if (native) {
      await native.stop().catch(() => {}); // GPS off first, then pick up the last points
      await drain();
    }
    cur.current = null;
    save();
    await native?.clearLocationLog().catch(() => {});
    void flush();
  }, [drain, flush, save]);
  stopRef.current = stop;

  // on load: send what is waiting, and carry on with a patrol that is still switched on
  useEffect(() => {
    alive.current = true;
    setIsApp(isNativeApp());
    queue.current = read<Queued[]>(QUEUE_KEY) ?? [];
    const s = read<State>(STATE_KEY);
    if (s?.session && Array.isArray(s.windows)) {
      const open = s.windows[s.windows.length - 1];
      if (open && open[1] === null) open[1] = Date.now();
      cur.current = s;
      save();
      void drain().then(() => {
        if (!cur.current || !alive.current) return;
        if (Date.now() - cur.current.startedAt > MAX_MS) void stopRef.current();
        else void listen();
      });
    } else {
      save();
      // nothing switched on here, so the phone's GPS must not be left running from an earlier page
      if (!PATROL_ENABLED) void backgroundGps()?.stop().catch(() => {});
    }
    void flush();
    return () => {
      alive.current = false;
      if (watchId.current !== null) navigator.geolocation.clearWatch(watchId.current);
      watchId.current = null;
      // leaving this tab or signing out: never keep tracking with no Stop button on screen
      if (cur.current) void backgroundGps()?.stop().catch(() => {});
    };
  }, [drain, flush, listen, save]);

  const on = state !== null;
  useEffect(() => {
    if (!on) return;
    const beat = () => {
      const s = cur.current;
      if (!s) return;
      if (Date.now() - s.startedAt > MAX_MS) return void stopRef.current();
      void drain().then(flush);
    };
    const onVis = () => {
      const s = cur.current;
      if (!s) return;
      const w = s.windows[s.windows.length - 1];
      if (document.visibilityState === "hidden") {
        if (!w || w[1] !== null) s.windows = [...s.windows.slice(-49), [Date.now(), null]];
      } else if (w && w[1] === null) w[1] = Date.now();
      save();
      if (document.visibilityState === "visible") beat();
    };
    const t = window.setInterval(beat, FLUSH_MS);
    document.addEventListener("visibilitychange", onVis);
    window.addEventListener("online", beat);
    return () => {
      window.clearInterval(t);
      document.removeEventListener("visibilitychange", onVis);
      window.removeEventListener("online", beat);
    };
  }, [on, drain, flush, save]);

  const note: React.CSSProperties = { fontSize: 13, lineHeight: 1.45, opacity: 0.85, margin: "8px 0 0" };
  const warn =
    gps === "denied"
      ? isApp
        ? "Location is off for this app. Open Settings and set Location to Always, then tap Stop and Start."
        : "Location is blocked. Allow it for this site, then tap Stop and Start."
      : gps === "error"
        ? "Can't get a GPS fix. Check that location is on."
        : gps === "weak"
          ? "GPS signal is weak. Points are skipped until it improves."
          : gps === "waiting"
            ? "Waiting for GPS…"
            : null;

  return (
    <div
      data-testid="wo-patrol"
      style={{ border: `1px solid ${on ? "#16a34a" : "var(--surface-border, #d1d5db)"}`, borderRadius: 14, padding: "10px 12px", margin: "0 0 12px", background: "var(--surface, #fff)" }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
        {on && <span aria-hidden style={{ width: 12, height: 12, borderRadius: 6, background: "#16a34a" }} />}
        <b data-testid="wo-patrol-status">{on ? `Patrolling · ${(state.meters / 1609.34).toFixed(1)} mi` : "Patrol (test, only you see this)"}</b>
        <button type="button" style={{ ...btn(on ? "#dc2626" : "#16a34a"), marginLeft: "auto" }} data-testid="wo-patrol-toggle" onClick={() => void (on ? stop() : start())}>
          {on ? "Stop" : "Start patrolling"}
        </button>
      </div>
      {on && warn && <p style={{ ...note, opacity: 1, fontWeight: 600, color: "#d97706" }}>{warn}</p>}
      {on && gps === "denied" && isApp && (
        <button type="button" style={{ ...btn("transparent", "inherit"), marginTop: 8 }} onClick={() => void backgroundGps()?.openSettings()}>
          Open Settings
        </button>
      )}
      {on && (
        <p style={note} data-testid="wo-patrol-counts">
          Started {time(new Date(state.startedAt).toISOString())} · {state.count} points
          {state.last && ` · last ${time(state.last.at)}`}
          <br />
          <b>{state.away} recorded while the app was off screen or the phone was locked</b>
        </p>
      )}
      <p style={note}>
        {isApp
          ? "Records your route until you tap Stop, even with the phone locked or another app open. Don't swipe the app away: iPhones stop tracking when you do."
          : "In a browser this only records while this page is on screen. Use the Crew app to record with the phone locked."}{" "}
        Turns off after 10 hours. Kept {KEEP_DAYS} days.
        {pending > 0 && ` ${pending} points waiting to upload.`}
      </p>
      <button type="button" style={{ ...btn("transparent", "inherit"), marginTop: 8 }} aria-expanded={showRoute} onClick={() => setShowRoute((v) => !v)}>
        {showRoute ? "Hide my route" : "Show my route"}
      </button>
      {showRoute && <RouteMap refresh={uploads} />}
    </div>
  );
}

function RouteMap({ refresh }: { refresh: number }) {
  const box = useRef<HTMLDivElement>(null);
  const map = useRef<any>(null);
  const layer = useRef<any>(null);
  const fitted = useRef(false);
  const [route, setRoute] = useState<Route | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const load = useCallback(
    () =>
      apiJson<Route>(URL_)
        .then((r) => {
          setRoute(r);
          setErr(null);
        })
        .catch((e: Error) => setErr(e.message)),
    [],
  );
  useEffect(() => void load(), [load, refresh]);

  useEffect(() => {
    if (!route) return;
    let off = false;
    loadLeaflet()
      .then((L) => {
        if (off || !box.current) return;
        if (!map.current) {
          map.current = L.map(box.current, { minZoom: 3 }).setView([45.677, -111.0386], 12);
          L.tileLayer(TILE_URL, { maxZoom: 19, attribution: TILE_ATTRIBUTION }).addTo(map.current);
          layer.current = L.layerGroup().addTo(map.current);
        }
        layer.current.clearLayers();
        for (const line of route.lines) L.polyline(line, { color: "#2563eb", weight: 5 }).addTo(layer.current);
        for (const p of route.points.slice(-1000))
          L.circleMarker([p.lat, p.lng], { radius: 5, color: "#fff", weight: 1, fillColor: "#2563eb", fillOpacity: 1 }).bindTooltip(time(p.at)).addTo(layer.current);
        if (route.points.length && !fitted.current) {
          fitted.current = true;
          map.current.fitBounds(L.latLngBounds(route.points.map((p) => [p.lat, p.lng])), { padding: [24, 24], maxZoom: 16 });
        }
      })
      .catch((e: Error) => !off && setErr(e.message));
    return () => {
      off = true;
    };
  }, [route]);
  useEffect(() => () => void map.current?.remove(), []);

  const erase = async () => {
    if (!window.confirm("Delete all your saved work order test routes? This can't be undone.")) return;
    try {
      await apiJson(URL_, { method: "DELETE" });
      await load();
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  return (
    <div style={{ marginTop: 10 }}>
      <div ref={box} style={{ height: 280, borderRadius: 12, overflow: "hidden", isolation: "isolate" }} />
      <p style={{ fontSize: 13, margin: "8px 0" }} data-testid="wo-patrol-route">
        {err ??
          (!route
            ? "Loading…"
            : route.points.length
              ? `Last 24 hours: ${route.points.length} points, ${time(route.points[0].at)} to ${time(route.points[route.points.length - 1].at)}. Tap a dot for its time.`
              : "Nothing uploaded in the last 24 hours yet.")}
      </p>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <button type="button" style={btn("transparent", "inherit")} onClick={() => void load()}>
          Refresh
        </button>
        <button type="button" style={btn("transparent", "#dc2626")} onClick={() => void erase()}>
          Delete my test routes
        </button>
      </div>
    </div>
  );
}
