"use client";

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ChangeEvent, FormEvent, MouseEvent } from "react";
import styles from "./graffiti.module.css";
import { PhotoViewer, ViewerPhoto } from "../PhotoViewer";
import { SheetTop, useSwipeClose } from "../swipeClose";
import {
  CHEMICAL_OPTIONS,
  canDeleteTag,
  CHEM_BILLBACKS,
  CHEM_BILLBACK_NAMES,
  ChemBillback,
  MAX_CHEM_GALLONS,
  SURFACE_OPTIONS,
  GRAFFITI_STATUSES,
  ALL_TYPES,
  GRAFFITI_TYPES,
  GraffitiStatus,
  GraffitiType,
  Incident,
  IncidentPhoto,
  MAX_EXTRA_PHOTOS,
  MAX_MINUTES,
  STATUS_LABEL,
  TYPE_NAMES,
  fmtDur,
  typeName,
  detailsMessage,
  isPickType,
  missingDetails,
} from "@/lib/graffiti";
import {
  LeafletNS,
  TILE_ATTRIBUTION,
  TILE_URL,
  apiJson,
  loadLeaflet,
  lookupPlace,
  photoUrl,
  shrinkPhoto,
} from "./clientUtil";
import PatrolBar from "./PatrolBar";
import { Count, TabInk } from "../motion";
import { PATROL_ENABLED, crewColor } from "@/lib/patrol";
import { readPhotoMeta } from "@/lib/exif";
import { isNoConnection, onSynced, overlay, pendingOps, queue, syncNow, tempId } from "@/lib/outbox";
import OfflineBar from "../OfflineBar";

/* eslint-disable @typescript-eslint/no-explicit-any */

const COLORS: Record<GraffitiStatus, string> = {
  reported: "#e5594f",
  scheduled: "#e3a73a",
  in_progress: "#4c8df0",
  removed: "#3fb06a",
};
const BADGE: Record<GraffitiStatus, string> = {
  reported: styles.bReported,
  scheduled: styles.bScheduled,
  in_progress: styles.bInProgress,
  removed: styles.bRemoved,
};

export const fmtDate = (iso: string | null) =>
  iso ? new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" }) : "";
export const fmtTime = (iso: string | null) =>
  iso ? new Date(iso).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }) : "";

function elapsedText(startIso: string): string {
  let s = Math.max(0, Math.floor((Date.now() - Date.parse(startIso)) / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  s %= 60;
  return (h ? `${h}:` : "") + String(m).padStart(h ? 2 : 1, "0") + ":" + String(s).padStart(2, "0");
}

/** A running clock for one job (ticks on its own so the rest of the tab doesn't re-render every second). */
export function Elapsed({ start, className }: { start: string; className?: string }) {
  const [, tick] = useState(0);
  useEffect(() => {
    const t = window.setInterval(() => tick((n) => n + 1), 1000);
    return () => window.clearInterval(t);
  }, []);
  return (
    <span className={className} data-testid="elapsed">
      {elapsedText(start)}
    </span>
  );
}

type Toast = (msg: string) => void;
/** The files chosen in a file input, as a plain list (read them before the input is reset). */
function filesOf(input: HTMLInputElement): File[] {
  const out: File[] = [];
  const list = input.files;
  if (list) for (let i = 0; i < list.length; i++) out.push(list[i]);
  return out;
}
/** Most photos one report can start with (more can be added to the tag afterwards). */
const MAX_REPORT_PHOTOS = 10;
export const errMsg = (e: unknown) => (e instanceof Error ? e.message : "Something went wrong.");

/* ======================================================================
   Main tab
   ====================================================================== */

// how far (in screen pixels) the picked spot is from the middle of the little map; pixels, not meters,
// because at low zoom a half-pixel rounding wobble is already hundreds of meters
const offCenterPx = (map: any, lat: number, lng: number): number => {
  const p = map.latLngToContainerPoint([lat, lng]);
  const size = map.getSize();
  return Math.hypot(p.x - size.x / 2, p.y - size.y / 2);
};

/** A tag finished on an earlier day (the default list hides these; today's finished tags stay until midnight). */
const hiddenAsOld = (i: Incident) => {
  if (i.status !== "removed") return false;
  const when = i.removed_at ?? i.finished_at;
  return !when || new Date(when).toDateString() !== new Date().toDateString();
};

export default function GraffitiTab({ isOwner, canInvoice = isOwner }: { isOwner: boolean; canInvoice?: boolean }) {
  const [incidents, setIncidents] = useState<Incident[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [truncated, setTruncated] = useState(false);
  const [view, setView] = useState<"list" | "map" | "add">("list");
  const [openId, setOpenId] = useState<number | null>(null);
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const toastTimer = useRef<number | undefined>(undefined);

  // "" = still to do, plus anything finished today (older finished tags drop off at midnight
  // and show again with "All" or "Removed"). Shown in the menu as "Today".
  const [fStatus, setFStatus] = useState("");
  const [fSearch, setFSearch] = useState("");

  const toast = useCallback<Toast>((msg) => {
    setToastMsg(msg);
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToastMsg(null), 4000);
  }, []);
  useEffect(() => () => window.clearTimeout(toastTimer.current), []);

  // ids we have already seen, so a report from another phone can be announced when it shows up
  const knownIds = useRef<Set<number> | null>(null);

  const load = useCallback(
    async (quiet = false) => {
      try {
        const data = await apiJson<{ incidents: Incident[]; truncated: boolean }>("/api/graffiti/incidents");
        setIncidents(overlay(data.incidents, await pendingOps("graffiti")));
        setTruncated(data.truncated);
        const known = knownIds.current;
        knownIds.current = new Set(data.incidents.map((i) => i.id));
        if (known && quiet) {
          const fresh = data.incidents.filter((i) => !known.has(i.id) && i.status === "reported" && !i.mine);
          if (fresh.length === 1) {
            const f = fresh[0];
            toast(`${f.urgent ? "URGENT report" : "New report"}: ${f.address || "see the list"}`);
          } else if (fresh.length > 1) {
            const u = fresh.filter((f) => f.urgent).length;
            toast(`${fresh.length} new reports${u ? ` (${u} urgent)` : ""}`);
          }
        }
      } catch (e) {
        if (!quiet) toast(errMsg(e));
      }
      setLoaded(true);
    },
    [toast],
  );

  // first load, then keep fresh when the phone wakes up or every 15 seconds (so the crew sees each other's reports and work)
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

  // queued saves reached the server: reload so the real records replace the phone's copies
  useEffect(() => onSynced((k) => k === "graffiti" && void load(true)), [load]);

  const upsert = useCallback((inc: Incident) => {
    setIncidents((prev) => (prev.some((x) => x.id === inc.id) ? prev.map((x) => (x.id === inc.id ? inc : x)) : [inc, ...prev]));
  }, []);
  // extra photos changed on one tag: update only that list, so nothing else on the tag is overwritten
  const setPhotos = useCallback((id: number, photos: IncidentPhoto[]) => {
    setIncidents((prev) => prev.map((x) => (x.id === id ? { ...x, photos } : x)));
  }, []);

  const stats = useMemo(() => {
    const open = incidents.filter((i) => i.status === "reported" || i.status === "scheduled").length;
    const prog = incidents.filter((i) => i.status === "in_progress").length;
    const done = incidents.filter((i) => i.status === "removed").length;
    const ds = incidents.filter((i) => i.status === "removed" && i.duration_min != null).map((i) => i.duration_min as number);
    const avg = ds.length ? Math.round(ds.reduce((a, b) => a + b, 0) / ds.length) : null;
    return { open, prog, done, avg };
  }, [incidents]);

  const running = useMemo(() => incidents.filter((i) => i.status === "in_progress" && i.started_at), [incidents]);

  const rows = useMemo(() => {
    const q = fSearch.trim().toLowerCase();
    const isOpen = (i: Incident) => i.status === "reported" || i.status === "scheduled";
    const list = incidents.filter(
      (i) =>
        (fStatus === "all" || (fStatus === "" ? !hiddenAsOld(i) : fStatus === "needs" ? isOpen(i) : i.status === fStatus)) &&
        (!q || `${i.address ?? ""} ${i.description ?? ""} ${i.notes ?? ""} ${i.reported_by_name ?? ""} ${typeName(i.gtype, i.gtype_other)}`.toLowerCase().includes(q)),
    );
    // urgent reports that still need removing go to the top (otherwise newest first, as loaded)
    return [...list.filter((i) => i.urgent && isOpen(i)), ...list.filter((i) => !(i.urgent && isOpen(i)))];
  }, [incidents, fStatus, fSearch]);

  const hiddenDone = useMemo(() => incidents.filter(hiddenAsOld).length, [incidents]);
  const opened = openId !== null ? incidents.find((i) => i.id === openId) ?? null : null;

  return (
    <div className={styles.root}>
      <div className={styles.head}>
        <h2 className={styles.title}>Graffiti removal tracker</h2>
        {PATROL_ENABLED && isOwner && (
          <a className={styles.headLink} href="/graffiti/coverage" data-testid="coverage-link">
            Coverage →
          </a>
        )}
        {(isOwner || canInvoice) && (
          <a className={styles.headLink} href="/graffiti/trends" data-testid="trends-link">
            Trends →
          </a>
        )}
        {(isOwner || canInvoice) && (
          <a className={styles.headLink} href="/graffiti/invoice">
            Invoice →
          </a>
        )}
      </div>

      <OfflineBar />
      {PATROL_ENABLED && <PatrolBar />}

      <div className={styles.stats}>
        <div className={`${styles.chip} ${styles.cReported}`}>
          <b><Count value={stats.open} /></b>
          <span>Open</span>
        </div>
        <div className={`${styles.chip} ${styles.cProgress}`}>
          <b><Count value={stats.prog} /></b>
          <span>Active</span>
        </div>
        <div className={`${styles.chip} ${styles.cRemoved}`}>
          <b><Count value={stats.done} /></b>
          <span>Removed</span>
        </div>
        <div className={styles.chip}>
          <b>{stats.avg == null ? "-" : <Count value={stats.avg} format={fmtDur} />}</b>
          <span>Avg time</span>
        </div>
      </div>

      {running.map((i) => (
        <button key={i.id} type="button" className={styles.active} onClick={() => setOpenId(i.id)}>
          <span>
            <b>Job in progress</b>
            <span className={styles.small}>
              {(i.address || "Tap to take the after photo") + " · " + typeName(i.gtype, i.gtype_other)}
            </span>
          </span>
          <Elapsed start={i.started_at as string} className={styles.timer} />
        </button>
      ))}

      <nav className={styles.subnav} aria-label="Graffiti views">
        {(
          [
            ["list", "List"],
            ["map", "Map"],
            ["add", "+ Log new"],
          ] as const
        ).map(([v, label]) => (
          <button key={v} type="button" className={view === v ? styles.on : undefined} aria-pressed={view === v} onClick={() => setView(v)}>
            {label}
          </button>
        ))}
        <TabInk on={view} />
      </nav>

      <section hidden={view !== "list"} aria-label="Incident list">
        <div className={styles.filters}>
          <select aria-label="Filter by status" value={fStatus} onChange={(e) => setFStatus(e.target.value)}>
            <option value="">Today</option>
            <option value="all">All</option>
            {GRAFFITI_STATUSES.filter((s) => s !== "scheduled").map((s) => (
              <option key={s} value={s}>
                {STATUS_LABEL[s]}
              </option>
            ))}
          </select>
          <input type="text" aria-label="Search" placeholder="Search street / notes" value={fSearch} onChange={(e) => setFSearch(e.target.value)} />
        </div>
        {loaded && fStatus === "" && hiddenDone > 0 && (
          <div className={styles.small} data-testid="hidden-done" style={{ margin: "0 0 8px" }}>
            {hiddenDone} tag{hiddenDone === 1 ? "" : "s"} finished before today hidden.{" "}
            <button type="button" className={styles.linkbtn} style={{ display: "inline", margin: 0, padding: 0 }} onClick={() => setFStatus("all")}>
              Show them
            </button>
          </div>
        )}
        {!loaded ? (
          <div className={styles.empty}>Loading…</div>
        ) : rows.length === 0 ? (
          <div className={styles.empty}>
            {incidents.length ? (fStatus === "" && hiddenDone > 0 ? "Nothing left to do." : "Nothing matches.") : "No incidents logged yet. Tap + Log new."}
          </div>
        ) : (
          rows.map((i) => {
            const extra = i.photos?.length ?? 0;
            const src = photoUrl(i.after_photo || i.before_photo || i.report_photo || i.photos?.[0]?.name);
            return (
              <button key={i.id} type="button" className={styles.card} onClick={() => setOpenId(i.id)}>
                {src ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img className={styles.thumb} src={src} alt="" loading="lazy" />
                ) : (
                  <span className={styles.thumb} />
                )}
                <div>
                  <span className={`${styles.badge} ${BADGE[i.status]}`}>{STATUS_LABEL[i.status]}</span>
                  {i.urgent && i.status !== "removed" && <span className={`${styles.badge} ${styles.bUrgent}`}>Urgent</span>}
                  {i.id < 0 && <span className={styles.badge} data-testid="on-phone-badge">On phone · uploads with signal</span>}
                  <div className={styles.cardTitle}>{i.address || `${i.lat.toFixed(4)}, ${i.lng.toFixed(4)}`}</div>
                  <div className={styles.cardMeta}>
                    {`${typeName(i.gtype, i.gtype_other)} · ${fmtDate(i.reported_at)}` +
                      (i.duration_min != null ? ` · ${fmtDur(i.duration_min)}` : "") +
                      (extra > 0 ? ` · +${extra} photo${extra === 1 ? "" : "s"}` : "")}
                  </div>
                  {(i.reported_by_name || i.claimed_by_name || i.removed_by_name) && (
                    <div className={styles.cardMeta}>
                      {[
                        i.reported_by_name ? `Reported by ${i.reported_by_name}` : "",
                        i.status === "removed" && i.removed_by_name
                          ? `Removed by ${i.removed_by_name}`
                          : i.claimed_by_name
                            ? `Taken by ${i.claimed_by_me ? "you" : i.claimed_by_name}`
                            : "",
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </div>
                  )}
                </div>
              </button>
            );
          })
        )}
        {truncated && <div className={styles.note}>Showing the newest 900 incidents.</div>}
      </section>

      <section hidden={view !== "map"} aria-label="Map">
        <MapView incidents={incidents} active={view === "map"} onOpen={setOpenId} />
      </section>

      <section hidden={view !== "add"} aria-label="Log a new incident">
        <AddForm
          active={view === "add"}
          toast={toast}
          onCreated={(inc) => {
            upsert(inc);
            setView("list");
          }}
        />
      </section>

      {opened && (
        <IncidentSheet
          key={opened.id}
          inc={opened}
          toast={toast}
          onClose={() => setOpenId(null)}
          onSaved={upsert}
          onPhotos={setPhotos}
          onDeleted={(id) => setIncidents((prev) => prev.filter((x) => x.id !== id))}
          manager={isOwner || canInvoice}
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
   Map view
   ====================================================================== */

// The Map tab opens zoomed in on Bozeman; it is not locked there, so it can be zoomed out and dragged anywhere.
const BOZEMAN_CENTER: [number, number] = [45.677, -111.0386];
const START_ZOOM = 12;

/** Who did the work on a tag (whoever removed it, else who claimed or reported it). */
const crewOf = (i: Incident) => i.removed_by_name || i.claimed_by_name || i.reported_by_name || "";
/** When the work on a tag last happened. */
const whenOf = (i: Incident) => i.removed_at ?? i.started_at ?? i.reported_at;
const ago = (iso: string) => {
  const m = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60_000));
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 36) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
};
const escHtml = (t: string) => t.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);

type Routes = { day: string; crews: { name: string; color: string; lines: [number, number][][]; last: string; live: boolean }[] };

function MapView({ incidents, active, onOpen }: { incidents: Incident[]; active: boolean; onOpen: (id: number) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const top = useRef<HTMLDivElement>(null);
  const mapRef = useRef<any>(null);
  const layerRef = useRef<any>(null);
  const routeLayerRef = useRef<any>(null);
  const fittedRoutes = useRef(false);
  const onOpenRef = useRef(onOpen);
  onOpenRef.current = onOpen;
  const [filter, setFilter] = useState<"open" | "" | "removed">("");
  // only tags worked on recently ("" = any time), so a crew can see where others have been today / this week
  const [since, setSince] = useState<"" | "today" | "7" | "30">("");
  const [colorBy, setColorBy] = useState<"status" | "crew">("status");
  const [showRoutes, setShowRoutes] = useState(PATROL_ENABLED);
  const [routes, setRoutes] = useState<Routes | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const shown = useMemo(() => {
    const now = Date.now();
    const startToday = new Date();
    startToday.setHours(0, 0, 0, 0);
    const from = since === "today" ? startToday.getTime() : since ? now - Number(since) * 86_400_000 : 0;
    return incidents.filter((i) => (filter === "open" ? i.status !== "removed" : !filter || i.status === filter) && (!from || Date.parse(whenOf(i)) >= from));
  }, [incidents, filter, since]);
  const crews = useMemo(() => {
    const m = new Map<string, number>();
    for (const i of shown) m.set(crewOf(i) || "Unknown", (m.get(crewOf(i) || "Unknown") ?? 0) + 1);
    return [...m.entries()].sort((a, b) => b[1] - a[1]);
  }, [shown]);

  const latest = useRef({ shown, colorBy, routes, showRoutes });
  latest.current = { shown, colorBy, routes, showRoutes };

  const draw = useCallback(() => {
    const L = (window as any).L as LeafletNS | undefined;
    const map = mapRef.current;
    const layer = layerRef.current;
    const rl = routeLayerRef.current;
    if (!L || !map || !layer || !rl) return;
    layer.clearLayers();
    rl.clearLayers();
    const { shown: list, colorBy: cb, routes: r, showRoutes: sr } = latest.current;
    // today's patrol routes go underneath the pins
    if (sr && r) {
      // a white edge under each route so it stands out on the street map
      for (const c of r.crews) {
        for (const line of c.lines) {
          L.polyline(line, { color: "#fff", weight: 9, opacity: 0.9, interactive: false }).addTo(rl);
          L.polyline(line, { color: c.color, weight: 5, opacity: 0.95 }).bindTooltip(`${escHtml(c.name)} drove here today`, { sticky: true }).addTo(rl);
        }
      }
      // the first time routes show up, make sure they're on screen (they may be outside the starting view)
      const pts = r.crews.flatMap((c) => c.lines.flat());
      if (pts.length > 0 && !fittedRoutes.current) {
        fittedRoutes.current = true;
        const view = map.getBounds();
        if (pts.some((p: [number, number]) => !view.contains(p))) map.fitBounds(L.latLngBounds(pts).extend(view.getCenter()), { padding: [20, 20], maxZoom: 15 });
      }
    }
    for (const i of list) {
      const who = crewOf(i);
      const fill = cb === "crew" ? crewColor(who) : COLORS[i.status];
      const m = L.circleMarker([i.lat, i.lng], { radius: 11, color: "#fff", weight: 2, fillColor: fill, fillOpacity: 0.95 });
      m.bindTooltip(
        `${escHtml(i.address || "Tag")}<br/>${escHtml(STATUS_LABEL[i.status])}${who ? ` · ${escHtml(who)}` : ""} · ${escHtml(ago(whenOf(i)))}`,
        { direction: "top", offset: [0, -10] },
      );
      m.on("click", () => onOpenRef.current(i.id));
      m.addTo(layer);
    }
  }, []);

  // on a phone the page header is tall: bring the map to the top so none of it hides behind the bottom bar
  useEffect(() => {
    if (active && window.matchMedia("(max-width: 720px)").matches) {
      top.current?.scrollIntoView({ block: "start", behavior: "smooth" });
    }
  }, [active]);

  // create the map the first time the Map view is shown
  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    loadLeaflet()
      .then((L) => {
        if (cancelled || !box.current) return;
        if (!mapRef.current) {
          // starts on Bozeman but is free to zoom out and pan
          const map = L.map(box.current, { minZoom: 3 }).setView(BOZEMAN_CENTER, START_ZOOM);
          L.tileLayer(TILE_URL, { maxZoom: 19, attribution: TILE_ATTRIBUTION }).addTo(map);
          routeLayerRef.current = L.layerGroup().addTo(map);
          layerRef.current = L.layerGroup().addTo(map);
          mapRef.current = map;
        }
        window.setTimeout(() => {
          mapRef.current?.invalidateSize();
          draw();
        }, 50);
      })
      .catch((e) => !cancelled && setErr(errMsg(e)));
    return () => {
      cancelled = true;
    };
  }, [active, draw]);

  // everyone's patrol routes for today, refreshed every minute while the map is open
  useEffect(() => {
    if (!active || !showRoutes) return;
    let alive = true;
    const get = () =>
      apiJson<Routes>("/api/graffiti/patrol")
        .then((r) => alive && setRoutes(r))
        .catch(() => {});
    void get();
    const t = window.setInterval(get, 60_000);
    return () => {
      alive = false;
      window.clearInterval(t);
    };
  }, [active, showRoutes]);

  useEffect(() => draw(), [shown, colorBy, routes, showRoutes, draw]);
  useEffect(
    () => () => {
      mapRef.current?.remove();
      mapRef.current = null;
      layerRef.current = null;
      routeLayerRef.current = null;
    },
    [],
  );

  return (
    <>
      <div ref={top} className={styles.filters} style={{ scrollMarginTop: 12, flexWrap: "wrap" }}>
        <select aria-label="Map filter" style={{ flex: "1 1 150px" }} value={filter} onChange={(e) => setFilter(e.target.value as "open" | "" | "removed")}>
          <option value="open">Open (not removed yet)</option>
          <option value="">Everything</option>
          <option value="removed">Removed only</option>
        </select>
        <select aria-label="When" data-testid="map-since" style={{ flex: "1 1 150px" }} value={since} onChange={(e) => setSince(e.target.value as "" | "today" | "7" | "30")}>
          <option value="">Any time</option>
          <option value="today">Today</option>
          <option value="7">Last 7 days</option>
          <option value="30">Last 30 days</option>
        </select>
        <select aria-label="Color pins by" data-testid="map-color" style={{ flex: "1 1 150px" }} value={colorBy} onChange={(e) => setColorBy(e.target.value as "status" | "crew")}>
          <option value="status">Color: status</option>
          <option value="crew">Color: who did it</option>
        </select>
      </div>
      {PATROL_ENABLED && (
        <label style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 14, margin: "0 0 8px" }}>
          <input type="checkbox" checked={showRoutes} onChange={(e) => setShowRoutes(e.target.checked)} data-testid="map-routes" /> Show where crews have driven
          today
        </label>
      )}
      <div ref={box} className={styles.map} data-testid="map">
        {err && <div className={styles.mapErr}>{err}</div>}
      </div>
      <div className={styles.legend} data-testid="map-legend">
        {colorBy === "status"
          ? GRAFFITI_STATUSES.map((st) => (
              <span key={st}>
                <i className={styles.dot} style={{ background: COLORS[st] }} />
                {STATUS_LABEL[st]}
              </span>
            ))
          : crews.map(([name, n]) => (
              <span key={name}>
                <i className={styles.dot} style={{ background: crewColor(name === "Unknown" ? "" : name) }} />
                {name} ({n})
              </span>
            ))}
      </div>
      {showRoutes && routes && routes.crews.length > 0 && (
        <div className={styles.legend} data-testid="routes-legend">
          <button
            type="button"
            className={styles.linkbtn}
            data-testid="routes-zoom"
            onClick={() => {
              const L = (window as any).L as LeafletNS | undefined;
              const pts = routes.crews.flatMap((c) => c.lines.flat());
              if (L && mapRef.current && pts.length) mapRef.current.fitBounds(L.latLngBounds(pts), { padding: [20, 20], maxZoom: 16 });
            }}
          >
            Show routes on map
          </button>
          {routes.crews.map((c) => (
            <span key={c.name}>
              <i className={styles.dot} style={{ background: c.color, borderRadius: 2 }} />
              {c.name} route{c.live ? " (active now)" : ` (last ${ago(c.last)})`}
            </span>
          ))}
        </div>
      )}
      {showRoutes && routes && routes.crews.length === 0 && <div className={styles.legend}>No patrol routes recorded today yet.</div>}
    </>
  );
}

/* ======================================================================
   Log a new incident
   ====================================================================== */

/** A short pick-list plus an "Other" box for anything not on it. The value is plain text. */
function PickField({
  id,
  label,
  options,
  value,
  onChange,
  disabled,
  required,
  invalid,
}: {
  id: string;
  label: string;
  options: string[];
  value: string;
  onChange: (v: string) => void;
  disabled?: boolean;
  /** shows the asterisk; `invalid` (after a blocked attempt) outlines it in red */
  required?: boolean;
  invalid?: boolean;
}) {
  const known = options.filter((o) => o !== "Other");
  const [other, setOther] = useState(false);
  const custom = other || (value !== "" && !known.includes(value));
  const selected = custom ? "__other" : value;
  return (
    <div className={styles.pick}>
      <label className={styles.lbl} htmlFor={id}>
        {label}
        {required && <span className={styles.req}> *</span>}
      </label>
      <select
        id={id}
        value={selected}
        disabled={disabled}
        aria-required={required || undefined}
        aria-invalid={invalid || undefined}
        className={invalid ? styles.invalid : undefined}
        onChange={(e) => {
          if (e.target.value === "__other") {
            setOther(true);
            if (known.includes(value)) onChange("");
          } else {
            setOther(false);
            onChange(e.target.value);
          }
        }}
      >
        <option value="">{required ? "Choose…" : "Not sure / skip"}</option>
        {known.map((o) => (
          <option key={o} value={o}>
            {o}
          </option>
        ))}
        <option value="__other">Other…</option>
      </select>
      {custom && (
        <input
          type="text"
          aria-label={`${label}: describe`}
          placeholder="Type it in"
          maxLength={80}
          value={value}
          disabled={disabled}
          aria-invalid={invalid || undefined}
          className={invalid ? styles.invalid : undefined}
          onChange={(e) => onChange(e.target.value)}
        />
      )}
    </div>
  );
}

/** Pick one of a few boxes; choosing "Other" opens a text box to type what it is (the typed text is the value). */
const BILLBACK_LACKING = "which chemical for the bill back (SSR or Bare Brick)";

/**
 * Chemical bill back: off by default, only for jobs that used a high amount of chemicals. Turning it on asks
 * SSR or Bare Brick; once one is picked the gallons default to 1. The price per gallon is set in the invoice
 * settings (crew never see prices) and the invoice bills it on its own line.
 */
function ChemBillbackField({
  id,
  on,
  setOn,
  kind,
  setKind,
  gallons,
  setGallons,
  invalid,
}: {
  id: string;
  on: boolean;
  setOn: (v: boolean) => void;
  kind: ChemBillback | "";
  setKind: (k: ChemBillback | "") => void;
  gallons: string;
  setGallons: (v: string) => void;
  invalid?: boolean;
}) {
  return (
    <div className={styles.pick} data-testid={`${id}-wrap`} style={{ marginTop: 14 }}>
      <div className={styles.opts} style={{ gridTemplateColumns: "1fr" }}>
        <label className={`${styles.opt} ${styles.sm}`}>
          <input
            type="checkbox"
            data-testid={`${id}-on`}
            checked={on}
            onChange={(e) => {
              setOn(e.target.checked);
              if (!e.target.checked) {
                setKind("");
                setGallons("1");
              }
            }}
          />
          <span>Chemical Bill Back (ONLY WHEN USED HIGH AMOUNT OF CHEMICALS)</span>
        </label>
      </div>
      {on && (
        <>
          <span className={styles.lbl} id={`${id}-kind-lbl`} style={{ marginTop: 10, display: "block" }}>
            Which chemical
          </span>
          <div className={`${styles.opts} ${invalid ? styles.invalid : ""}`} role="radiogroup" aria-labelledby={`${id}-kind-lbl`} aria-invalid={invalid || undefined} id={`${id}-kind`}>
            {CHEM_BILLBACKS.map((k) => (
              <label key={k} className={styles.opt}>
                <input
                  type="radio"
                  name={`${id}-kind`}
                  value={k}
                  data-testid={`${id}-${k}`}
                  checked={kind === k}
                  onChange={() => {
                    setKind(k);
                    if (gallons.trim() === "") setGallons("1");
                  }}
                />
                <span>{CHEM_BILLBACK_NAMES[k]}</span>
              </label>
            ))}
          </div>
          {kind !== "" && (
            <>
              <label className={styles.lbl} htmlFor={`${id}-gal`} style={{ marginTop: 10, display: "block" }}>
                Gallons used
              </label>
              <input
                id={`${id}-gal`}
                type="number"
                inputMode="decimal"
                min="0.25"
                max={MAX_CHEM_GALLONS}
                step="0.25"
                data-testid={`${id}-gal`}
                value={gallons}
                onChange={(e) => setGallons(e.target.value)}
              />
            </>
          )}
        </>
      )}
    </div>
  );
}

function ChoiceBoxes({
  id,
  label,
  options,
  value,
  onChange,
  required,
  invalid,
}: {
  id: string;
  label: string;
  options: string[];
  value: string;
  onChange: (v: string) => void;
  required?: boolean;
  invalid?: boolean;
}) {
  const known = options.filter((o) => o !== "Other");
  const [other, setOther] = useState(false);
  const custom = other || (value !== "" && !known.includes(value));
  return (
    <div className={styles.pick}>
      <span className={styles.lbl} id={`${id}-lbl`}>
        {label}
        {required && <span className={styles.req}> *</span>}
      </span>
      <div className={`${styles.opts} ${invalid ? styles.invalid : ""}`} role="radiogroup" aria-labelledby={`${id}-lbl`} aria-required={required || undefined} aria-invalid={invalid || undefined} id={id}>
        {[...known, "Other"].map((o) => {
          const on = o === "Other" ? custom : !custom && value === o;
          return (
            <label key={o} className={styles.opt}>
              <input
                type="radio"
                name={id}
                value={o}
                checked={on}
                onChange={() => {
                  if (o === "Other") {
                    setOther(true);
                    if (known.includes(value)) onChange("");
                  } else {
                    setOther(false);
                    onChange(o);
                  }
                }}
              />
              <span>{o}</span>
            </label>
          );
        })}
      </div>
      {custom && (
        <input
          type="text"
          aria-label={`${label}: describe`}
          placeholder="Type what it is"
          maxLength={80}
          value={value}
          aria-invalid={invalid || undefined}
          className={invalid ? styles.invalid : undefined}
          onChange={(e) => onChange(e.target.value)}
        />
      )}
    </div>
  );
}

/** A photo already on the phone (camera roll) or taken now, for a job that is already finished. Preview and remove included. */
const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
/** Today / N days ago on this device's calendar, "YYYY-MM-DD" (what a date box wants). */
const todayLocal = () => ymd(new Date());
const daysAgoLocal = (n: number) => {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return ymd(d);
};

function ChosenPhoto({
  label,
  testId,
  file,
  onFile,
  blockIfLocked,
}: {
  label: string;
  testId: string;
  file: File | null;
  onFile: (f: File | null) => void;
  blockIfLocked: () => boolean;
}) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!file) {
      setUrl(null);
      return;
    }
    const u = URL.createObjectURL(file);
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [file]);
  return (
    <div data-testid={`${testId}-box`} style={{ marginTop: 14 }}>
      <span className={styles.lbl}>{label}</span>
      <label className={styles.addBtn}>
        <input
          type="file"
          accept="image/*"
          data-testid={testId}
          onClick={(e) => {
            if (blockIfLocked()) e.preventDefault();
          }}
          onChange={(e) => {
            const f = e.target.files?.[0] ?? null;
            e.target.value = "";
            if (f && !blockIfLocked()) onFile(f);
          }}
        />
        {file ? "Choose a different photo" : "Choose or take photo"}
      </label>
      {url && (
        <div className={styles.chosenPreview}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={url} alt={label} />
          <button type="button" className={styles.linkbtn} onClick={() => onFile(null)}>
            Remove photo
          </button>
        </div>
      )}
    </div>
  );
}

function AddForm({ active, toast, onCreated }: { active: boolean; toast: Toast; onCreated: (inc: Incident) => void }) {
  const [address, setAddressState] = useState("");
  const [description, setDescription] = useState("");
  const [gtype, setGtype] = useState<GraffitiType>("slap");
  const [gtypeOther, setGtypeOther] = useState("");
  // "remove": I'm at the tag and about to remove it (before photo starts the clock).
  // "report": I'm just reporting it so somebody else can remove it.
  const [intent, setIntent] = useState<"remove" | "report">("remove");
  // photos of the tag when reporting: the first is the "as reported" photo, any more are added to the tag after it is saved
  const [reportFiles, setReportFiles] = useState<File[]>([]);
  const [reportPreviews, setReportPreviews] = useState<string[]>([]);
  // "Already finished" log: the before and after photos, if the crew has them
  const [doneBefore, setDoneBefore] = useState<File | null>(null);
  const [doneAfter, setDoneAfter] = useState<File | null>(null);
  const [surface, setSurface] = useState("");
  const [chemical, setChemical] = useState("");
  // chemical bill back: off unless a job used a high amount of chemicals
  const [cbOn, setCbOn] = useState(false);
  const [cbKind, setCbKind] = useState<ChemBillback | "">("");
  const [cbGal, setCbGal] = useState("1");
  const [showErr, setShowErr] = useState(false); // outline the blank required details after a blocked photo
  const [formKey, setFormKey] = useState(0); // remounts the pick-lists after a save so "Other" boxes close
  const [minutes, setMinutes] = useState("");
  // the day a report / finished log is for: today unless it is set back (by hand, or from the day a photo was taken)
  const [day, setDay] = useState(todayLocal);
  const dayTouched = useRef(false); // typed by hand: a photo's date never overrides it
  const dayFromPhoto = useRef(false);
  const pinMoved = useRef(false); // the pin was put somewhere by hand: a photo's location never overrides it
  const photoLoc = useRef(false); // the pin came from a photo's location: the phone's GPS fix must not move it back
  const missShown = useRef(false); // the "no location in that photo" note is shown once per tag, not for every photo
  const [hint, setHint] = useState("Getting your GPS location...");
  const [picked, setPicked] = useState<{ lat: number; lng: number } | null>(null);
  const [pending, setPending] = useState<{ file: File; at: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [gpsBusy, setGpsBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [mapOpen, setMapOpen] = useState(false);
  const [otherOpen, setOtherOpen] = useState(false);
  const [mapErr, setMapErr] = useState<string | null>(null);

  // values read after awaits must be current, not stale from the render that started the work
  const latest = useRef({ address: "", description: "", gtype: "slap" as GraffitiType, gtypeOther: "", surface: "", chemical: "", cbKind: "" as ChemBillback | "", cbGal: "1" });
  latest.current.description = description;
  latest.current.gtype = gtype;
  latest.current.gtypeOther = gtypeOther;
  latest.current.surface = surface;
  latest.current.chemical = chemical;
  latest.current.cbKind = cbOn ? cbKind : "";
  latest.current.cbGal = cbGal;
  const setAddress = useCallback((v: string) => {
    latest.current.address = v;
    setAddressState(v);
  }, []);

  // what it's on is needed before any photo; the chemical too once you are removing it (the tag type always has a value)
  const billbackOpen = intent === "remove" && cbOn;
  const lacking = [...missingDetails({ surface, chemical }, intent === "remove"), ...(billbackOpen && !cbKind ? [BILLBACK_LACKING] : [])];
  const locked = lacking.length > 0;
  function blockIfLocked(): boolean {
    if (!locked) return false;
    setShowErr(true);
    toast(detailsMessage(lacking));
    return true;
  }

  const pickedRef = useRef<{ lat: number; lng: number } | null>(null);
  const dirty = useRef(false); // the crew typed their own address: don't overwrite it
  const seq = useRef(0);
  const lookupRef = useRef<Promise<void>>(Promise.resolve());
  const submitting = useRef(false);
  const gpsTried = useRef(false);
  const pendingRef = useRef<{ file: File; at: number } | null>(null);
  pendingRef.current = pending;

  const pickBox = useRef<HTMLDivElement>(null);
  const pickMap = useRef<any>(null);
  const quiet = useRef(false); // true while WE move the little map, so that move is not mistaken for the crew dragging it

  // leaving the Log tab without saving also clears the three pick-boxes, so the next tag never starts from a
  // half-filled choice. (Not tied to the page being hidden: opening the camera hides the page on some phones.)
  useEffect(() => {
    if (active) return;
    setSurface("");
    setChemical("");
    setCbOn(false);
    setCbKind("");
    setCbGal("1");
    setGtype("slap");
    setGtypeOther("");
    setShowErr(false);
    setFormKey((k) => k + 1);
  }, [active]);

  // small previews of the report photos
  useEffect(() => {
    const urls = reportFiles.map((f) => URL.createObjectURL(f));
    setReportPreviews(urls);
    return () => urls.forEach((u) => URL.revokeObjectURL(u));
  }, [reportFiles]);

  /**
   * Where and when the chosen photo(s) were taken (EXIF, read before the photo is shrunk): moves the pin there
   * and, when `date` is set, dates the report to that day. A pin placed by hand and a date typed by hand always win.
   * `notifyMiss`: say so when a photo from the phone's library carries no location (phones often remove it).
   */
  async function readInfo(files: File[], o: { date: boolean; notifyMiss: boolean }) {
    let located = false;
    let dated = false;
    let sawAny = false;
    for (const f of files) {
      const meta = await readPhotoMeta(f);
      if (!meta) continue;
      sawAny = true;
      if (meta.lat !== undefined && meta.lng !== undefined && !pinMoved.current && !photoLoc.current) {
        photoLoc.current = true;
        located = true;
        void setPick(meta.lat, meta.lng, true);
      }
      if (o.date && meta.day && !dayTouched.current && !dayFromPhoto.current && meta.day <= todayLocal() && meta.day >= daysAgoLocal(365)) {
        dayFromPhoto.current = true;
        dated = true;
        setDay(meta.day);
      }
    }
    if (located && dated) toast("Pin set to where the photo was taken, and the date to the day it was taken. Change either if it is off.");
    else if (located) toast("Pin set to where the photo was taken. Move the map if it is off.");
    else if (dated) toast("Date set to the day the photo was taken. Change it if it is off.");
    else if (o.notifyMiss && !photoLoc.current && !pinMoved.current && !missShown.current) {
      missShown.current = true;
      toast(sawAny ? "No location saved in that photo, so the pin stays where it is." : "That photo has no location saved in it, so the pin stays where it is.");
    }
  }

  function pickDone(f: File | null, set: (f: File | null) => void) {
    set(f);
    if (f) void readInfo([f], { date: true, notifyMiss: true });
  }

  function addReportFiles(files: File[], fromLibrary = false) {
    if (files.length === 0) return;
    if (blockIfLocked()) return;
    void readInfo(files.slice(0, Math.max(0, MAX_REPORT_PHOTOS - reportFiles.length)), { date: true, notifyMiss: fromLibrary });
    const room = MAX_REPORT_PHOTOS - reportFiles.length;
    if (files.length > room) toast(`Up to ${MAX_REPORT_PHOTOS} photos when reporting. Add the rest from the tag afterwards.`);
    setReportFiles((prev) => [...prev, ...files.slice(0, Math.max(0, room))]);
  }

  const lookup = useCallback(
    (lat: number, lng: number) => {
      const my = ++seq.current;
      setHint("Looking up the nearest intersection...");
      const p = (async () => {
        const label = await lookupPlace(lat, lng);
        if (my !== seq.current) return;
        if (label && !dirty.current) setAddress(label);
        setHint(
          label
            ? "Filled in from the pin. Fix it if it is off (mid-block spots show the closest corner)."
            : "Could not look up the street. Type the intersection.",
        );
      })();
      lookupRef.current = p;
      return p;
    },
    [setAddress],
  );

  // The pin is fixed in the middle of the little map (see pickPin in the CSS). Moving the map moves the
  // pin; this just keeps the map centered on the picked spot when the pick came from somewhere else
  // (GPS, a map tap, a new fix).
  const placeMarker = useCallback((zoom: boolean) => {
    const map = pickMap.current;
    const pk = pickedRef.current;
    if (!map || !pk) return;
    quiet.current = true;
    try {
      if (zoom) map.setView([pk.lat, pk.lng], 18, { animate: false });
      else if (offCenterPx(map, pk.lat, pk.lng) >= 1.5) map.setView([pk.lat, pk.lng], map.getZoom(), { animate: false });
    } finally {
      quiet.current = false;
    }
  }, []);

  const setPick = useCallback(
    (lat: number, lng: number, zoom: boolean) => {
      pickedRef.current = { lat, lng };
      setPicked({ lat, lng });
      dirty.current = false;
      placeMarker(zoom);
      return lookup(lat, lng);
    },
    [lookup, placeMarker],
  );

  const getGps = useCallback(() => {
    if (!navigator.geolocation) {
      setHint('GPS not available here. Open "Adjust pin on map" and move the map to the spot.');
      setMapOpen(true);
      return;
    }
    setGpsBusy(true);
    setHint("Getting your GPS location...");
    navigator.geolocation.getCurrentPosition(
      (p) => {
        setGpsBusy(false);
        // a photo's own location (or a hand-placed pin) is better than where the phone happens to be
        if (photoLoc.current || pinMoved.current) return;
        void setPick(p.coords.latitude, p.coords.longitude, true);
      },
      () => {
        setGpsBusy(false);
        setHint(
          pendingRef.current
            ? "Photo taken and its start time is saved. Move the map to put the pin on the spot and the job will save."
            : 'No GPS. Allow location access, or open "Adjust pin on map" and move the map to the spot.',
        );
        setMapOpen(true);
      },
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 10000 },
    );
  }, [setPick]);

  // ask for GPS the first time this view is shown
  useEffect(() => {
    if (active && !gpsTried.current && !pickedRef.current) {
      gpsTried.current = true;
      getGps();
    }
  }, [active, getGps]);

  // the small "adjust pin" map is created when the section is opened
  useEffect(() => {
    if (!mapOpen) return;
    let cancelled = false;
    loadLeaflet()
      .then((L) => {
        if (cancelled || !pickBox.current) return;
        if (!pickMap.current) {
          const map = L.map(pickBox.current).setView([39.5, -98.35], 4);
          L.tileLayer(TILE_URL, { maxZoom: 19, attribution: TILE_ATTRIBUTION }).addTo(map);
          // the pin sits in the middle of the map, so when the map stops moving the pick is the map center
          map.on("moveend", () => {
            if (quiet.current) return;
            const c = map.getCenter();
            const pk = pickedRef.current;
            // ignore moves we caused ourselves (map already centered on the pick)
            if (pk && offCenterPx(map, pk.lat, pk.lng) < 1.5) return;
            pinMoved.current = true;
            void setPick(c.lat, c.lng, false);
          });
          // tapping the map slides that spot under the pin
          map.on("click", (e: any) => map.panTo(e.latlng));
          pickMap.current = map;
        }
        window.setTimeout(() => {
          quiet.current = true;
          try {
            pickMap.current?.invalidateSize({ pan: false, animate: false });
          } finally {
            quiet.current = false;
          }
          placeMarker(true);
        }, 60);
      })
      .catch((e) => !cancelled && setMapErr(errMsg(e)));
    return () => {
      cancelled = true;
    };
  }, [mapOpen, setPick, placeMarker]);
  useEffect(
    () => () => {
      pickMap.current?.remove();
      pickMap.current = null;
    },
    [],
  );

  function resetForm() {
    setPending(null);
    pickedRef.current = null;
    setPicked(null);
    dirty.current = false;
    gpsTried.current = false;
    seq.current++;
    setAddress("");
    setDescription("");
    setMinutes("");
    setDay(todayLocal());
    dayTouched.current = false;
    dayFromPhoto.current = false;
    pinMoved.current = false;
    photoLoc.current = false;
    missShown.current = false;
    setReportFiles([]);
    setDoneBefore(null);
    setDoneAfter(null);
    // nothing is remembered between tags: every new tag starts from the same blank form
    setSurface("");
    setChemical("");
    setGtype("slap");
    setGtypeOther("");
    setShowErr(false);
    setFormKey((k) => k + 1);
    setMapOpen(false);
    setOtherOpen(false);
    setHint("Getting your GPS location...");
  }

  // before photo: saves the job and starts the clock at the moment the photo was taken
  async function onBeforePhoto(e: ChangeEvent<HTMLInputElement>, fromLibrary = false) {
    const f = e.target.files?.[0];
    e.target.value = "";
    if (!f) return;
    if (blockIfLocked()) return;
    const at = Date.now();
    // if the photo knows where it was taken, the job saves there (the timer still starts when the photo is handed over)
    await readInfo([f], { date: false, notifyMiss: fromLibrary });
    // keep the earliest photo time if a previous save attempt failed
    // (the ref is set right now too: the GPS callbacks below must already see that a photo is waiting)
    const next = { file: f, at: pendingRef.current ? pendingRef.current.at : at };
    pendingRef.current = next;
    setPending(next);
    if (!pickedRef.current) {
      setHint("Photo taken. Waiting for GPS, then the job saves with the clock started at the photo time.");
      if (!gpsBusy) getGps();
    }
  }

  async function submitStart() {
    const p = pending;
    const pk = pickedRef.current;
    if (submitting.current || !p || !pk) return;
    submitting.current = true;
    setBusy(true);
    const fd = new FormData();
    try {
      // let the street name land first (but never wait more than 8 seconds)
      await Promise.race([lookupRef.current, new Promise((r) => window.setTimeout(r, 8000))]);
      fd.set("mode", "start");
      fd.set("lat", String(pk.lat));
      fd.set("lng", String(pk.lng));
      fd.set("address", latest.current.address);
      fd.set("gtype", latest.current.gtype);
      fd.set("gtype_other", latest.current.gtypeOther);
      fd.set("description", latest.current.description);
      fd.set("surface", latest.current.surface);
      fd.set("chemical", latest.current.chemical);
      fd.set("chem_billback", latest.current.cbKind);
      fd.set("chem_gallons", latest.current.cbGal);
      fd.set("photo_at", String(p.at));
      fd.set("photo", await shrinkPhoto(p.file), "before.jpg");
      const { incident } = await apiJson<{ incident: Incident }>("/api/graffiti/incidents", { method: "POST", body: fd });
      resetForm();
      onCreated(incident);
      toast("Timer started at the photo time");
    } catch (e) {
      if (isNoConnection(e) && fd.has("photo")) {
        // no signal: keep it on the phone with the timer running from the photo; it uploads by itself later
        try {
          const id = tempId();
          const preview = offlineIncident(id, "start", pk, latest.current, p.at);
          await queue({ kind: "graffiti", url: "/api/graffiti/incidents", method: "POST", fd, targetId: id, createsTemp: id, preview, label: `Graffiti start · ${preview.address || "new tag"}` });
          resetForm();
          onCreated(preview);
          toast("No signal. Saved on this phone with the timer running. It uploads when you get signal.");
          return;
        } catch {
          /* phone storage unavailable: fall through to the normal message */
        }
      }
      toast(`Not saved: ${errMsg(e)} Take the photo again to retry (the start time is kept).`);
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }
  // as soon as a photo AND a GPS fix both exist, the job saves
  useEffect(() => {
    if (pending && picked) void submitStart();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pending, picked]);

  // secondary path: no photo timer (report only / already done)
  async function onSubmit(ev: FormEvent) {
    ev.preventDefault();
    if (blockIfLocked()) return;
    const pk = pickedRef.current;
    if (!pk) return toast("Still waiting on GPS. Open Adjust pin on map and move the map to the spot.");
    if (intent !== "report") {
      // an already-finished job has no timer, so it needs the minutes and both photos
      const missing: string[] = [];
      const mins = Number(minutes.trim());
      if (!/^\d+$/.test(minutes.trim()) || mins < 1) missing.push("the minutes it took");
      if (!doneBefore) missing.push("a before photo");
      if (!doneAfter) missing.push("an after photo");
      if (missing.length > 0) return toast(`A finished job needs ${missing.join(", ")}.`);
    }
    setSaving(true);
    const reporting = intent === "report";
    const fd = new FormData();
    try {
      fd.set("mode", reporting ? "report" : "done");
      fd.set("on_date", day);
      fd.set("lat", String(pk.lat));
      fd.set("lng", String(pk.lng));
      fd.set("address", latest.current.address);
      fd.set("gtype", gtype);
      fd.set("gtype_other", gtypeOther);
      fd.set("description", description);
      fd.set("surface", surface);
      if (!reporting) {
        fd.set("chemical", chemical);
        fd.set("chem_billback", cbOn ? cbKind : "");
        fd.set("chem_gallons", cbGal);
      }
      if (reporting) {
        if (reportFiles[0]) fd.set("photo", await shrinkPhoto(reportFiles[0]), "report.jpg");
      } else {
        fd.set("duration_min", minutes);
        if (doneBefore) fd.set("photo", await shrinkPhoto(doneBefore), "before.jpg");
        if (doneAfter) fd.set("after", await shrinkPhoto(doneAfter), "after.jpg");
      }
      const { incident } = await apiJson<{ incident: Incident }>("/api/graffiti/incidents", { method: "POST", body: fd });
      // the tag is saved: now add the other photos one by one (a failure here never loses the report)
      const extras = reporting ? reportFiles.slice(1) : [];
      let photos: IncidentPhoto[] = [];
      let missed = 0;
      for (const f of extras) {
        try {
          const up = new FormData();
          up.set("photo", await shrinkPhoto(f), "photo.jpg");
          photos = (await apiJson<{ photos: IncidentPhoto[] }>(`/api/graffiti/incidents/${incident.id}/photos`, { method: "POST", body: up })).photos;
        } catch {
          missed++;
        }
      }
      resetForm();
      onCreated({ ...incident, photos });
      void syncNow();
      toast(
        reporting
          ? missed > 0
            ? `Reported. ${missed} of ${extras.length} extra photo${extras.length === 1 ? "" : "s"} could not be added: open the tag to add ${missed === 1 ? "it" : "them"} again.`
            : "Reported. The crew can see it now."
          : "Saved",
      );
    } catch (e) {
      if (isNoConnection(e) && fd.has("mode")) {
        try {
          const id = tempId();
          const preview = offlineIncident(id, reporting ? "report" : "done", pk, { address: latest.current.address, gtype, gtypeOther, description, surface, chemical }, Date.now(), Number(minutes) || null);
          await queue({ kind: "graffiti", url: "/api/graffiti/incidents", method: "POST", fd, targetId: id, createsTemp: id, preview, label: `Graffiti ${reporting ? "report" : "job"} · ${preview.address || "new tag"}` });
          for (const f of reporting ? reportFiles.slice(1) : []) {
            const up = new FormData();
            up.set("photo", await shrinkPhoto(f), "photo.jpg");
            await queue({ kind: "graffiti", url: `/api/graffiti/incidents/${id}/photos`, method: "POST", fd: up, targetId: id, label: "Extra photo" });
          }
          resetForm();
          onCreated(preview);
          toast("No signal. Saved on this phone. It uploads when you get signal.");
          return;
        } catch {
          /* phone storage unavailable: show the normal error */
        }
      }
      toast(errMsg(e));
    } finally {
      setSaving(false);
    }
  }

  const dayBox = (label: string, testId: string) => (
    <>
      <label className={styles.lbl} htmlFor={testId}>
        {label}
      </label>
      <input
        id={testId}
        type="date"
        data-testid={testId}
        value={day}
        min={daysAgoLocal(365)}
        max={todayLocal()}
        onChange={(e) => {
          dayTouched.current = true;
          setDay(e.target.value || todayLocal());
        }}
      />
      {day !== todayLocal() && (
        <div className={styles.hint} data-testid={`${testId}-note`}>
          Dated {day}, not today.
        </div>
      )}
    </>
  );

  return (
    <form onSubmit={onSubmit}>
      <div className={styles.intent} role="radiogroup" aria-label="What are you doing?">
        <label className={styles.opt}>
          <input type="radio" name="intent" checked={intent === "remove"} onChange={() => setIntent("remove")} data-testid="intent-remove" />
          <span>
            I'm removing it
            <small>Timer starts at the before photo</small>
          </span>
        </label>
        <label className={styles.opt}>
          <input type="radio" name="intent" checked={intent === "report"} onChange={() => setIntent("report")} data-testid="intent-report" />
          <span>
            Report it
            <small>Someone else will remove it</small>
          </span>
        </label>
      </div>

      <label className={styles.lbl} htmlFor="gt-address">
        Location / intersection
      </label>
      <div className={styles.loc}>
        <input
          id="gt-address"
          type="text"
          maxLength={255}
          placeholder="Finding you..."
          value={address}
          onChange={(e) => {
            dirty.current = true;
            setAddress(e.target.value);
          }}
        />
        <button
          type="button"
          className={`${styles.btn} ${styles.sec}`}
          disabled={gpsBusy}
          title="Re-check GPS"
          onClick={() => {
            // asking for the phone's own location again beats an earlier photo or hand-placed pin
            pinMoved.current = false;
            photoLoc.current = false;
            dirty.current = false;
            getGps();
          }}
        >
          ↻ GPS
        </button>
      </div>
      <div className={styles.hint} data-testid="loc-hint">
        {hint}
      </div>
      <details className={styles.details} open={mapOpen} onToggle={(e) => setMapOpen((e.currentTarget as HTMLDetailsElement).open)}>
        <summary>Adjust pin on map</summary>
        <div className={styles.pickWrap}>
          <div ref={pickBox} className={styles.pickMap} data-testid="pick-map">
            {mapErr && <div className={styles.mapErr}>{mapErr}</div>}
          </div>
          {!mapErr && (
            <svg className={styles.pickPin} data-testid="pick-pin" width="30" height="42" viewBox="0 0 30 42" aria-hidden="true">
              <path d="M15 41C15 41 2 26 2 15a13 13 0 0 1 26 0c0 11-13 26-13 26z" fill="#e5594f" stroke="#fff" strokeWidth="2.5" />
              <circle cx="15" cy="15" r="5" fill="#fff" />
            </svg>
          )}
        </div>
        <div className={styles.hint}>Drag the map so the pin sits on the tag. The street name updates when you let go.</div>
      </details>

      <span className={styles.lbl}>Type of tag</span>
      <div className={styles.opts} role="radiogroup" aria-label="Type of tag">
        {GRAFFITI_TYPES.map((t) => (
          <label key={t} className={styles.opt}>
            <input
              type="radio"
              name="gtype"
              value={t}
              checked={gtype === t}
              onChange={() => setGtype(t)}
            />
            <span>{TYPE_NAMES[t]}</span>
          </label>
        ))}
      </div>
      {gtype === "other" && (
        <input
          type="text"
          aria-label="Type of tag: describe"
          placeholder="What kind of tag? (optional)"
          maxLength={60}
          value={gtypeOther}
          onChange={(e) => setGtypeOther(e.target.value)}
        />
      )}

      <div className={styles.picks} key={formKey}>
        <PickField id="gt-surface" label="What it's on" options={SURFACE_OPTIONS} value={surface} onChange={setSurface} required invalid={showErr && !surface.trim()} />
        {intent === "remove" && (
          <ChoiceBoxes
            id="gt-chem"
            label="Chemical used"
            options={CHEMICAL_OPTIONS}
            required
            invalid={showErr && !chemical.trim()}
            value={chemical}
            onChange={setChemical}
          />
        )}
      </div>
      {intent === "remove" && (
        <ChemBillbackField id="gt-billback" on={cbOn} setOn={setCbOn} kind={cbKind} setKind={setCbKind} gallons={cbGal} setGallons={setCbGal} invalid={showErr && cbOn && !cbKind} />
      )}

      <label className={styles.lbl} htmlFor="gt-desc">
        Notes (optional)
      </label>
      <textarea
        id="gt-desc"
        maxLength={2000}
        placeholder="Size, paint type, access issues, owner contact..."
        value={description}
        onChange={(e) => setDescription(e.target.value)}
      />

      {intent === "report" ? (
        <Fragment key="report">
          {dayBox("Date it was found", "report-date")}
          <span className={styles.lbl} style={{ marginTop: 14 }}>
            Photos of the tag (recommended)
          </span>
          <label className={`${styles.photobtn} ${styles.reportPhoto} ${locked ? styles.locked : ""}`}>
            <input
              type="file"
              accept="image/*"
              capture="environment"
              data-testid="report-input"
              onClick={(e) => {
                if (blockIfLocked()) e.preventDefault();
              }}
              onChange={(e) => {
                const files = filesOf(e.target);
                e.target.value = "";
                addReportFiles(files);
              }}
            />
            {reportFiles.length ? "Take another photo" : "Take photo of the tag"}
            <small>Helps whoever removes it find and prepare for it</small>
          </label>
          <label className={`${styles.addBtn} ${locked ? styles.locked : ""}`}>
            <input
              type="file"
              accept="image/*"
              multiple
              data-testid="report-library"
              onClick={(e) => {
                if (blockIfLocked()) e.preventDefault();
              }}
              onChange={(e) => {
                const files = filesOf(e.target);
                e.target.value = "";
                addReportFiles(files, true);
              }}
            />
            Choose photos from your phone
          </label>
          {reportPreviews.length > 0 && (
            <div className={styles.photoGrid} data-testid="report-previews">
              {reportPreviews.map((u, n) => (
                <figure key={u}>
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={u} alt={n === 0 ? "Photo of the tag" : `Photo ${n + 1} of the tag`} />
                  <button type="button" className={styles.photoX} aria-label={`Remove photo ${n + 1}`} onClick={() => setReportFiles((prev) => prev.filter((_, k) => k !== n))}>
                    ×
                  </button>
                </figure>
              ))}
            </div>
          )}

          <button type="submit" className={`${styles.btn} ${styles.block}`} style={{ marginTop: 16 }} disabled={saving} data-testid="save-report">
            {saving ? "Saving..." : "Send report"}
          </button>
        </Fragment>
      ) : (
        <Fragment key="remove">
          <label className={`${styles.photobtn} ${busy ? styles.busy : ""} ${locked ? styles.locked : ""}`}>
            <input
              type="file"
              accept="image/*"
              capture="environment"
              data-testid="before-input"
              onClick={(e) => {
                if (blockIfLocked()) e.preventDefault();
              }}
              onChange={(e) => void onBeforePhoto(e, false)}
            />
            Take before photo
            <small>{locked ? "Fill in the details above first" : "Saves the job and starts the timer"}</small>
          </label>
          <label className={`${styles.addBtn} ${busy ? styles.busy : ""} ${locked ? styles.locked : ""}`}>
            <input
              type="file"
              accept="image/*"
              data-testid="before-library"
              onClick={(e) => {
                if (blockIfLocked()) e.preventDefault();
              }}
              onChange={(e) => void onBeforePhoto(e, true)}
            />
            Or choose a photo from your phone
          </label>
          <div className={styles.hint} data-testid="detail-hint">
            {locked
              ? `Needed before the photo: ${lacking.join(", ")}.`
              : "The clock starts the moment the photo is added. You can fix details afterwards on the job."}
          </div>

          <details className={styles.details} open={otherOpen} onToggle={(e) => setOtherOpen((e.currentTarget as HTMLDetailsElement).open)}>
            <summary>Already finished? Log it without the timer</summary>
            {dayBox("Date it was done", "done-date")}
            <label className={styles.lbl} htmlFor="gt-min" style={{ marginTop: 14 }}>
              Minutes it took (required)
            </label>
            <input
              id="gt-min"
              type="number"
              min={0}
              max={MAX_MINUTES}
              inputMode="numeric"
              placeholder="e.g. 25"
              value={minutes}
              onChange={(e) => setMinutes(e.target.value)}
            />
            <ChosenPhoto label="Before photo (required)" testId="done-before" file={doneBefore} onFile={(f) => pickDone(f, setDoneBefore)} blockIfLocked={blockIfLocked} />
            <ChosenPhoto label="After photo (required)" testId="done-after" file={doneAfter} onFile={(f) => pickDone(f, setDoneAfter)} blockIfLocked={blockIfLocked} />
            <div className={styles.hint}>The minutes, a before photo and an after photo are all required. The time on site is the minutes you type; the photos are only attached to the tag and don't set the time.</div>
            <button type="submit" className={`${styles.btn} ${styles.sec} ${styles.block}`} style={{ marginTop: 12 }} disabled={saving}>
              {saving ? "Saving..." : "Save completed job"}
            </button>
          </details>
        </Fragment>
      )}
    </form>
  );
}

/* ======================================================================
   Incident detail sheet
   ====================================================================== */

function PhotoFig({ label, name, onOpen }: { label: string; name: string | null; onOpen: () => void }) {
  const u = photoUrl(name);
  return (
    <figure>
      <figcaption>{label}</figcaption>
      {u ? (
        <button type="button" className={styles.photoBtn} onClick={onOpen} aria-label={`View the ${label} photo full size`} data-testid="photo-open">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={u} alt={`${label} photo`} loading="lazy" />
        </button>
      ) : (
        <div className={styles.ph}>No photo</div>
      )}
    </figure>
  );
}

export function PhotoButton({
  text,
  sub,
  go,
  disabled,
  locked,
  onBlocked,
  onPhoto,
}: {
  text: string;
  sub: string;
  go?: boolean;
  disabled: boolean;
  /** required details are missing: the camera does not open */
  locked?: boolean;
  onBlocked?: () => void;
  onPhoto: (f: File, at: number) => void;
}) {
  function chosen(e: ChangeEvent<HTMLInputElement>) {
    const f = e.target.files?.[0];
    e.target.value = "";
    if (!f) return;
    if (locked) return onBlocked?.();
    // the timer uses the moment the photo is handed over, whether it was just taken or picked from the phone
    onPhoto(f, Date.now());
  }
  const guard = (e: MouseEvent<HTMLInputElement>) => {
    if (locked) {
      e.preventDefault();
      onBlocked?.();
    }
  };
  return (
    <>
      <label className={`${styles.photobtn} ${go ? styles.go : ""} ${disabled ? styles.busy : ""} ${locked ? styles.locked : ""}`}>
        <input type="file" accept="image/*" capture="environment" data-testid={go ? "after-input" : "start-input"} onClick={guard} onChange={chosen} />
        {text}
        <small>{sub}</small>
      </label>
      <label className={`${styles.addBtn} ${disabled ? styles.busy : ""} ${locked ? styles.locked : ""}`}>
        <input type="file" accept="image/*" data-testid={go ? "after-library" : "start-library"} onClick={guard} onChange={chosen} />
        Or choose a photo from your phone
      </label>
    </>
  );
}

/** The photos beyond as reported / before / after: see them all, add several at once, add more any time, remove your own. */
function MorePhotos({
  inc,
  toast,
  onPhotos,
}: {
  inc: Incident;
  toast: Toast;
  onPhotos: (id: number, photos: IncidentPhoto[]) => void;
}) {
  const photos = inc.photos ?? [];
  const room = MAX_EXTRA_PHOTOS - photos.length;
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [removing, setRemoving] = useState<number | null>(null);
  const [viewer, setViewer] = useState<number | null>(null);

  async function add(files: File[]) {
    if (files.length === 0 || progress) return;
    if (inc.id < 0) return toast("This tag is still waiting to upload. Add photos once it has signal.");
    const take = files.slice(0, Math.max(0, room));
    if (take.length === 0) return toast(`This tag already has ${MAX_EXTRA_PHOTOS} extra photos (the most it can hold).`);
    let added = 0;
    let unreadable = 0;
    let stopped = "";
    setProgress({ done: 0, total: take.length });
    for (let i = 0; i < take.length; i++) {
      let blob: Blob;
      try {
        blob = await shrinkPhoto(take[i]);
      } catch {
        unreadable++; // this phone can't read that picture: skip it and carry on with the rest
        setProgress({ done: i + 1, total: take.length });
        continue;
      }
      try {
        const fd = new FormData();
        fd.set("photo", blob, "photo.jpg");
        const res = await apiJson<{ photos: IncidentPhoto[] }>(`/api/graffiti/incidents/${inc.id}/photos`, { method: "POST", body: fd });
        onPhotos(inc.id, res.photos);
        added++;
      } catch (e) {
        stopped = errMsg(e); // no signal or a server problem: stop here so nothing is silently lost
        break;
      }
      setProgress({ done: i + 1, total: take.length });
    }
    setProgress(null);
    const left = take.length - added - unreadable;
    const parts: string[] = [];
    if (stopped) parts.push(`Added ${added} of ${take.length}.`);
    else if (added) parts.push(added === 1 ? "Photo added." : `${added} photos added.`);
    if (unreadable) parts.push(`${unreadable} could not be read on this phone.`);
    if (stopped) parts.push(`${stopped} Choose the other ${left} again.`);
    if (files.length > take.length) parts.push(`Only room for ${take.length} more (${MAX_EXTRA_PHOTOS} per tag).`);
    toast(parts.join(" "));
  }

  async function remove(p: IncidentPhoto) {
    if (!window.confirm("Remove this photo? This cannot be undone.")) return;
    setRemoving(p.id);
    try {
      const res = await apiJson<{ photos: IncidentPhoto[] }>(`/api/graffiti/incidents/${inc.id}/photos/${p.id}`, { method: "DELETE" });
      onPhotos(inc.id, res.photos);
      toast("Photo removed");
    } catch (e) {
      toast(errMsg(e));
    } finally {
      setRemoving(null);
    }
  }

  // the photos the viewer pages through (tags whose file is missing are left out)
  const shots = photos.flatMap((p) => {
    const url = photoUrl(p.name);
    return url ? [{ id: p.id, url, label: `${p.by ?? "Crew"} · ${fmtDate(p.at)} ${fmtTime(p.at)}` }] : [];
  });

  const busy = progress !== null;
  const pick = (e: ChangeEvent<HTMLInputElement>) => {
    const files = filesOf(e.target);
    e.target.value = "";
    void add(files);
  };
  return (
    <div className={styles.morePhotos} data-testid="more-photos">
      <span className={styles.lbl}>More photos{photos.length ? ` (${photos.length})` : ""}</span>
      {photos.length > 0 && (
        <div className={styles.photoGrid}>
          {photos.map((p) => {
            const u = photoUrl(p.name);
            return (
              <figure key={p.id} data-testid="more-photo">
                {u && (
                  <button type="button" className={styles.photoBtn} onClick={() => setViewer(shots.findIndex((x) => x.id === p.id))} aria-label="View this photo full size" data-testid="photo-open">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={u} alt={`Extra photo by ${p.by ?? "crew"}`} loading="lazy" />
                  </button>
                )}
                <button type="button" className={styles.photoX} aria-label="Remove this photo" data-testid="remove-photo" disabled={removing === p.id} onClick={() => void remove(p)}>
                  ×
                </button>
                <figcaption>{`${p.by ?? "Crew"} · ${fmtDate(p.at)} ${fmtTime(p.at)}`}</figcaption>
              </figure>
            );
          })}
        </div>
      )}
      {room > 0 ? (
        <div className={styles.row} style={{ marginTop: photos.length ? 10 : 4 }}>
          <label className={`${styles.addBtn} ${busy ? styles.busy : ""}`}>
            <input type="file" accept="image/*" capture="environment" data-testid="add-photo-camera" disabled={busy} onChange={pick} />
            Take photo
          </label>
          <label className={`${styles.addBtn} ${busy ? styles.busy : ""}`}>
            <input type="file" accept="image/*" multiple data-testid="add-photos" disabled={busy} onChange={pick} />
            Choose photos
          </label>
        </div>
      ) : (
        <div className={styles.hint}>This tag has the most extra photos it can hold ({MAX_EXTRA_PHOTOS}).</div>
      )}
      {progress && (
        <div className={styles.hint} role="status" data-testid="photo-progress">
          Uploading {Math.min(progress.done + 1, progress.total)} of {progress.total}…
        </div>
      )}
      {viewer !== null && shots[viewer] && <PhotoViewer photos={shots} index={viewer} onIndex={setViewer} onClose={() => setViewer(null)} />}
    </div>
  );
}

function IncidentSheet({
  inc,
  toast,
  onClose,
  onSaved,
  onPhotos,
  onDeleted,
  manager,
}: {
  inc: Incident;
  toast: Toast;
  onClose: () => void;
  onSaved: (inc: Incident) => void;
  onPhotos: (id: number, photos: IncidentPhoto[]) => void;
  onDeleted: (id: number) => void;
  /** The owner or a Manager: may delete finished tags (the server checks this again). */
  manager: boolean;
}) {
  const { back, panel, close, dismiss } = useSwipeClose(onClose, { confirmEdits: true });
  const [addr, setAddr] = useState(inc.address ?? "");
  const [notes, setNotes] = useState(inc.notes ?? "");
  const [mins, setMins] = useState(inc.duration_min != null ? String(inc.duration_min) : "");
  const [gtype, setGtype] = useState<GraffitiType>(inc.gtype);
  const [gtypeOther, setGtypeOther] = useState(inc.gtype_other ?? "");
  const [surface, setSurface] = useState(inc.surface ?? "");
  const [chemical, setChemical] = useState(inc.chemical ?? "");
  const [cbOn, setCbOn] = useState(!!inc.chem_billback);
  const [cbKind, setCbKind] = useState<ChemBillback | "">(inc.chem_billback ?? "");
  const [cbGal, setCbGal] = useState(inc.chem_gallons != null ? String(inc.chem_gallons) : "1");
  const [busy, setBusy] = useState(false);
  const [showErr, setShowErr] = useState(false);
  // the photo viewer: pages through the As reported / Before / After photos that exist
  const [viewer, setViewer] = useState<number | null>(null);
  const shots: ViewerPhoto[] = [
    { label: "As reported", url: photoUrl(inc.report_photo) },
    { label: "Before", url: photoUrl(inc.before_photo) },
    { label: "After", url: photoUrl(inc.after_photo) },
  ].flatMap((x) => (x.url ? [{ label: x.label, url: x.url }] : []));
  const openShot = (label: string) => {
    const i = shots.findIndex((x) => x.label === label);
    if (i >= 0) setViewer(i);
  };
  // starting or finishing needs all three details (what the crew typed here counts)
  const lacking = [...missingDetails({ surface, chemical }, true), ...(cbOn && !cbKind ? [BILLBACK_LACKING] : [])];
  const locked = lacking.length > 0;
  function blocked(): boolean {
    if (!locked) return false;
    setShowErr(true);
    toast(detailsMessage(lacking));
    return true;
  }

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

  async function save(extra: Record<string, string> = {}, photo?: File, message = "Updated") {
    if (busy) return;
    const canQueue = Object.keys(extra).every((k) => k === "act" || k === "photo_at" || k === "photo_kind");
    if (inc.id < 0 && !canQueue) return toast("This tag is still waiting to upload. Do that once it has signal.");
    if (cbOn && !cbKind) {
      setShowErr(true);
      return toast("Pick SSR or Bare Brick for the chemical bill back, or turn it off.");
    }
    setBusy(true);
    try {
      const fd = new FormData();
      fd.set("address", addr);
      fd.set("gtype", gtype);
      fd.set("gtype_other", gtypeOther);
      fd.set("surface", surface);
      fd.set("chemical", chemical);
      fd.set("chem_billback", cbOn ? cbKind : "");
      fd.set("chem_gallons", cbGal);
      fd.set("notes", notes);
      fd.set("duration_min", mins);
      for (const [k, v] of Object.entries(extra)) fd.set(k, v);
      if (photo) fd.set("photo", await shrinkPhoto(photo), "photo.jpg");
      let incident: Incident;
      try {
        if (inc.id < 0) throw Object.assign(new Error("not uploaded yet"), { name: "NoConnection" });
        incident = (await apiJson<{ incident: Incident }>(`/api/graffiti/incidents/${inc.id}`, { method: "PATCH", body: fd })).incident;
      } catch (e) {
        if (!(canQueue && isNoConnection(e))) throw e;
        // no signal (or the tag itself is still on the phone): keep the save and show it as done
        incident = offlineEdit(inc, extra, { address: addr, gtype, gtype_other: gtypeOther, surface, chemical, notes, mins });
        await queue({ kind: "graffiti", url: `/api/graffiti/incidents/${inc.id}`, method: "PATCH", fd, targetId: inc.id, preview: incident, label: `Graffiti ${extra.act ?? "edit"} · ${incident.address || "tag"}` });
        message = `${message}. Saved on this phone; it uploads when you get signal.`;
      }
      onSaved(incident);
      toast(message);
      close();
    } catch (e) {
      toast(errMsg(e));
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (inc.id < 0) return toast("This tag is still waiting to upload. Delete it once it has signal.");
    if (!window.confirm("Delete this tag? It disappears from the tracker, the map and the invoice. Isaac can bring it back if it was a mistake.")) return;
    setBusy(true);
    try {
      await apiJson<{ ok: true }>(`/api/graffiti/incidents/${inc.id}`, { method: "DELETE" });
      onDeleted(inc.id);
      toast("Deleted");
      close();
    } catch (e) {
      toast(errMsg(e));
      setBusy(false);
    }
  }

  const meta =
    `${typeName(inc.gtype, inc.gtype_other)} · reported ${fmtDate(inc.reported_at)}` +
    (inc.started_at ? ` · started ${fmtTime(inc.started_at)}` : "") +
    (inc.finished_at ? ` · finished ${fmtTime(inc.finished_at)}` : "");

  return (
    <div
      ref={back}
      className={styles.overlay}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) dismiss();
      }}
    >
      <div ref={panel} className={styles.sheet} role="dialog" aria-modal="true" aria-label="Incident details">
        <SheetTop onClose={dismiss} />
        <span className={`${styles.badge} ${BADGE[inc.status]}`}>{STATUS_LABEL[inc.status]}</span>
        {inc.urgent && inc.status !== "removed" && <span className={`${styles.badge} ${styles.bUrgent}`} style={{ marginLeft: 6 }}>Urgent</span>}
        <h2>{inc.address || `${inc.lat.toFixed(5)}, ${inc.lng.toFixed(5)}`}</h2>
        <div className={styles.small}>{meta}</div>
        {(inc.reported_by_name || inc.claimed_by_name || inc.removed_by_name) && (
          <div className={styles.small} data-testid="sheet-people">
            {[
              inc.reported_by_name ? `Reported by ${inc.reported_by_name}` : "",
              inc.status === "removed" && inc.removed_by_name
                ? `Removed by ${inc.removed_by_name}`
                : inc.claimed_by_name
                  ? `Taken by ${inc.claimed_by_me ? "you" : inc.claimed_by_name}`
                  : "",
            ]
              .filter(Boolean)
              .join(" · ")}
          </div>
        )}
        {inc.description && <p>{inc.description}</p>}

        {inc.status === "in_progress" && inc.started_at && <Elapsed start={inc.started_at} className={styles.bigtimer} />}
        {inc.status === "removed" && inc.duration_min != null && (
          <div className={`${styles.bigtimer} ${styles.done}`}>{fmtDur(inc.duration_min)}</div>
        )}

        <div className={styles.photos}>
          {inc.report_photo && <PhotoFig label="As reported" name={inc.report_photo} onOpen={() => openShot("As reported")} />}
          <PhotoFig label="Before" name={inc.before_photo} onOpen={() => openShot("Before")} />
          <PhotoFig label="After" name={inc.after_photo} onOpen={() => openShot("After")} />
        </div>
        {viewer !== null && shots[viewer] && <PhotoViewer photos={shots} index={viewer} onIndex={setViewer} onClose={() => setViewer(null)} />}

        <MorePhotos inc={inc} toast={toast} onPhotos={onPhotos} />

        {(inc.status === "reported" || inc.status === "scheduled") && (
          <div className={styles.claimBox} data-testid="claim-box">
            {!inc.claimed_by_name ? (
              <button type="button" className={`${styles.btn} ${styles.block}`} disabled={busy} data-testid="claim-btn" onClick={() => save({ claim: "me" }, undefined, "You took this one")}>
                I'll take this
              </button>
            ) : inc.claimed_by_me ? (
              <button type="button" className={`${styles.btn} ${styles.sec} ${styles.block}`} disabled={busy} data-testid="release-btn" onClick={() => save({ claim: "release" }, undefined, "Given back")}>
                You took this one. Give it back
              </button>
            ) : (
              <button type="button" className={`${styles.btn} ${styles.sec} ${styles.block}`} disabled={busy} data-testid="takeover-btn" onClick={() => save({ claim: "me" }, undefined, "You took this one")}>
                {inc.claimed_by_name} took this. Take over
              </button>
            )}
            {inc.urgent && (
              // the Urgent option is gone; this only lets an old urgent flag be cleared
              <button type="button" className={styles.linkbtn} disabled={busy} data-testid="urgent-btn" onClick={() => save({ urgent: "0" }, undefined, "Urgent flag removed")}>
                Remove urgent flag
              </button>
            )}
            {!inc.report_photo && !inc.before_photo && (
              <>
                <span className={styles.lbl}>Add a photo of the tag</span>
                <input
                  type="file"
                  accept="image/*"
                  capture="environment"
                  data-testid="add-report-photo"
                  disabled={busy}
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    e.target.value = "";
                    if (f) void save({ photo_kind: "report" }, f, "Photo added");
                  }}
                />
              </>
            )}
          </div>
        )}

        {inc.status === "in_progress" && (
          <div>
            <PhotoButton
              go
              disabled={busy}
              text="Take after photo"
              sub={locked ? "Fill in the details below first" : "Finishes the job and stops the timer"}
              locked={locked}
              onBlocked={blocked}
              onPhoto={(f, at) => save({ act: "finish", photo_at: String(at) }, f, "Job finished")}
            />
            <div style={{ textAlign: "center" }}>
              <button type="button" className={styles.linkbtn} disabled={busy} onClick={() => !blocked() && save({ act: "finish" }, undefined, "Job finished")}>
                Finish without a photo
              </button>
            </div>
          </div>
        )}
        {inc.status !== "in_progress" && inc.status !== "removed" && (
          <div>
            <PhotoButton
              disabled={busy}
              text="Take before photo"
              sub={locked ? "Fill in the details below first" : "Starts the timer"}
              locked={locked}
              onBlocked={blocked}
              onPhoto={(f, at) => save({ act: "start", photo_at: String(at) }, f, "Timer started")}
            />
            <div style={{ textAlign: "center" }}>
              <button type="button" className={styles.linkbtn} disabled={busy} onClick={() => !blocked() && save({ act: "start" }, undefined, "Timer started")}>
                Start timer without a photo
              </button>
            </div>
          </div>
        )}
        {inc.status === "removed" && (
          <>
            <span className={styles.lbl}>Replace after photo</span>
            <input
              type="file"
              accept="image/*"
              capture="environment"
              data-testid="replace-after"
              disabled={busy}
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = "";
                if (f) void save({ photo_kind: "after" }, f, "Photo replaced");
              }}
            />
            <span className={styles.lbl}>...or choose one from your phone</span>
            <input
              type="file"
              accept="image/*"
              data-testid="replace-after-library"
              disabled={busy}
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = "";
                if (f) void save({ photo_kind: "after" }, f, "Photo replaced");
              }}
            />
          </>
        )}

        <span className={styles.lbl}>Status</span>
        <div className={styles.seg}>
          {GRAFFITI_STATUSES.map((s) => (
            <button key={s} type="button" disabled={busy} className={`${styles.btn} ${styles.sec} ${inc.status === s ? styles.cur : ""}`}
              onClick={() => {
                if (s === inc.status) return;
                // a finished job is only reopened on purpose (a mis-tap here used to re-time the job)
                if (
                  inc.status === "removed" &&
                  !window.confirm(
                    s === "in_progress"
                      ? "This job is finished. Reopen it as In progress? Its recorded time stays as it is unless you take a new after photo."
                      : `This job is finished. Move it back to ${STATUS_LABEL[s]}? This clears its start and finish times.`,
                  )
                )
                  return;
                void save({ status: s });
              }}
            >
              {STATUS_LABEL[s]}
            </button>
          ))}
        </div>

        <label className={styles.lbl} htmlFor="gs-min">
          Time on site (minutes)
        </label>
        <input
          id="gs-min"
          type="number"
          min={0}
          max={MAX_MINUTES}
          inputMode="numeric"
          placeholder={inc.status === "in_progress" ? "auto from the photos" : "minutes"}
          value={mins}
          onChange={(e) => setMins(e.target.value)}
        />
        <div className={styles.hint}>Set automatically from the before and after photo times. Type a number to override.</div>

        <label className={styles.lbl} htmlFor="gs-addr">
          Location / intersection
        </label>
        <input id="gs-addr" type="text" maxLength={255} placeholder="Street / intersection" value={addr} onChange={(e) => setAddr(e.target.value)} />

        <label className={styles.lbl} htmlFor="gs-type">
          Type of tag
        </label>
        <select id="gs-type" value={gtype} onChange={(e) => setGtype(e.target.value as GraffitiType)}>
          {ALL_TYPES.filter((t) => isPickType(t) || t === inc.gtype).map((t) => (
            <option key={t} value={t}>
              {TYPE_NAMES[t]}
            </option>
          ))}
        </select>
        {gtype === "other" && (
          <input
            id="gs-type-other"
            type="text"
            aria-label="Type of tag: describe"
            placeholder="What kind of tag? (optional)"
            maxLength={60}
            value={gtypeOther}
            onChange={(e) => setGtypeOther(e.target.value)}
          />
        )}

        <PickField id="gs-surface" label="What it's on" options={SURFACE_OPTIONS} value={surface} onChange={setSurface} required={inc.status !== "removed"} invalid={showErr && !surface.trim()} />
        <ChoiceBoxes id="gs-chem" label="Chemical used" options={CHEMICAL_OPTIONS} value={chemical} onChange={setChemical} required={inc.status !== "removed"} invalid={showErr && !chemical.trim()} />
        <ChemBillbackField id="gs-billback" on={cbOn} setOn={setCbOn} kind={cbKind} setKind={setCbKind} gallons={cbGal} setGallons={setCbGal} invalid={showErr && cbOn && !cbKind} />

        <label className={styles.lbl} htmlFor="gs-notes">
          Notes
        </label>
        <textarea id="gs-notes" maxLength={2000} placeholder="Crew notes, product used, follow-up needed..." value={notes} onChange={(e) => setNotes(e.target.value)} />

        <div className={styles.row} style={{ marginTop: 16 }}>
          <button type="button" className={styles.btn} disabled={busy} onClick={() => save()}>
            Save changes
          </button>
          <button type="button" className={`${styles.btn} ${styles.sec}`} onClick={dismiss}>
            Close
          </button>
        </div>
        <p>
          <a
            href={`https://www.google.com/maps/dir/?api=1&destination=${inc.lat},${inc.lng}`}
            target="_blank"
            rel="noopener noreferrer"
            style={{ color: "var(--accent)" }}
          >
            Navigate here
          </a>
        </p>
        {canDeleteTag(inc, { owner: false, manager, mine: inc.mine === true }) ? (
          <button type="button" className={`${styles.btn} ${styles.danger} ${styles.block}`} disabled={busy} onClick={remove}>
            Delete incident
          </button>
        ) : (
          <p className={styles.hint}>This tag is finished work, so only a manager or whoever logged it can delete it.</p>
        )}
      </div>
    </div>
  );
}

// ---------- Offline copies (what the phone shows until the real record uploads) ----------

type OfflineFields = { address: string; gtype: string; gtypeOther: string; description: string; surface: string; chemical: string };

function offlineIncident(
  id: number,
  mode: "start" | "report" | "done",
  pk: { lat: number; lng: number },
  f: OfflineFields,
  atMs: number,
  minutes: number | null = null,
): Incident {
  const at = new Date(atMs).toISOString();
  return {
    id,
    status: mode === "start" ? "in_progress" : mode === "done" ? "removed" : "reported",
    lat: pk.lat,
    lng: pk.lng,
    address: f.address || null,
    gtype: f.gtype as Incident["gtype"],
    gtype_other: f.gtypeOther || null,
    description: f.description || null,
    notes: null,
    before_photo: null,
    after_photo: null,
    reported_at: at,
    scheduled_for: null,
    started_at: mode === "start" ? at : null,
    finished_at: mode === "done" ? at : null,
    removed_at: mode === "done" ? at : null,
    duration_min: mode === "done" ? minutes : null,
    report_photo: null,
    reported_by_name: null,
    urgent: false,
    claimed_by_name: null,
    claimed_by_me: mode === "start",
    mine: true,
    surface: f.surface || null,
    chemical: f.chemical || null,
    removed_by_name: null,
    photos: [],
  };
}

function offlineEdit(
  inc: Incident,
  extra: Record<string, string>,
  f: { address: string; gtype: string; gtype_other: string; surface: string; chemical: string; notes: string; mins: string },
): Incident {
  const next: Incident = {
    ...inc,
    address: f.address || null,
    gtype: f.gtype as Incident["gtype"],
    gtype_other: f.gtype_other || null,
    surface: f.surface || null,
    chemical: f.chemical || null,
    notes: f.notes || null,
    duration_min: /^\d+$/.test(f.mins.trim()) ? Number(f.mins.trim()) : inc.duration_min,
  };
  const atMs = Number(extra.photo_at) || Date.now();
  const at = new Date(atMs).toISOString();
  if (extra.act === "start") return { ...next, status: "in_progress", started_at: inc.started_at ?? at, claimed_by_me: true };
  if (extra.act === "finish") {
    const start = inc.started_at ? Date.parse(inc.started_at) : NaN;
    return {
      ...next,
      status: "removed",
      finished_at: at,
      removed_at: at,
      duration_min: Number.isFinite(start) ? Math.max(1, Math.round((atMs - start) / 60_000)) : next.duration_min,
    };
  }
  return next;
}
