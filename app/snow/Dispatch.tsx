"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import g from "../graffiti/graffiti.module.css";
import s from "./snow.module.css";
import { LeafletNS, SAT_ATTRIBUTION, SAT_PLACES_URL, SAT_STREETS_URL, SAT_TILE_URL, apiJson, geocodeAddress, loadLeaflet, shrinkPhoto, snowPhotoUrl } from "../graffiti/clientUtil";
import { fmtDistance, metersBetween } from "@/lib/snow";
import {
  Crew,
  DispatchLocation,
  DispatchRoute,
  DispatchStatus,
  DEFAULT_PLOW_WIDTH,
  LocationPhoto,
  MAX_PHOTOS_PER_LOCATION,
  PLOW_COLORS,
  PLOW_OPACITY,
  PLOW_WIDTHS,
  PlanFeature,
  PlanGeojson,
  Progress,
  RouteAssignee,
  SNOW_TYPES,
  SNOW_TYPE_LABEL,
  STATUS_LABEL,
  SnowType,
  fmtDuration,
  isActiveForType,
  progressOf,
  sortByPosition,
  sortForCrew,
  spotElapsedMs,
  totalDoneMs,
} from "@/lib/snowDispatch";

const errMsg = (e: unknown) => (e instanceof Error ? e.message : "Something went wrong.");

/** Re-renders every 30s while enabled, so live "in progress" timers tick up. */
function useNow(enabled: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(id);
  }, [enabled]);
  return now;
}

/** Clock time like "2:14 PM". */
function clockTime(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  return Number.isFinite(d.getTime()) ? d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : "";
}

/** A small ⏱ chip: live elapsed while in progress, final worked time once done. */
function TimeChip({ loc, now }: { loc: DispatchLocation; now: number }) {
  const ms = spotElapsedMs(loc, now);
  if (ms === null) return null;
  const label = fmtDuration(ms);
  if (!label) return null;
  const live = loc.status === "in_progress";
  return (
    <span className={`${s.timeChip} ${live ? s.timeLive : s.timeDone}`} title={live ? "Time since Start (still going)" : "Time from Start to Done"} data-testid="dispatch-time">
      ⏱ {label}
      {live ? "…" : ""}
    </span>
  );
}

// Snow dispatch: assign plow locations to crew and track what's done. Lives in the Snow tab.
// Crew see "My snow list" — their spots, tap Start / Done, open the map. The owner sees the whole board:
// every route with its progress, who has how many, and the controls to import locations and assign them.

type Here = { lat: number; lng: number; acc: number } | null;
type Board = { routes: DispatchRoute[]; locations: DispatchLocation[]; crew: Crew[]; owner: boolean; canManage: boolean; canSetStorm?: boolean; snowType?: SnowType };

const statusClass: Record<DispatchStatus, string> = { todo: s.stTodo, in_progress: s.stProg, done: s.stDone };

/** A tappable directions link for a spot: its pin when it has one, otherwise the typed address. */
function mapsLink(loc: { address: string | null; lat: number | null; lng: number | null }): string {
  const q = loc.lat !== null && loc.lng !== null ? `${loc.lat},${loc.lng}` : loc.address ?? "";
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(q)}`;
}

export default function Dispatch({
  isOwner,
  here,
  active = true,
}: {
  isOwner: boolean;
  here: Here;
  active?: boolean;
}) {
  const [board, setBoard] = useState<Board | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [view, setView] = useState<"assign" | "work" | "manage" | "status">("assign");
  const [resetting, setResetting] = useState(false);
  const [masterOpen, setMasterOpen] = useState(false);
  const [crewTab, setCrewTab] = useState<"work" | "status">("work");
  const [toast, setToast] = useState<string | null>(null);
  const loadedOnce = useRef(false);

  const say = useCallback((m: string) => {
    setToast(m);
    window.setTimeout(() => setToast((t) => (t === m ? null : t)), 3200);
  }, []);

  const load = useCallback(async () => {
    try {
      const b = await apiJson<Board>("/api/snow/dispatch");
      setBoard(b);
      setErr(null);
    } catch (e) {
      setErr(errMsg(e));
    }
  }, []);

  // Load when the tab opens, then keep the board fresh: poll every 15s while it's on screen and refresh the
  // moment the phone comes back to the foreground. Without this the board shows whatever it loaded once, so a
  // crew member's Start/Done wouldn't appear on the owner's screen (or another crew phone) until a full reload.
  useEffect(() => {
    if (!active) return;
    let alive = true;
    const refresh = () => {
      if (alive && (typeof document === "undefined" || document.visibilityState !== "hidden")) void load();
    };
    if (!loadedOnce.current) {
      loadedOnce.current = true;
      void load();
    } else {
      refresh();
    }
    const iv = window.setInterval(refresh, 15000);
    const onVis = () => document.visibilityState === "visible" && refresh();
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", onVis);
    return () => {
      alive = false;
      window.clearInterval(iv);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [active, load]);

  // the owner can collapse the board; crew always see their list
  const owner = board?.owner ?? isOwner;
  const locById = useMemo(() => new Map((board?.locations ?? []).map((l) => [l.id, l])), [board]);
  const now = useNow(active);

  function patchLocation(next: DispatchLocation) {
    setBoard((b) => (b ? { ...b, locations: b.locations.map((l) => (l.id === next.id ? next : l)) } : b));
  }

  async function resetAll() {
    if (typeof window !== "undefined" && !window.confirm("Reset every spot back to “to do” for a fresh storm? Who started and finished each spot is saved in the plow log first.")) return;
    setResetting(true);
    try {
      const { reset } = await apiJson<{ reset: number }>(`/api/snow/dispatch/reset`, { method: "POST" });
      await load();
      say(reset ? `Board reset — ${reset} spot${reset === 1 ? "" : "s"} back to to-do.` : "Board was already clear.");
    } catch (e) {
      say(errMsg(e));
    } finally {
      setResetting(false);
    }
  }

  async function setDay(t: SnowType) {
    try {
      await apiJson(`/api/snow/dispatch/conditions`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ snow_type: t }) });
      say(`Today's snow set to ${SNOW_TYPE_LABEL[t].toLowerCase()}. Crews now see the ${SNOW_TYPE_LABEL[t].toLowerCase()} plow plans.`);
      await load(); // refetch so each spot shows the plan for the new snow type
    } catch (e) {
      say(errMsg(e));
    }
  }

  if (err) {
    // Don't put an error in front of the crew (e.g. before the owner runs the migration) — they still have
    // the normal route viewer below. Only the owner, who can fix it, sees the message.
    if (!isOwner) return null;
    return (
      <div className={`${s.status} ${s.err}`} data-testid="dispatch-error">
        {err}{" "}
        <button type="button" className={g.linkbtn} onClick={() => void load()}>
          Try again
        </button>
      </div>
    );
  }
  if (!board) return isOwner ? <p className={g.empty}>Loading the snow list…</p> : null;

  if (!owner) {
    // Crew always see which storm type is in effect (so they know which plow plan applies). If the owner
    // gave this person the "set storm type" switch, they get the picker too; otherwise it's read-only.
    // Either way they don't get the reset or setup controls — those stay with the owner.
    const storm = board.snowType ?? "light";
    return (
      <div className={s.section} data-testid="dispatch-board">
        <div className={s.dayRow}>
          <span className={s.dayLabel}>Today&rsquo;s snow</span>
          {board.canSetStorm ? (
            <span className={s.viewToggle} role="group" aria-label="Today's snow type">
              {SNOW_TYPES.map((t) => (
                <button key={t} type="button" className={storm === t ? s.viewOn : ""} aria-pressed={storm === t} onClick={() => void setDay(t)} data-testid={`crew-day-${t}`}>
                  {SNOW_TYPE_LABEL[t]}
                </button>
              ))}
            </span>
          ) : (
            <span className={s.dayStatic} data-testid="crew-storm-type">
              {SNOW_TYPE_LABEL[storm]}
            </span>
          )}
        </div>
        <span className={s.viewToggle} role="group" aria-label="View">
          <button type="button" className={crewTab === "work" ? s.viewOn : ""} aria-pressed={crewTab === "work"} onClick={() => setCrewTab("work")} data-testid="crew-tab-work">
            My work
          </button>
          <button type="button" className={crewTab === "status" ? s.viewOn : ""} aria-pressed={crewTab === "status"} onClick={() => setCrewTab("status")} data-testid="crew-tab-status">
            Everyone&rsquo;s status
          </button>
        </span>
        {crewTab === "status" ? <StatusView active={active} /> : <CrewList board={board} here={here} now={now} onPatch={patchLocation} say={say} toast={toast} onRefresh={load} />}
      </div>
    );
  }

  return (
    <div className={s.section} data-testid="dispatch-board">
      <div className={s.sectionHead}>
        <h3>Dispatch board</h3>
        <span className={s.headActions}>
          <span className={s.viewToggle} role="group" aria-label="View">
            <button type="button" className={view === "assign" ? s.viewOn : ""} aria-pressed={view === "assign"} onClick={() => setView("assign")} data-testid="dispatch-view-assign">
              Assign
            </button>
            <button type="button" className={view === "work" ? s.viewOn : ""} aria-pressed={view === "work"} onClick={() => setView("work")} data-testid="dispatch-view-work">
              Work
            </button>
            <button type="button" className={view === "manage" ? s.viewOn : ""} aria-pressed={view === "manage"} onClick={() => setView("manage")} data-testid="dispatch-view-manage">
              Manage
            </button>
            <button type="button" className={view === "status" ? s.viewOn : ""} aria-pressed={view === "status"} onClick={() => setView("status")} data-testid="dispatch-view-status">
              Status
            </button>
          </span>
          <button type="button" className={g.linkbtn} onClick={() => setMasterOpen(true)} data-testid="dispatch-master-open">
            🗺 Master map
          </button>
          <a className={g.linkbtn} href="/api/snow/dispatch/log?format=csv" download data-testid="dispatch-log-download">
            📋 Plow log
          </a>
          <button type="button" className={g.linkbtn} onClick={() => void load()} data-testid="dispatch-refresh">
            Refresh
          </button>
        </span>
      </div>

      <div className={s.dayRow}>
        <span className={s.dayLabel}>Today&rsquo;s snow</span>
        <span className={s.viewToggle} role="group" aria-label="Today's snow type">
          {SNOW_TYPES.map((t) => (
            <button key={t} type="button" className={(board.snowType ?? "light") === t ? s.viewOn : ""} aria-pressed={(board.snowType ?? "light") === t} onClick={() => void setDay(t)} data-testid={`dispatch-day-${t}`}>
              {SNOW_TYPE_LABEL[t]}
            </button>
          ))}
        </span>
        <button type="button" className={`${g.btn} ${g.sec} ${s.resetAllBtn}`} disabled={resetting} onClick={() => void resetAll()} data-testid="dispatch-reset-all">
          {resetting ? "Resetting…" : "↺ Reset all spots"}
        </button>
      </div>

      {view === "status" ? (
        <StatusView active={active} />
      ) : view === "work" ? (
        <CrewList board={board} here={here} now={now} onPatch={patchLocation} say={say} toast={toast} onRefresh={load} heading="Work the routes" showAssignee emptyNote />
      ) : view === "manage" ? (
        <>
          <p className={s.progSub}>Set up routes and spots. A spot can live on several routes — they share one map and photos, with a separate status on each.</p>
          <NewSpotForm board={board} onReload={load} say={say} />
          <SpotsCatalog board={board} onReload={load} say={say} />
          <OwnerBoard board={board} here={here} now={now} onReload={load} onPatch={patchLocation} say={say} locById={locById} />
        </>
      ) : (
        <>
          <BoardSummary board={board} />
          <AssignView board={board} onPatch={patchLocation} onReload={load} say={say} />
        </>
      )}
      {toast && (
        <div className={g.toast} role="status">
          {toast}
        </div>
      )}
      {masterOpen && <MasterMapModal board={board} here={here} onClose={() => setMasterOpen(false)} />}
    </div>
  );
}

function fmtTo(here: Here, l: DispatchLocation): string {
  if (!here || l.lat === null || l.lng === null) return "";
  return fmtDistance(metersBetween(here.lat, here.lng, l.lat, l.lng));
}

// ---------------- status: where everyone is ----------------

type StatusRoute = { id: number; name: string; assignees: RouteAssignee[]; todo: number; in_progress: number; done: number; total: number };
type StatusResp = { snowType: SnowType; routes: StatusRoute[]; me: string };

function StatusBar({ done, inProgress, total }: { done: number; inProgress: number; total: number }) {
  const d = total ? (done / total) * 100 : 0;
  const p = total ? (inProgress / total) * 100 : 0;
  return (
    <div className={s.sbar} aria-hidden="true">
      <span className={s.sbarDone} style={{ width: `${d}%` }} />
      <span className={s.sbarProg} style={{ width: `${p}%` }} />
    </div>
  );
}

/** The "where is everyone" page: every route (or person) with how far along they are. Any crew can see it. */
function StatusView({ active }: { active: boolean }) {
  const [data, setData] = useState<StatusResp | null>(null);
  const [mode, setMode] = useState<"route" | "person">("route");
  const [err, setErr] = useState("");
  useEffect(() => {
    if (!active) return;
    let cancel = false;
    const pull = async () => {
      try {
        const d = await apiJson<StatusResp>("/api/snow/dispatch/status");
        if (!cancel) {
          setData(d);
          setErr("");
        }
      } catch (e) {
        if (!cancel) setErr(errMsg(e));
      }
    };
    void pull();
    const id = setInterval(() => void pull(), 20_000); // keep it live while open
    return () => {
      cancel = true;
      clearInterval(id);
    };
  }, [active]);

  if (err) return <p className={s.formErr}>{err}</p>;
  if (!data) return <p className={s.progSub}>Loading…</p>;
  return (
    <div className={s.status}>
      <span className={s.viewToggle} role="group" aria-label="Group status by">
        <button type="button" className={mode === "route" ? s.viewOn : ""} aria-pressed={mode === "route"} onClick={() => setMode("route")} data-testid="status-by-route">
          By route
        </button>
        <button type="button" className={mode === "person" ? s.viewOn : ""} aria-pressed={mode === "person"} onClick={() => setMode("person")} data-testid="status-by-person">
          By person
        </button>
      </span>
      {mode === "route" ? <StatusByRoute routes={data.routes} /> : <StatusByPerson routes={data.routes} />}
    </div>
  );
}

function StatusByRoute({ routes }: { routes: StatusRoute[] }) {
  return (
    <div className={s.statusList}>
      {routes.map((r) => (
        <div key={r.id} className={s.statusRow} data-testid="status-route">
          <div className={s.statusHead}>
            <strong>{r.name}</strong>
            <span className={s.statusCount}>
              {r.done}/{r.total} done
            </span>
          </div>
          <StatusBar done={r.done} inProgress={r.in_progress} total={r.total} />
          <div className={s.statusMeta}>
            {r.assignees.length ? r.assignees.map((a) => (
              <span key={a.user_id} className={s.spotRouteChip}>
                {a.name ?? "crew"}
              </span>
            )) : (
              <span className={s.spotNoRoute}>no one assigned</span>
            )}
            <span className={s.statusNums}>
              {r.in_progress} in progress · {r.todo} left
            </span>
          </div>
        </div>
      ))}
      {routes.length === 0 && <p className={s.progSub}>No routes yet.</p>}
    </div>
  );
}

function StatusByPerson({ routes }: { routes: StatusRoute[] }) {
  const people = new Map<string, { name: string; routes: StatusRoute[] }>();
  const unassigned: StatusRoute[] = [];
  for (const r of routes) {
    if (r.assignees.length === 0) {
      if (r.total > 0) unassigned.push(r);
      continue;
    }
    for (const a of r.assignees) {
      const p = people.get(a.user_id) ?? people.set(a.user_id, { name: a.name ?? "crew", routes: [] }).get(a.user_id)!;
      p.routes.push(r);
    }
  }
  const rows = Array.from(people.values()).sort((a, b) => a.name.localeCompare(b.name));
  const sum = (rs: StatusRoute[], k: "done" | "in_progress" | "total") => rs.reduce((n, r) => n + r[k], 0);
  return (
    <div className={s.statusList}>
      {rows.map((p, i) => (
        <div key={i} className={s.statusRow} data-testid="status-person">
          <div className={s.statusHead}>
            <strong>{p.name}</strong>
            <span className={s.statusCount}>
              {sum(p.routes, "done")}/{sum(p.routes, "total")} done
            </span>
          </div>
          <StatusBar done={sum(p.routes, "done")} inProgress={sum(p.routes, "in_progress")} total={sum(p.routes, "total")} />
          <div className={s.statusMeta}>
            {p.routes.map((r) => (
              <span key={r.id} className={s.spotRouteChip}>
                {r.name} ({r.done}/{r.total})
              </span>
            ))}
          </div>
        </div>
      ))}
      {unassigned.length > 0 && (
        <div className={s.statusRow}>
          <div className={s.statusHead}>
            <strong>Unassigned routes</strong>
          </div>
          <div className={s.statusMeta}>
            {unassigned.map((r) => (
              <span key={r.id} className={s.spotNoRoute}>
                {r.name} ({r.done}/{r.total})
              </span>
            ))}
          </div>
        </div>
      )}
      {rows.length === 0 && unassigned.length === 0 && <p className={s.progSub}>No one is assigned to a route yet.</p>}
    </div>
  );
}

/** Owner: add one spot and pick which routes it goes on (multi-select). The spot's map is shared across them. */
function NewSpotForm({ board, onReload, say }: { board: Board; onReload: () => Promise<void>; say: (m: string) => void }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [address, setAddress] = useState("");
  const [routeIds, setRouteIds] = useState<number[]>([]);
  const [busy, setBusy] = useState(false);
  const toggle = (id: number) => setRouteIds((ids) => (ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id]));
  async function add() {
    if (!name.trim()) return;
    setBusy(true);
    try {
      const r = await apiJson<{ added: number }>("/api/snow/dispatch/places", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name, address, route_ids: routeIds }) });
      setName("");
      setAddress("");
      setRouteIds([]);
      setOpen(false);
      await onReload();
      say(r.added ? `Spot added to ${r.added} route${r.added === 1 ? "" : "s"}.` : "Spot added to your list.");
    } catch (e) {
      say(errMsg(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className={s.catalog}>
      <button type="button" className={s.catalogHead} onClick={() => setOpen((o) => !o)} aria-expanded={open} data-testid="dispatch-newspot-toggle">
        <span className={s.locCaret} aria-hidden="true">
          {open ? "▾" : "▸"}
        </span>
        + Add a spot
      </button>
      {open && (
        <div className={s.catalogBody}>
          <input className={s.spotName} maxLength={160} placeholder="Spot name (e.g. Warbler lot)" value={name} onChange={(e) => setName(e.target.value)} data-testid="dispatch-newspot-name" />
          <input className={s.spotName} maxLength={200} placeholder="Address (optional)" value={address} onChange={(e) => setAddress(e.target.value)} />
          <p className={s.progSub}>On which routes? A spot can be on several — they share one map.</p>
          <div className={s.routePick}>
            {board.routes.map((r) => (
              <label key={r.id} className={`${s.routeOpt} ${routeIds.includes(r.id) ? s.routeOptOn : ""}`}>
                <input type="checkbox" checked={routeIds.includes(r.id)} onChange={() => toggle(r.id)} />
                {r.name}
              </label>
            ))}
          </div>
          <button type="button" className={`${g.btn} ${g.block}`} disabled={busy || !name.trim()} onClick={() => void add()} data-testid="dispatch-newspot-add">
            {busy ? "Adding…" : routeIds.length ? `Add to ${routeIds.length} route${routeIds.length === 1 ? "" : "s"}` : "Add to list"}
          </button>
        </div>
      )}
    </div>
  );
}

/** Owner: assign a route to a group of people (toggle each crew member on/off). */
function RouteAssigneePicker({ route, crew, onReload, say }: { route: DispatchRoute; crew: Crew[]; onReload: () => Promise<void>; say: (m: string) => void }) {
  const [busy, setBusy] = useState(false);
  const current = new Set((route.assignees ?? []).map((a) => a.user_id));
  async function toggle(c: Crew) {
    const next = new Set(current);
    if (next.has(c.id)) next.delete(c.id);
    else next.add(c.id);
    const assignees = crew.filter((x) => next.has(x.id)).map((x) => ({ user_id: x.id, name: x.name }));
    setBusy(true);
    try {
      await apiJson(`/api/snow/dispatch/routes/${route.id}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ assignees }) });
      await onReload();
    } catch (e) {
      say(errMsg(e));
    } finally {
      setBusy(false);
    }
  }
  if (crew.length === 0) return null;
  return (
    <div className={s.assignRow}>
      <span className={g.lbl}>Route crew (everyone assigned to the whole route)</span>
      <div className={s.crewPick} data-testid="dispatch-route-crew">
        {crew.map((c) => (
          <button key={c.id} type="button" className={`${s.crewChip} ${current.has(c.id) ? s.crewChipOn : ""}`} aria-pressed={current.has(c.id)} disabled={busy} onClick={() => void toggle(c)}>
            {c.name}
          </button>
        ))}
      </div>
    </div>
  );
}

// ---------------- crew: my snow list ----------------

function CrewList({
  board,
  here,
  now,
  onPatch,
  say,
  toast,
  onRefresh,
  heading = "My snow list",
  showAssignee = false,
  emptyNote = false,
}: {
  board: Board;
  here: Here;
  now: number;
  onPatch: (l: DispatchLocation) => void;
  say: (m: string) => void;
  toast: string | null;
  onRefresh: () => void;
  heading?: string;
  showAssignee?: boolean;
  emptyNote?: boolean;
}) {
  const routeName = useMemo(() => new Map(board.routes.map((r) => [r.id, r.name])), [board.routes]);
  // Only spots plowed in today's storm (the owner's board carries every spot; the crew's is already filtered).
  const day = board.snowType ?? "light";
  const mine = board.locations.filter((l) => isActiveForType(l, day));
  const prog = progressOf(mine);

  // crew with nothing assigned: just show the normal route viewer. The owner's work view says so instead.
  if (mine.length === 0) return emptyNote ? <p className={g.empty}>No spots yet. Add them to a route on the Board.</p> : null;

  // group by route, each route's spots sorted (in progress, then to do, then done)
  const groups = sortByPosition(board.routes.filter((r) => mine.some((l) => l.route_id === r.id))).map((r) => ({
    route: r,
    locs: sortForCrew(mine.filter((l) => l.route_id === r.id)),
  }));

  return (
    <div className={s.section} data-testid="dispatch-mine">
      <div className={s.sectionHead}>
        <h3>{heading}</h3>
        <span className={s.headActions}>
          {board.snowType && <span className={s.dayBadge} data-testid="dispatch-day-badge">❄️ {SNOW_TYPE_LABEL[board.snowType]} snow</span>}
          <button type="button" className={g.linkbtn} onClick={onRefresh} data-testid="dispatch-refresh">
            Refresh
          </button>
          <span className={s.progNums} data-testid="dispatch-mine-prog">
            {prog.done}/{prog.total} done
          </span>
        </span>
      </div>
      <ProgressBar p={prog} />
      {groups.map(({ route, locs }) => (
        <div key={route.id} className={s.routeGroup}>
          <div className={s.routeGroupHead}>{route.name}</div>
          {locs.map((l) => (
            <LocationRow
              key={l.id}
              loc={l}
              dist={fmtTo(here, l)}
              now={now}
              routeLabel={routeName.get(l.route_id) ?? ""}
              onPatch={onPatch}
              say={say}
              showAssignee={showAssignee}
              dayType={board.snowType ?? "light"}
              here={here}
            />
          ))}
        </div>
      ))}
      {toast && (
        <div className={g.toast} role="status">
          {toast}
        </div>
      )}
    </div>
  );
}

/** One spot, collapsed to a row. The crew tap it (or Start) to see notes, the plow plan, and photos. */
function LocationRow({
  loc,
  dist,
  now,
  onPatch,
  say,
  showAssignee,
  dayType,
  here,
}: {
  loc: DispatchLocation;
  dist: string;
  now: number;
  routeLabel: string;
  onPatch: (l: DispatchLocation) => void;
  say: (m: string) => void;
  showAssignee: boolean;
  dayType: SnowType;
  here: Here;
}) {
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const [planOpen, setPlanOpen] = useState(false);
  const hasPlan = (loc.plan?.features?.length ?? 0) > 0;

  async function act(action: "start" | "finish" | "reopen") {
    setBusy(true);
    try {
      const { location } = await apiJson<{ location: DispatchLocation }>(`/api/snow/dispatch/locations/${loc.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action }),
      });
      onPatch(location);
      if (action === "start") setOpen(true); // starting reveals the map + notes
    } catch (e) {
      say(errMsg(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={`${s.locRow} ${loc.status === "done" ? s.locDone : ""}`} data-testid="dispatch-loc">
      <div
        className={s.locHeader}
        role="button"
        tabIndex={0}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            setOpen((v) => !v);
          }
        }}
        data-testid="dispatch-loc-toggle"
      >
        <span className={s.locCaret} aria-hidden="true">
          {open ? "▾" : "▸"}
        </span>
        <span className={`${s.stChip} ${statusClass[loc.status]}`}>{STATUS_LABEL[loc.status]}</span>
        <span className={s.locName}>{loc.name}</span>
        <span className={s.locMetaInline}>
          {showAssignee && loc.assigned_name && <span className={s.locWho}>{loc.assigned_name}</span>}
          <TimeChip loc={loc} now={now} />
          {dist && <span className={s.locDist}>{dist}</span>}
        </span>
        <span className={s.locQuick} onClick={(e) => e.stopPropagation()}>
          {loc.status === "todo" && (
            <button type="button" className={`${g.btn} ${g.sec}`} disabled={busy} onClick={() => void act("start")} data-testid="dispatch-start">
              Start
            </button>
          )}
          {loc.status === "in_progress" && (
            <button type="button" className={g.btn} disabled={busy} onClick={() => void act("finish")} data-testid="dispatch-done">
              Done
            </button>
          )}
          {loc.status === "done" && (
            <button type="button" className={`${g.btn} ${g.sec}`} disabled={busy} onClick={() => void act("reopen")} data-testid="dispatch-reopen">
              Reopen
            </button>
          )}
        </span>
      </div>

      {open && (
        <div className={s.locBody} data-testid="dispatch-loc-body">
          {loc.status === "in_progress" && loc.started_at && (
            <p className={s.locWho}>
              Started {clockTime(loc.started_at)}
              {loc.started_by_name ? ` by ${loc.started_by_name}` : ""} · {fmtDuration(spotElapsedMs(loc, now) ?? 0)} so far
            </p>
          )}
          {loc.status === "done" && loc.done_at && (
            <p className={s.locWho}>
              {loc.started_at ? `${clockTime(loc.started_at)} → ` : ""}
              {clockTime(loc.done_at)}
              {loc.done_by_name ? ` · done by ${loc.done_by_name}` : ""}
              {spotElapsedMs(loc, now) ? ` · took ${fmtDuration(spotElapsedMs(loc, now) ?? 0)}` : ""}
            </p>
          )}
          {loc.address && (
            <a className={s.locAddr} href={mapsLink(loc)} target="_blank" rel="noreferrer">
              📍 {loc.address}
            </a>
          )}
          {loc.notes ? <p className={s.locNotes}>{loc.notes}</p> : <p className={s.locNotes}>No notes for this spot.</p>}
          <PhotoThumbs photos={loc.photos} large />
          <div className={s.locBtns}>
            {hasPlan && (
              <button type="button" className={`${g.btn} ${s.planBtn}`} onClick={() => setPlanOpen(true)} data-testid="dispatch-plan-open">
                ❄️ Plow plan
              </button>
            )}
            {loc.status === "todo" && (
              <button type="button" className={g.btn} disabled={busy} onClick={() => void act("finish")} data-testid="dispatch-done-direct">
                Mark done
              </button>
            )}
          </div>
        </div>
      )}
      {planOpen && <PlowPlanModal loc={loc} canEdit={false} dayType={dayType} here={here} say={say} onClose={() => setPlanOpen(false)} onSaved={() => {}} />}
    </div>
  );
}

// ---------------- shared bits ----------------

function ProgressBar({ p }: { p: Progress }) {
  const pct = (n: number) => (p.total ? (n / p.total) * 100 : 0);
  return (
    <div className={s.bar} role="img" aria-label={`${p.done} done, ${p.in_progress} in progress, ${p.todo} to do`}>
      <span className={s.barDone} style={{ width: `${pct(p.done)}%` }} />
      <span className={s.barProg} style={{ width: `${pct(p.in_progress)}%` }} />
    </div>
  );
}

function BoardSummary({ board }: { board: Board }) {
  const prog = progressOf(board.locations);
  const unassigned = board.locations.filter((l) => !l.assigned_to).length;
  return (
    <div className={s.summary} data-testid="dispatch-summary">
      <div className={s.summaryTop}>
        <span className={s.progNums}>
          {prog.done}/{prog.total} done
        </span>
        <span className={s.progSub}>
          {prog.in_progress} in progress · {prog.todo} to do{unassigned ? ` · ${unassigned} unassigned` : ""}
        </span>
      </div>
      <ProgressBar p={prog} />
    </div>
  );
}

// ---------------- assign: who goes where ----------------

const JSON_H = { "Content-Type": "application/json" };

function AssignView({ board, onPatch, onReload, say }: { board: Board; onPatch: (l: DispatchLocation) => void; onReload: () => Promise<void>; say: (m: string) => void }) {
  const groups = sortByPosition(board.routes).map((r) => ({ route: r, locs: sortByPosition(board.locations.filter((l) => l.route_id === r.id)) }));
  if (groups.length === 0) return <p className={g.empty}>No routes yet. Add them under the Manage tab.</p>;
  return (
    <div className={s.assignWrap} data-testid="dispatch-assign">
      {groups.map(({ route, locs }) => (
        <AssignRouteBlock key={route.id} route={route} locs={locs} crew={board.crew} onPatch={onPatch} onReload={onReload} say={say} />
      ))}
    </div>
  );
}

function AssignRouteBlock({
  route,
  locs,
  crew,
  onPatch,
  onReload,
  say,
}: {
  route: DispatchRoute;
  locs: DispatchLocation[];
  crew: Crew[];
  onPatch: (l: DispatchLocation) => void;
  onReload: () => Promise<void>;
  say: (m: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const prog = progressOf(locs);

  async function assignAll(crewId: string) {
    setBusy(true);
    try {
      const c = crew.find((x) => x.id === crewId) ?? null;
      await apiJson(`/api/snow/dispatch/routes/${route.id}`, { method: "PUT", headers: JSON_H, body: JSON.stringify({ assign: crewId || null, assign_name: c?.name ?? null }) });
      await onReload();
      say(crewId ? `${route.name} given to ${c?.name ?? "crew"}.` : `${route.name} unassigned.`);
    } catch (e) {
      say(errMsg(e));
    } finally {
      setBusy(false);
    }
  }

  async function split() {
    setBusy(true);
    try {
      await apiJson(`/api/snow/dispatch/routes/${route.id}`, { method: "PUT", headers: JSON_H, body: JSON.stringify({ balance: crew }) });
      await onReload();
      say(`${route.name} split across ${crew.length} crew.`);
    } catch (e) {
      say(errMsg(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={s.box}>
      <div className={s.routeTitle}>
        <h4>{route.name}</h4>
        <span className={s.progNums}>
          {prog.done}/{prog.total}
        </span>
      </div>
      {crew.length === 0 ? (
        <p className={s.pinLine}>No crew have snow access yet.</p>
      ) : (
        <div className={s.assignRow}>
          <select
            aria-label={`Assign all of ${route.name}`}
            disabled={busy}
            value=""
            onChange={(e) => {
              const v = e.target.value;
              if (v === "__unassign__") void assignAll("");
              else if (v) void assignAll(v);
            }}
            data-testid="dispatch-assign-route"
          >
            <option value="">Assign whole route to…</option>
            {crew.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
            <option value="__unassign__">— Unassign all —</option>
          </select>
          {crew.length > 1 && (
            <button type="button" className={`${g.btn} ${g.sec}`} disabled={busy} onClick={() => void split()} data-testid="dispatch-split">
              Split evenly
            </button>
          )}
        </div>
      )}
      {locs.length === 0 ? (
        <p className={s.pinLine}>No spots yet — add them under the Manage tab.</p>
      ) : (
        locs.map((l) => <AssignSpot key={l.id} loc={l} crew={crew} onPatch={onPatch} say={say} />)
      )}
    </div>
  );
}

function AssignSpot({ loc, crew, onPatch, say }: { loc: DispatchLocation; crew: Crew[]; onPatch: (l: DispatchLocation) => void; say: (m: string) => void }) {
  const [busy, setBusy] = useState(false);
  async function assign(crewId: string) {
    setBusy(true);
    try {
      const c = crew.find((x) => x.id === crewId) ?? null;
      const { location } = await apiJson<{ location: DispatchLocation }>(`/api/snow/dispatch/locations/${loc.id}`, {
        method: "PUT",
        headers: JSON_H,
        body: JSON.stringify({ assigned_to: crewId || null, assigned_name: c?.name ?? null }),
      });
      onPatch({ ...location, photos: loc.photos, plan: loc.plan, plan_types: loc.plan_types });
    } catch (e) {
      say(errMsg(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className={s.assignSpot} data-testid="dispatch-assign-spot">
      <span className={`${s.stChip} ${statusClass[loc.status]}`}>{STATUS_LABEL[loc.status]}</span>
      <span className={s.locName}>{loc.name}</span>
      <select aria-label={`Assign ${loc.name}`} disabled={busy} value={loc.assigned_to ?? ""} onChange={(e) => void assign(e.target.value)} data-testid="dispatch-assign-one">
        <option value="">Unassigned</option>
        {crew.map((c) => (
          <option key={c.id} value={c.id}>
            {c.name}
          </option>
        ))}
      </select>
    </div>
  );
}

// ---------------- photos ----------------

function PhotoThumbs({ photos, onRemove, large }: { photos?: LocationPhoto[]; onRemove?: (id: number) => void; large?: boolean }) {
  const [viewer, setViewer] = useState<number | null>(null);
  if (!photos || photos.length === 0) return null;
  return (
    <>
      <div className={`${s.photoStrip} ${large ? s.photoStripLg : ""}`} data-testid="dispatch-photos">
        {photos.map((p, i) => {
          const url = snowPhotoUrl(p.name) ?? "";
          return (
            <span key={p.id} className={s.photoThumb}>
              <button type="button" className={s.photoOpen} onClick={() => setViewer(i)} aria-label="View photo larger" data-testid="dispatch-photo-open">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={url} alt="Location reference" loading="lazy" />
              </button>
              {onRemove && (
                <button type="button" className={s.photoRm} aria-label="Remove photo" onClick={() => onRemove(p.id)} data-testid="dispatch-photo-rm">
                  ×
                </button>
              )}
            </span>
          );
        })}
      </div>
      {viewer !== null && <PhotoLightbox photos={photos} index={viewer} onIndex={setViewer} onClose={() => setViewer(null)} />}
    </>
  );
}

/** Full-screen photo viewer. Close with the X, a tap on the backdrop, or Escape; arrows page through. */
function PhotoLightbox({ photos, index, onIndex, onClose }: { photos: LocationPhoto[]; index: number; onIndex: (i: number) => void; onClose: () => void }) {
  const go = useCallback((d: number) => onIndex((index + d + photos.length) % photos.length), [index, photos.length, onIndex]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
      else if (e.key === "ArrowRight") go(1);
      else if (e.key === "ArrowLeft") go(-1);
    };
    window.addEventListener("keydown", onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = prev;
    };
  }, [go, onClose]);
  const url = snowPhotoUrl(photos[index].name) ?? "";
  return (
    <div className={s.lightbox} role="dialog" aria-modal="true" aria-label="Location photo" onClick={onClose} data-testid="dispatch-lightbox">
      <button type="button" className={s.lightboxClose} onClick={onClose} aria-label="Close photo" data-testid="dispatch-lightbox-close">
        ×
      </button>
      {photos.length > 1 && (
        <button type="button" className={`${s.lightboxNav} ${s.lightboxPrev}`} onClick={(e) => { e.stopPropagation(); go(-1); }} aria-label="Previous photo">
          ‹
        </button>
      )}
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img className={s.lightboxImg} src={url} alt="Location reference" onClick={(e) => e.stopPropagation()} />
      {photos.length > 1 && (
        <button type="button" className={`${s.lightboxNav} ${s.lightboxNext}`} onClick={(e) => { e.stopPropagation(); go(1); }} aria-label="Next photo">
          ›
        </button>
      )}
      {photos.length > 1 && (
        <span className={s.lightboxCount}>
          {index + 1} / {photos.length}
        </span>
      )}
    </div>
  );
}

// ---------------- add a location (owner, with address + photos) ----------------

// ---------------- plow plan: draw where to plow on the aerial map ----------------

type PlanLayer = { feature: PlanFeature; layer: unknown };
type LMap = { getCenter: () => { lat: number }; getZoom: () => number };

/** Aerial imagery with transparent street-name and place-name overlays on top, added to the map. */
function addAerial(L: LeafletNS, map: unknown) {
  const opts = { maxZoom: 21, maxNativeZoom: 19 };
  const tl = (L as unknown as { tileLayer: (u: string, o: unknown) => { addTo: (m: unknown) => void } }).tileLayer;
  tl(SAT_TILE_URL, { ...opts, attribution: SAT_ATTRIBUTION }).addTo(map);
  tl(SAT_STREETS_URL, opts).addTo(map); // roads + street names
  tl(SAT_PLACES_URL, opts).addTo(map); // city / neighborhood names
}
// Ground metres per screen pixel at the map's current zoom/latitude (Web-Mercator).
const metersPerPixel = (m: LMap) => (156543.03392 * Math.cos((m.getCenter().lat * Math.PI) / 180)) / 2 ** m.getZoom();
// Screen-pixel stroke weight for a stroke that should cover `meters` of ground, clamped so it stays visible.
const weightPx = (meters: number, m: LMap) => Math.max(1.5, Math.min(240, meters / metersPerPixel(m)));

/** The drawing tools for a plow plan. null = no tool (pan/look only). */
type Tool = "brush" | "line" | "rect" | "oval" | "erase" | null;
const TOOLS: [Exclude<Tool, null>, string][] = [
  ["brush", "✏️ Brush"],
  ["line", "／ Line"],
  ["rect", "▭ Box"],
  ["oval", "◯ Oval"],
  ["erase", "⌫ Erase"],
];

/** Aerial map of one spot with the plow plan drawn on it. Owner can draw per snow type; crew view is read-only. */
function PlowPlanModal({
  loc,
  canEdit,
  dayType,
  here,
  say,
  onClose,
  onSaved,
  onDeleted,
}: {
  loc: DispatchLocation;
  canEdit: boolean;
  dayType: SnowType;
  here: Here;
  say: (m: string) => void;
  onClose: () => void;
  onSaved: (type: SnowType, geojson: PlanGeojson) => void;
  onDeleted?: (type: SnowType) => void;
}) {
  const [type, setType] = useState<SnowType>(dayType);
  const [applyTo, setApplyTo] = useState<SnowType[]>([dayType]);
  const [confirmDel, setConfirmDel] = useState(false);
  const [color, setColor] = useState<string>(PLOW_COLORS[0]);
  const [width, setWidth] = useState<number>(DEFAULT_PLOW_WIDTH);
  const [tool, setTool] = useState<Tool>(null);
  const drawMode = tool !== null;
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [errText, setErrText] = useState("");
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [count, setCount] = useState(0);

  const boxRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<{ remove: () => void; [k: string]: unknown } | null>(null);
  const LRef = useRef<LeafletNS | null>(null);
  const meRef = useRef<{ setLatLng: (ll: [number, number]) => void; remove: () => void } | null>(null);
  // All plow strokes render into this one SVG renderer, which lives in a pane whose whole opacity is
  // PLOW_OPACITY. Strokes themselves are drawn opaque, so where they overlap (a stroke crossing itself,
  // or two strokes) the paint doesn't stack and darken — the pane is flattened first, then dimmed once.
  const plowRendererRef = useRef<unknown>(null);
  const featsRef = useRef<PlanLayer[]>([]);
  const colorRef = useRef(color);
  colorRef.current = color;
  const widthRef = useRef(width);
  widthRef.current = width;
  const drawModeRef = useRef(drawMode);
  drawModeRef.current = drawMode;
  const toolRef = useRef<Tool>(tool);
  toolRef.current = tool;
  const hasPin = loc.lat !== null && loc.lng !== null;

  // Remove one drawn shape (used by the eraser — clicking a shape with the Erase tool active).
  const removeFeatureLayer = useCallback((layer: unknown) => {
    const i = featsRef.current.findIndex((f) => f.layer === layer);
    if (i === -1) return;
    (mapRef.current as { removeLayer?: (l: unknown) => void } | null)?.removeLayer?.(featsRef.current[i].layer);
    featsRef.current.splice(i, 1);
    setCount(featsRef.current.length);
    setDirty(true);
  }, []);

  // Make a shape erasable: a click on it removes it, but only while the Erase tool is selected.
  const attachErase = useCallback(
    (layer: { on?: (e: string, cb: (ev: unknown) => void) => void }) => {
      layer.on?.("click", (ev: unknown) => {
        if (toolRef.current !== "erase") return;
        (LRef.current as unknown as { DomEvent?: { stop?: (e: unknown) => void } } | null)?.DomEvent?.stop?.(ev);
        removeFeatureLayer(layer);
      });
    },
    [removeFeatureLayer],
  );

  const clearLayers = useCallback(() => {
    const map = mapRef.current as { removeLayer?: (l: unknown) => void } | null;
    for (const f of featsRef.current) map?.removeLayer?.(f.layer);
    featsRef.current = [];
    setCount(0);
  }, []);

  const renderPlan = useCallback((fc: PlanGeojson) => {
    const L = LRef.current as { polyline: (...a: unknown[]) => unknown; polygon: (...a: unknown[]) => unknown } | null;
    const map = mapRef.current;
    if (!L || !map) return;
    for (const f of fc.features) {
      const ll =
        f.geometry.type === "LineString"
          ? f.geometry.coordinates.map(([lng, lat]) => [lat, lng])
          : f.geometry.coordinates[0].map(([lng, lat]) => [lat, lng]);
      const hi = { color: f.properties.color, weight: weightPx(f.properties.width, map as unknown as LMap), opacity: 1, lineCap: "round", lineJoin: "round", renderer: plowRendererRef.current };
      const layer =
        f.geometry.type === "LineString"
          ? (L.polyline(ll, hi) as { addTo: (m: unknown) => unknown })
          : (L.polygon(ll, { ...hi, fillOpacity: 0.5 }) as { addTo: (m: unknown) => unknown });
      layer.addTo(map);
      attachErase(layer as unknown as { on?: (e: string, cb: (ev: unknown) => void) => void });
      featsRef.current.push({ feature: f, layer });
    }
    setCount(featsRef.current.length);
  }, [attachErase]);

  const loadType = useCallback(
    async (t: SnowType) => {
      clearLayers();
      try {
        const res = await apiJson<{ geojson: PlanGeojson }>(`/api/snow/dispatch/locations/${loc.id}/plan?type=${t}`);
        renderPlan(res.geojson);
      } catch (e) {
        say(errMsg(e));
      }
      setDirty(false);
    },
    [clearLayers, renderPlan, loc.id, say],
  );

  // init map once
  useEffect(() => {
    if (!hasPin) {
      setStatus("error");
      setErrText("This spot has no map pin yet. Add its address with Edit so the map can center on it.");
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const L = await loadLeaflet();
        if (cancelled || !boxRef.current) return;
        LRef.current = L;
        const map = L.map(boxRef.current, { zoomControl: true }).setView([loc.lat, loc.lng], 19);
        addAerial(L, map);
        // A dedicated pane for the highlighter: its whole opacity is PLOW_OPACITY, so strokes drawn opaque
        // into it look uniform however much they overlap, yet stay translucent. z-index 350 keeps it above
        // the aerial tiles but below the pin markers (so the spot pin stays visible over the highlight).
        (map as unknown as { createPane: (n: string) => void }).createPane("plowPlan");
        const plowPane = (map as unknown as { getPane: (n: string) => HTMLElement | undefined }).getPane("plowPlan");
        if (plowPane) {
          plowPane.style.opacity = String(PLOW_OPACITY);
          plowPane.style.zIndex = "350";
        }
        plowRendererRef.current = (L as unknown as { svg: (o: unknown) => unknown }).svg({ pane: "plowPlan" });
        L.circleMarker([loc.lat, loc.lng], { radius: 6, color: "#fff", weight: 2, fillColor: "#ff3b30", fillOpacity: 1, interactive: false }).addTo(map);
        mapRef.current = map;
        setStatus("ready");
        await loadType(type);

        // Drawing with pointer events (works for mouse and touch). The active tool decides the shape.
        const el = map.getContainer() as HTMLElement;
        type Draw = {
          tool: Exclude<Tool, null | "erase">;
          start: { lat: number; lng: number };
          pts: [number, number][];
          width: number;
          color: string;
          isPoly: boolean;
          layer: { addLatLng?: (ll: unknown) => void; setLatLngs?: (ll: unknown) => void };
        };
        let cur: Draw | null = null;
        // Leaflet's own event→latlng mapping: accounts for the container's exact position, borders and
        // page scroll, so the drawn shape stays under the cursor/finger (manual rect math drifted).
        const at = (ev: PointerEvent) => (map as { mouseEventToLatLng: (e: unknown) => { lat: number; lng: number } }).mouseEventToLatLng(ev);
        const ringRect = (a: { lat: number; lng: number }, b: { lat: number; lng: number }): [number, number][] => [
          [a.lng, a.lat],
          [b.lng, a.lat],
          [b.lng, b.lat],
          [a.lng, b.lat],
        ];
        const ringOval = (a: { lat: number; lng: number }, b: { lat: number; lng: number }): [number, number][] => {
          const cx = (a.lng + b.lng) / 2;
          const cy = (a.lat + b.lat) / 2;
          const rx = Math.abs(b.lng - a.lng) / 2;
          const ry = Math.abs(b.lat - a.lat) / 2;
          const out: [number, number][] = [];
          const N = 48;
          for (let i = 0; i < N; i++) {
            const th = (i / N) * Math.PI * 2;
            out.push([cx + rx * Math.cos(th), cy + ry * Math.sin(th)]);
          }
          return out;
        };
        const toLL = (ring: [number, number][]) => ring.map(([lng, lat]) => [lat, lng]);
        const spanOk = (pts: [number, number][]) => {
          let minx = Infinity, maxx = -Infinity, miny = Infinity, maxy = -Infinity;
          for (const [x, y] of pts) {
            if (x < minx) minx = x;
            if (x > maxx) maxx = x;
            if (y < miny) miny = y;
            if (y > maxy) maxy = y;
          }
          return maxx - minx > 1e-9 && maxy - miny > 1e-9;
        };
        el.addEventListener(
          "pointerdown",
          (ev) => {
            const t = toolRef.current;
            if (!t || t === "erase") return; // erase = tap a shape (handled on the shape itself)
            ev.preventDefault(); // don't let the touch start a scroll/pan
            try {
              el.setPointerCapture(ev.pointerId);
            } catch {
              /* capture is best-effort */
            }
            const ll = at(ev);
            const isPoly = t === "rect" || t === "oval";
            const style = { color: colorRef.current, weight: widthRef.current, opacity: 1, lineCap: "round", lineJoin: "round", renderer: plowRendererRef.current };
            const layer = (isPoly ? L.polygon([[[ll.lat, ll.lng]]], { ...style, fillOpacity: 0.5 }) : L.polyline([[ll.lat, ll.lng]], style)) as {
              addTo: (m: unknown) => void;
              addLatLng?: (ll: unknown) => void;
              setLatLngs?: (ll: unknown) => void;
            };
            layer.addTo(map);
            attachErase(layer as unknown as { on?: (e: string, cb: (ev: unknown) => void) => void });
            cur = { tool: t, start: { lat: ll.lat, lng: ll.lng }, pts: [[ll.lng, ll.lat]], width: widthRef.current, color: colorRef.current, isPoly, layer };
          },
          { passive: false },
        );
        el.addEventListener(
          "pointermove",
          (ev) => {
            if (!cur) return;
            ev.preventDefault(); // keep the page/modal from scrolling mid-stroke on touch
            const ll = at(ev);
            const c = cur;
            if (c.tool === "brush") {
              c.pts.push([ll.lng, ll.lat]);
              c.layer.addLatLng?.(ll);
            } else if (c.tool === "line") {
              c.pts = [[c.start.lng, c.start.lat], [ll.lng, ll.lat]];
              c.layer.setLatLngs?.([[c.start.lat, c.start.lng], [ll.lat, ll.lng]]);
            } else {
              const ring = c.tool === "rect" ? ringRect(c.start, ll) : ringOval(c.start, ll);
              c.pts = ring;
              c.layer.setLatLngs?.(toLL(ring));
            }
          },
          { passive: false },
        );
        // Stop a touch-drag from scrolling the page before the browser even reports a pointer event.
        el.addEventListener("touchmove", (ev) => drawModeRef.current && ev.preventDefault(), { passive: false });
        // Re-weight every stroke for the current zoom so a drawn shape keeps covering the same ground.
        const restyle = () => {
          for (const it of featsRef.current) (it.layer as { setStyle?: (o: unknown) => void }).setStyle?.({ weight: weightPx(it.feature.properties.width, map as unknown as LMap) });
        };
        const finish = () => {
          if (!cur) return;
          const d = cur;
          cur = null;
          const enough =
            d.tool === "brush"
              ? d.pts.length >= 2
              : d.tool === "line"
                ? d.pts.length === 2 && (d.pts[0][0] !== d.pts[1][0] || d.pts[0][1] !== d.pts[1][1])
                : d.pts.length >= 3 && spanOk(d.pts);
          if (!enough) {
            (map as { removeLayer: (l: unknown) => void }).removeLayer(d.layer);
            return;
          }
          // Store the shape as a ground width (metres) so it stays locked to the lot when zooming.
          const meters = d.width * metersPerPixel(map as unknown as LMap);
          featsRef.current.push({
            feature: {
              type: "Feature",
              geometry: d.isPoly ? { type: "Polygon", coordinates: [[...d.pts, d.pts[0]]] } : { type: "LineString", coordinates: d.pts },
              properties: { color: d.color, width: meters },
            },
            layer: d.layer,
          });
          setCount(featsRef.current.length);
          setDirty(true);
          restyle();
        };
        el.addEventListener("pointerup", finish);
        el.addEventListener("pointercancel", finish);
        (map as { on: (e: string, cb: () => void) => void }).on("zoomend", restyle);

        // Resync the map to its real size once the modal has painted; a map sized before layout settles
        // maps clicks to the wrong spot. Double rAF runs after the browser has laid the modal out.
        const resize = () => (map as { invalidateSize: (o?: unknown) => void }).invalidateSize({ animate: false });
        requestAnimationFrame(() => requestAnimationFrame(resize));
        if (typeof ResizeObserver !== "undefined") {
          const ro = new ResizeObserver(() => resize());
          ro.observe(el);
        }
      } catch (e) {
        if (!cancelled) {
          setStatus("error");
          setErrText(errMsg(e));
        }
      }
    })();
    return () => {
      cancelled = true;
      mapRef.current?.remove();
      mapRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A live "you are here" dot (blue) so the crew sees where they are against the plan (red spot marker).
  useEffect(() => {
    const L = LRef.current as { circleMarker: (...a: unknown[]) => { addTo: (m: unknown) => { setLatLng: (ll: [number, number]) => void; remove: () => void } } } | null;
    const map = mapRef.current;
    if (!L || !map || status !== "ready") return;
    if (!here) {
      meRef.current?.remove();
      meRef.current = null;
      return;
    }
    if (meRef.current) meRef.current.setLatLng([here.lat, here.lng]);
    else meRef.current = L.circleMarker([here.lat, here.lng], { radius: 7, color: "#fff", weight: 3, fillColor: "#0a84ff", fillOpacity: 1, interactive: false }).addTo(map);
  }, [here, status]);

  // while drawing, the map must not pan under the finger; also resync size so lines land under the cursor
  useEffect(() => {
    const map = mapRef.current as { dragging?: { enable: () => void; disable: () => void }; invalidateSize?: (o?: unknown) => void } | null;
    if (!map?.dragging) return;
    if (drawMode) {
      map.invalidateSize?.({ animate: false });
      map.dragging.disable();
    } else map.dragging.enable();
  }, [drawMode, status]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = prev;
    };
  }, [onClose]);

  function switchType(t: SnowType) {
    if (t === type) return;
    if (canEdit && dirty) {
      say("Save or discard your drawing first.");
      return;
    }
    setTool(null);
    setConfirmDel(false);
    setType(t);
    setApplyTo([t]);
    void loadType(t);
  }

  async function deleteMap() {
    if (!confirmDel) {
      setConfirmDel(true);
      window.setTimeout(() => setConfirmDel(false), 4000);
      return;
    }
    setSaving(true);
    try {
      await apiJson(`/api/snow/dispatch/locations/${loc.id}/plan?type=${type}`, { method: "DELETE" });
      clearLayers();
      setDirty(false);
      setConfirmDel(false);
      onDeleted?.(type);
      say(`${SNOW_TYPE_LABEL[type]} map deleted.`);
    } catch (e) {
      say(errMsg(e));
    } finally {
      setSaving(false);
    }
  }

  function undo() {
    const d = featsRef.current.pop();
    if (!d) return;
    (mapRef.current as unknown as { removeLayer: (l: unknown) => void })?.removeLayer(d.layer);
    setCount(featsRef.current.length);
    setDirty(true);
  }

  function clearAll() {
    if (featsRef.current.length === 0) return;
    clearLayers();
    setDirty(true);
  }

  async function save() {
    setSaving(true);
    try {
      const geojson: PlanGeojson = { type: "FeatureCollection", features: featsRef.current.map((f) => f.feature) };
      const types = applyTo.includes(type) ? applyTo : [type, ...applyTo];
      await apiJson(`/api/snow/dispatch/locations/${loc.id}/plan`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ snow_types: types, geojson }),
      });
      setDirty(false);
      for (const t of types) onSaved(t, geojson);
      const names = types.map((t) => SNOW_TYPE_LABEL[t].toLowerCase()).join(", ");
      say(`Plow plan saved for ${names} snow.`);
    } catch (e) {
      say(errMsg(e));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className={s.modal} role="dialog" aria-modal="true" aria-label={`Plow plan for ${loc.name}`} onClick={onClose} data-testid="dispatch-plan-modal">
      <div className={`${s.modalCard} ${s.modalWide}`} onClick={(e) => e.stopPropagation()}>
        <div className={s.modalHead}>
          <h4>Where to plow — {loc.name}</h4>
          <button type="button" className={s.modalClose} onClick={onClose} aria-label="Close" data-testid="dispatch-plan-close">
            ×
          </button>
        </div>

        <div className={s.planTabs} role="group" aria-label="Snow type">
          {SNOW_TYPES.map((t) => (
            <button key={t} type="button" className={t === type ? s.viewOn : ""} aria-pressed={t === type} onClick={() => switchType(t)} data-testid={`dispatch-plan-type-${t}`}>
              {SNOW_TYPE_LABEL[t]}
              {(loc.plan_types ?? []).includes(t) ? " ●" : ""}
            </button>
          ))}
        </div>
        <p className={s.pinLine} data-testid="dispatch-plan-saved">
          {(loc.plan_types ?? []).length
            ? `Maps saved: ${SNOW_TYPES.filter((t) => (loc.plan_types ?? []).includes(t)).map((t) => SNOW_TYPE_LABEL[t]).join(", ")}. A dot marks each; tap a tab to see it.`
            : "No maps saved for this spot yet."}
        </p>

        {status === "error" ? (
          <p className={s.formErr}>{errText}</p>
        ) : (
          <>
            <div ref={boxRef} className={`${s.planMap} ${drawMode ? s.planDrawing : ""}`} data-testid="dispatch-plan-map" />
            {canEdit && (
              <>
              <div className={s.planTools}>
                <span className={s.toolGroup} role="group" aria-label="Drawing tool">
                  {TOOLS.map(([t, label]) => (
                    <button
                      key={t}
                      type="button"
                      className={tool === t ? s.viewOn : `${g.btn} ${g.sec}`}
                      aria-pressed={tool === t}
                      onClick={() => setTool((c) => (c === t ? null : t))}
                      data-testid={`dispatch-plan-tool-${t}`}
                    >
                      {label}
                    </button>
                  ))}
                </span>
                <span className={s.swatches}>
                  {PLOW_COLORS.map((c) => (
                    <button
                      key={c}
                      type="button"
                      className={`${s.swatch} ${c === color ? s.swatchOn : ""}`}
                      style={{ background: c }}
                      aria-label={`Color ${c}`}
                      onClick={() => {
                        setColor(c);
                        setTool((t) => (t && t !== "erase" ? t : "brush"));
                      }}
                    />
                  ))}
                </span>
                <span className={s.sizes} role="group" aria-label="Brush size">
                  {PLOW_WIDTHS.map((w, i) => (
                    <button
                      key={w}
                      type="button"
                      className={`${s.sizeBtn} ${w === width ? s.sizeOn : ""}`}
                      aria-label={`${["Small", "Medium", "Large"][i]} brush`}
                      aria-pressed={w === width}
                      onClick={() => {
                        setWidth(w);
                        setTool((t) => (t && t !== "erase" ? t : "brush"));
                      }}
                      data-testid={`dispatch-plan-size-${i}`}
                    >
                      <span className={s.sizeDot} style={{ width: 6 + i * 7, height: 6 + i * 7 }} />
                    </button>
                  ))}
                </span>
                <button type="button" className={g.linkbtn} disabled={count === 0} onClick={undo}>
                  Undo
                </button>
                <button type="button" className={g.linkbtn} disabled={count === 0} onClick={clearAll}>
                  Clear
                </button>
              </div>
              {tool && (
                <p className={s.pinLine} data-testid="dispatch-plan-hint">
                  {tool === "erase"
                    ? "Tap any shape on the map to erase it."
                    : tool === "brush"
                      ? "Draw freehand. Tap Brush again to stop and pan the map."
                      : `Drag to draw ${tool === "line" ? "a straight line" : tool === "rect" ? "a box" : "an oval"}. Tap ${tool === "line" ? "Line" : tool === "rect" ? "Box" : "Oval"} again to stop.`}
                </p>
              )}
              </>
            )}
            {canEdit && (
              <div className={s.saveBar}>
                <span className={s.applyLabel}>Save for:</span>
                <span className={s.applyChips} role="group" aria-label="Storm sizes this map covers">
                  {SNOW_TYPES.map((t) => {
                    const on = applyTo.includes(t) || t === type;
                    return (
                      <button
                        key={t}
                        type="button"
                        className={`${s.stormChip} ${on ? s.stormOn : ""}`}
                        aria-pressed={on}
                        disabled={t === type}
                        title={t === type ? "The storm you're editing is always included" : ""}
                        onClick={() => setApplyTo((prev) => (prev.includes(t) ? prev.filter((x) => x !== t) : [...prev, t]))}
                        data-testid={`dispatch-plan-apply-${t}`}
                      >
                        {on ? "✓ " : ""}
                        {SNOW_TYPE_LABEL[t]}
                      </button>
                    );
                  })}
                </span>
                <button type="button" className={g.btn} disabled={saving || !dirty} onClick={() => void save()} data-testid="dispatch-plan-save">
                  {saving ? "Saving…" : dirty ? "Save plan" : "Saved"}
                </button>
              </div>
            )}
            {canEdit && (loc.plan_types ?? []).includes(type) && (
              <button type="button" className={`${g.linkbtn} ${s.deleteMapBtn}`} disabled={saving} onClick={() => void deleteMap()} data-testid="dispatch-plan-delete">
                {confirmDel ? `Tap again to delete the ${SNOW_TYPE_LABEL[type]} map` : `Delete the ${SNOW_TYPE_LABEL[type]} map`}
              </button>
            )}
            {!canEdit && count === 0 && status === "ready" && <p className={s.pinLine}>No plow plan drawn for {SNOW_TYPE_LABEL[type].toLowerCase()} snow yet.</p>}
            {canEdit && <p className={s.pinLine}>Draw where to plow, then pick which storm sizes this map covers under “Save for”. Switch the tabs above to give a storm its own different map.</p>}
          </>
        )}
      </div>
    </div>
  );
}

function AddLocationForm({ route, onReload, say }: { route: DispatchRoute; onReload: () => Promise<void>; say: (m: string) => void }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [address, setAddress] = useState("");
  const [pin, setPin] = useState<{ lat: number; lng: number } | null>(null);
  const [geoBusy, setGeoBusy] = useState(false);
  const [geoMsg, setGeoMsg] = useState("");
  const [notes, setNotes] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [saving, setSaving] = useState(false);

  async function findOnMap() {
    if (!address.trim()) return;
    setGeoBusy(true);
    setGeoMsg("");
    try {
      const hit = await geocodeAddress(address);
      setPin(hit);
      setGeoMsg(hit ? "Pin set from address ✓" : "Couldn't place that address — it'll still be saved as text.");
    } finally {
      setGeoBusy(false);
    }
  }

  async function save() {
    if (!name.trim()) return;
    setSaving(true);
    try {
      const addr = address.trim();
      let pinNow = pin;
      if (addr && !pinNow) {
        try {
          pinNow = await geocodeAddress(addr);
        } catch {
          /* geocode is best-effort; the address is still saved as text */
        }
      }
      const res = await apiJson<{ locations: DispatchLocation[] }>(`/api/snow/dispatch/routes/${route.id}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          match: !!route.pdf_route_id,
          locations: [{ name, address: addr || null, lat: pinNow?.lat ?? null, lng: pinNow?.lng ?? null, notes: notes.trim() || null }],
        }),
      });
      const loc = res.locations?.[0];
      let photoFail = 0;
      if (loc && files.length) {
        for (const f of files.slice(0, MAX_PHOTOS_PER_LOCATION)) {
          try {
            const blob = await shrinkPhoto(f);
            const fd = new FormData();
            fd.append("photo", blob, "photo.jpg");
            await apiJson(`/api/snow/dispatch/locations/${loc.id}/photos`, { method: "POST", body: fd });
          } catch {
            photoFail++;
          }
        }
      }
      setName("");
      setAddress("");
      setPin(null);
      setGeoMsg("");
      setNotes("");
      setFiles([]);
      setOpen(false);
      await onReload();
      say(photoFail ? `Location added; ${photoFail} photo${photoFail === 1 ? "" : "s"} couldn't upload.` : "Location added.");
    } catch (e) {
      say(errMsg(e));
    } finally {
      setSaving(false);
    }
  }

  if (!open) {
    return (
      <button type="button" className={`${g.btn} ${g.sec}`} onClick={() => setOpen(true)} data-testid="dispatch-add-detailed">
        + Add one with address & photos
      </button>
    );
  }

  return (
    <div className={s.addForm} data-testid="dispatch-add-form">
      <label className={g.lbl} htmlFor={`add-name-${route.id}`}>
        Location name
      </label>
      <input id={`add-name-${route.id}`} type="text" maxLength={160} value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Tinworks lot" />

      <label className={g.lbl} htmlFor={`add-addr-${route.id}`}>
        Address (optional)
      </label>
      <div className={s.addrRow}>
        <input
          id={`add-addr-${route.id}`}
          type="text"
          maxLength={200}
          value={address}
          onChange={(e) => {
            setAddress(e.target.value);
            setPin(null);
            setGeoMsg("");
          }}
          placeholder="123 N Rouse Ave, Bozeman MT"
        />
        <button type="button" className={`${g.btn} ${g.sec}`} disabled={geoBusy || !address.trim()} onClick={() => void findOnMap()} data-testid="dispatch-geocode">
          {geoBusy ? "Finding…" : "Find on map"}
        </button>
      </div>
      {geoMsg && <p className={s.pinLine}>{geoMsg}</p>}

      <label className={g.lbl} htmlFor={`add-notes-${route.id}`}>
        Notes (optional)
      </label>
      <textarea id={`add-notes-${route.id}`} rows={2} maxLength={500} value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="e.g. Plow the driveway, not the alley. Gate code 0107." />

      <label className={g.lbl} htmlFor={`add-photos-${route.id}`}>
        Photos (optional, up to {MAX_PHOTOS_PER_LOCATION})
      </label>
      <input
        id={`add-photos-${route.id}`}
        type="file"
        accept="image/*"
        multiple
        onChange={(e) => setFiles(Array.from(e.target.files ?? []))}
        data-testid="dispatch-add-photos"
      />
      {files.length > 0 && <p className={s.pinLine}>{files.length} photo{files.length === 1 ? "" : "s"} selected</p>}

      <div className={s.actions}>
        <button type="button" className={g.btn} disabled={saving || !name.trim()} onClick={() => void save()} data-testid="dispatch-add-save">
          {saving ? "Adding…" : "Add location"}
        </button>
        <button type="button" className={`${g.btn} ${g.sec}`} disabled={saving} onClick={() => setOpen(false)}>
          Cancel
        </button>
      </div>
    </div>
  );
}

// ---------------- owner board ----------------

/** One shared spot and the routes it currently sits on. Derived from the board (every placement carries its place). */
type Spot = { place_id: number; place_name: string; address: string | null; onRoutes: { route_id: number; loc_id: number; label: string; status: DispatchStatus }[] };
function spotsFromBoard(board: Board): Spot[] {
  const byPlace = new Map<number, Spot>();
  for (const l of board.locations) {
    let sp = byPlace.get(l.place_id);
    if (!sp) {
      sp = { place_id: l.place_id, place_name: l.place_name || l.name, address: l.address, onRoutes: [] };
      byPlace.set(l.place_id, sp);
    }
    sp.onRoutes.push({ route_id: l.route_id, loc_id: l.id, label: l.name, status: l.status });
  }
  return Array.from(byPlace.values()).sort((a, b) => a.place_name.localeCompare(b.place_name));
}

/** The master list of spots: every spot once, the routes it's on, rename / delete / add-to-route. */
function SpotsCatalog({ board, onReload, say }: { board: Board; onReload: () => Promise<void>; say: (m: string) => void }) {
  const [open, setOpen] = useState(false);
  const spots = useMemo(() => spotsFromBoard(board), [board]);
  const routeName = useMemo(() => new Map(board.routes.map((r) => [r.id, r.name])), [board.routes]);
  const shared = spots.filter((sp) => sp.onRoutes.length > 1).length;
  return (
    <div className={s.catalog} data-testid="dispatch-spots-catalog">
      <button type="button" className={s.catalogHead} onClick={() => setOpen((o) => !o)} aria-expanded={open} data-testid="dispatch-spots-toggle">
        <span className={s.locCaret} aria-hidden="true">
          {open ? "▾" : "▸"}
        </span>
        All spots ({spots.length}){shared > 0 ? ` · ${shared} shared across routes` : ""}
      </button>
      {open && (
        <div className={s.catalogBody}>
          <p className={s.progSub}>One row per spot. A spot can sit on several routes — they share one map and photos, but each route tracks its own status. Rename or delete here and it changes everywhere.</p>
          {spots.map((sp) => (
            <SpotRow key={sp.place_id} sp={sp} board={board} routeName={routeName} onReload={onReload} say={say} />
          ))}
        </div>
      )}
    </div>
  );
}

function SpotRow({ sp, board, routeName, onReload, say }: { sp: Spot; board: Board; routeName: Map<number, string>; onReload: () => Promise<void>; say: (m: string) => void }) {
  const [busy, setBusy] = useState(false);
  const [name, setName] = useState(sp.place_name);
  const onRouteIds = new Set(sp.onRoutes.map((r) => r.route_id));
  const addable = board.routes.filter((r) => !onRouteIds.has(r.id));

  async function rename() {
    const next = name.trim();
    if (!next || next === sp.place_name) {
      setName(sp.place_name);
      return;
    }
    setBusy(true);
    try {
      await apiJson(`/api/snow/dispatch/places/${sp.place_id}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: next }) });
      await onReload();
      say("Spot renamed.");
    } catch (e) {
      say(errMsg(e));
      setName(sp.place_name);
    } finally {
      setBusy(false);
    }
  }

  async function addTo(routeId: number) {
    setBusy(true);
    try {
      await apiJson(`/api/snow/dispatch/routes/${routeId}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ place_id: sp.place_id, label: sp.place_name }) });
      await onReload();
      say(`Added to ${routeName.get(routeId) ?? "route"}.`);
    } catch (e) {
      say(errMsg(e));
    } finally {
      setBusy(false);
    }
  }

  async function del() {
    if (typeof window !== "undefined" && !window.confirm(`Delete “${sp.place_name}” from every route? This also deletes its shared map and photos.`)) return;
    setBusy(true);
    try {
      await apiJson(`/api/snow/dispatch/places/${sp.place_id}`, { method: "DELETE" });
      await onReload();
      say("Spot deleted.");
    } catch (e) {
      say(errMsg(e));
      setBusy(false);
    }
  }

  return (
    <div className={s.spotRow} data-testid="dispatch-spot-row">
      <input className={s.spotName} value={name} disabled={busy} onChange={(e) => setName(e.target.value)} onBlur={() => void rename()} aria-label="Spot name" data-testid="dispatch-spot-name" />
      {sp.address && <span className={s.spotAddr}>{sp.address}</span>}
      <span className={s.spotRoutes}>
        {sp.onRoutes.map((r) => (
          <span key={r.loc_id} className={s.spotRouteChip}>
            {routeName.get(r.route_id) ?? "route"}
          </span>
        ))}
        {sp.onRoutes.length === 0 && <span className={s.spotNoRoute}>not on any route</span>}
      </span>
      <span className={s.spotActions}>
        {addable.length > 0 && (
          <select
            className={s.spotAdd}
            value=""
            disabled={busy}
            onChange={(e) => {
              const v = Number(e.target.value);
              if (v) void addTo(v);
              e.target.value = "";
            }}
            aria-label={`Add ${sp.place_name} to a route`}
            data-testid="dispatch-spot-addto"
          >
            <option value="">+ Add to route…</option>
            {addable.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}
              </option>
            ))}
          </select>
        )}
        <button type="button" className={g.linkbtn} disabled={busy} onClick={() => void del()} data-testid="dispatch-spot-del">
          Delete
        </button>
      </span>
    </div>
  );
}

function OwnerBoard({
  board,
  here,
  now,
  onReload,
  onPatch,
  say,
  locById,
}: {
  board: Board;
  here: Here;
  now: number;
  onReload: () => Promise<void>;
  onPatch: (l: DispatchLocation) => void;
  say: (m: string) => void;
  locById: Map<number, DispatchLocation>;
}) {
  const [newName, setNewName] = useState("");
  const [adding, setAdding] = useState(false);

  async function addRoute() {
    if (!newName.trim()) return;
    setAdding(true);
    try {
      await apiJson("/api/snow/dispatch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: newName }),
      });
      setNewName("");
      await onReload();
      say("Route added.");
    } catch (e) {
      say(errMsg(e));
    } finally {
      setAdding(false);
    }
  }

  const crewLoad = useMemo(() => {
    const byId = new Map<string, Progress>();
    for (const c of board.crew) byId.set(c.id, progressOf(board.locations.filter((l) => l.assigned_to === c.id)));
    return board.crew.map((c) => ({ crew: c, prog: byId.get(c.id)! })).filter((x) => x.prog.total > 0);
  }, [board]);

  return (
    <div data-testid="dispatch-owner">
      {crewLoad.length > 0 && (
        <div className={s.crewLoad} data-testid="dispatch-load">
          {crewLoad.map(({ crew, prog }) => (
            <span key={crew.id} className={s.crewPill}>
              {crew.name}: {prog.done}/{prog.total}
            </span>
          ))}
        </div>
      )}

      {sortByPosition(board.routes).map((route) => (
        <RouteCard key={route.id} route={route} board={board} here={here} now={now} onReload={onReload} onPatch={onPatch} say={say} />
      ))}

      <div className={s.box}>
        <h4>Add a route</h4>
        <label className={g.lbl} htmlFor="disp-new-name">
          Route name
        </label>
        <input id="disp-new-name" type="text" maxLength={80} placeholder="e.g. SR Mag route" value={newName} onChange={(e) => setNewName(e.target.value)} />
        <button type="button" className={`${g.btn} ${g.block}`} style={{ marginTop: 12 }} disabled={adding || !newName.trim()} onClick={() => void addRoute()} data-testid="dispatch-add-route">
          {adding ? "Adding…" : "Add route"}
        </button>
      </div>
    </div>
  );
}

function RouteCard({
  route,
  board,
  here,
  now,
  onReload,
  onPatch,
  say,
}: {
  route: DispatchRoute;
  board: Board;
  here: Here;
  now: number;
  onReload: () => Promise<void>;
  onPatch: (l: DispatchLocation) => void;
  say: (m: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [paste, setPaste] = useState("");
  const [importing, setImporting] = useState(false);
  const [assigning, setAssigning] = useState(false);
  const [confirmDel, setConfirmDel] = useState(false);
  const locs = useMemo(() => sortByPosition(board.locations.filter((l) => l.route_id === route.id)), [board.locations, route.id]);
  const prog = progressOf(locs);
  const routeTotal = totalDoneMs(locs);

  async function assignAll(crewId: string) {
    setAssigning(true);
    try {
      const c = board.crew.find((x) => x.id === crewId) ?? null;
      await apiJson(`/api/snow/dispatch/routes/${route.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ assign: crewId || null, assign_name: c?.name ?? null }),
      });
      await onReload();
      say(crewId ? `Route given to ${c?.name ?? "crew"}.` : "Route unassigned.");
    } catch (e) {
      say(errMsg(e));
    } finally {
      setAssigning(false);
    }
  }

  async function splitEvenly() {
    setAssigning(true);
    try {
      await apiJson(`/api/snow/dispatch/routes/${route.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ balance: board.crew }),
      });
      await onReload();
      say(`Split across ${board.crew.length} crew.`);
    } catch (e) {
      say(errMsg(e));
    } finally {
      setAssigning(false);
    }
  }

  async function addExisting(placeId: number) {
    setImporting(true);
    try {
      await apiJson(`/api/snow/dispatch/routes/${route.id}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ place_id: placeId }),
      });
      await onReload();
      say("Spot added to this route.");
    } catch (e) {
      say(errMsg(e));
    } finally {
      setImporting(false);
    }
  }

  async function importList() {
    if (!paste.trim()) return;
    setImporting(true);
    try {
      const r = await apiJson<{ added: number }>(`/api/snow/dispatch/routes/${route.id}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: paste }),
      });
      setPaste("");
      await onReload();
      say(`Added ${r.added} spot${r.added === 1 ? "" : "s"}.`);
    } catch (e) {
      say(errMsg(e));
    } finally {
      setImporting(false);
    }
  }

  async function removeRoute() {
    if (!confirmDel) {
      setConfirmDel(true);
      window.setTimeout(() => setConfirmDel(false), 4000);
      return;
    }
    try {
      await apiJson(`/api/snow/dispatch/routes/${route.id}`, { method: "DELETE" });
      await onReload();
      say(`${route.name} deleted.`);
    } catch (e) {
      say(errMsg(e));
    }
  }

  return (
    <div className={s.box} data-testid="dispatch-route">
      <div className={s.routeCardHead}>
        <button type="button" className={s.routeCardName} onClick={() => setExpanded((x) => !x)} aria-expanded={expanded}>
          {route.name}
        </button>
        <span className={s.progNums}>
          {prog.done}/{prog.total}
        </span>
        <button
          type="button"
          className={`${s.routeDelBtn} ${confirmDel ? s.routeDelArmed : ""}`}
          onClick={() => void removeRoute()}
          data-testid="dispatch-del-route"
          aria-label={`Delete route ${route.name}`}
          title="Delete this route"
        >
          {confirmDel ? "Delete route?" : "🗑 Delete"}
        </button>
      </div>
      <ProgressBar p={prog} />
      {routeTotal > 0 && (
        <p className={s.routeTotalLine} data-testid="dispatch-route-total">
          ⏱ {fmtDuration(routeTotal)} of plowing logged on this route
        </p>
      )}

      <RouteAssigneePicker route={route} crew={board.crew} onReload={onReload} say={say} />

      <div className={s.assignRow}>
        <label className={g.lbl} htmlFor={`disp-assign-${route.id}`}>
          Pin whole route to one person
        </label>
        <select
          id={`disp-assign-${route.id}`}
          disabled={assigning || locs.length === 0}
          value=""
          onChange={(e) => {
            const v = e.target.value;
            if (v === "__unassign__") void assignAll("");
            else if (v) void assignAll(v);
          }}
          data-testid="dispatch-assign-all"
        >
          <option value="">Choose crew…</option>
          {board.crew.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
          <option value="__unassign__">— Unassign all —</option>
        </select>
        {board.crew.length > 1 && (
          <button type="button" className={`${g.btn} ${g.sec}`} disabled={assigning || locs.length === 0} onClick={() => void splitEvenly()} data-testid="dispatch-split">
            Split evenly
          </button>
        )}
      </div>

      {expanded && (
        <div className={s.locList}>
          {locs.map((l) => (
            <OwnerLocationRow key={l.id} loc={l} board={board} here={here} now={now} onReload={onReload} onPatch={onPatch} say={say} />
          ))}
          {(() => {
            const onHere = new Set(locs.map((l) => l.place_id));
            const existing = spotsFromBoard(board).filter((sp) => !onHere.has(sp.place_id));
            return existing.length > 0 ? (
              <div className={s.actions}>
                <select
                  className={s.spotAdd}
                  value=""
                  disabled={importing}
                  onChange={(e) => {
                    const v = Number(e.target.value);
                    if (v) void addExisting(v);
                    e.target.value = "";
                  }}
                  aria-label="Add an existing spot to this route"
                  data-testid="dispatch-route-addexisting"
                >
                  <option value="">+ Add an existing spot (shares its map)…</option>
                  {existing.map((sp) => (
                    <option key={sp.place_id} value={sp.place_id}>
                      {sp.place_name}
                      {sp.onRoutes.length > 0 ? ` — on ${sp.onRoutes.length} route${sp.onRoutes.length === 1 ? "" : "s"}` : ""}
                    </option>
                  ))}
                </select>
              </div>
            ) : null;
          })()}
          <AddLocationForm route={route} onReload={onReload} say={say} />

          <label className={g.lbl} htmlFor={`disp-paste-${route.id}`}>
            Or paste a quick list (one per line)
          </label>
          <textarea
            id={`disp-paste-${route.id}`}
            rows={3}
            placeholder={"Tinworks Art\nStory Mill Community Center Lot\n1515 S Black Ave"}
            value={paste}
            onChange={(e) => setPaste(e.target.value)}
            data-testid="dispatch-paste"
          />
          <div className={s.actions}>
            <button type="button" className={g.btn} disabled={importing || !paste.trim()} onClick={() => void importList()} data-testid="dispatch-import">
              {importing ? "Adding…" : "Add from list"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function OwnerLocationRow({
  loc,
  board,
  here,
  now,
  onReload,
  onPatch,
  say,
}: {
  loc: DispatchLocation;
  board: Board;
  here: Here;
  now: number;
  onReload: () => Promise<void>;
  onPatch: (l: DispatchLocation) => void;
  say: (m: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [planOpen, setPlanOpen] = useState(false);
  const dayType: SnowType = board.snowType ?? "light";

  function onPlanSaved(t: SnowType, geojson: PlanGeojson) {
    const types = Array.from(new Set([...(loc.plan_types ?? []), t]));
    onPatch({ ...loc, plan_types: types, plan: t === dayType ? geojson : loc.plan });
  }

  function onPlanDeleted(t: SnowType) {
    const types = (loc.plan_types ?? []).filter((x) => x !== t);
    onPatch({ ...loc, plan_types: types, plan: t === dayType ? null : loc.plan });
  }

  async function toggleStorm(t: SnowType) {
    const next = isActiveForType(loc, t) ? [...(loc.inactive_types ?? []), t] : (loc.inactive_types ?? []).filter((x) => x !== t);
    setBusy(true);
    try {
      const { location } = await apiJson<{ location: DispatchLocation }>(`/api/snow/dispatch/locations/${loc.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ inactive_types: next }),
      });
      onPatch({ ...location, photos: loc.photos, plan: loc.plan, plan_types: loc.plan_types });
    } catch (e) {
      say(errMsg(e));
    } finally {
      setBusy(false);
    }
  }

  async function assign(crewId: string) {
    setBusy(true);
    try {
      const c = board.crew.find((x) => x.id === crewId) ?? null;
      const { location } = await apiJson<{ location: DispatchLocation }>(`/api/snow/dispatch/locations/${loc.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ assigned_to: crewId || null, assigned_name: c?.name ?? null }),
      });
      onPatch(location);
    } catch (e) {
      say(errMsg(e));
    } finally {
      setBusy(false);
    }
  }

  async function reset() {
    setBusy(true);
    try {
      const { location } = await apiJson<{ location: DispatchLocation }>(`/api/snow/dispatch/locations/${loc.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "reset" }),
      });
      onPatch(location);
    } catch (e) {
      say(errMsg(e));
    } finally {
      setBusy(false);
    }
  }

  // Other routes this same spot (place) is on, and routes it could move/add to.
  const siblings = board.locations.filter((x) => x.place_id === loc.place_id && x.id !== loc.id);
  const onRouteIds = new Set(board.locations.filter((x) => x.place_id === loc.place_id).map((x) => x.route_id));
  const moveTargets = board.routes.filter((r) => !onRouteIds.has(r.id));
  const routeName = new Map(board.routes.map((r) => [r.id, r.name]));

  async function moveTo(routeId: number) {
    setBusy(true);
    try {
      await apiJson(`/api/snow/dispatch/locations/${loc.id}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ route_id: routeId }) });
      await onReload();
      say(`Moved to ${routeName.get(routeId) ?? "route"}.`);
    } catch (e) {
      say(errMsg(e));
      setBusy(false);
    }
  }

  async function remove() {
    // On other routes too → just take it off this one. Last copy → delete the whole spot (map + photos).
    const lastCopy = siblings.length === 0;
    if (lastCopy && typeof window !== "undefined" && !window.confirm(`Remove “${loc.name}”? It's only on this route, so this deletes the spot and its shared map and photos.`)) return;
    setBusy(true);
    try {
      if (lastCopy) await apiJson(`/api/snow/dispatch/places/${loc.place_id}`, { method: "DELETE" });
      else await apiJson(`/api/snow/dispatch/locations/${loc.id}`, { method: "DELETE" });
      await onReload();
    } catch (e) {
      say(errMsg(e));
      setBusy(false);
    }
  }

  async function addPhotos(fileList: FileList | null) {
    const files = Array.from(fileList ?? []);
    if (files.length === 0) return;
    setBusy(true);
    let photos = loc.photos ?? [];
    let failed = 0;
    try {
      for (const f of files) {
        if ((photos?.length ?? 0) >= MAX_PHOTOS_PER_LOCATION) {
          failed++;
          continue;
        }
        try {
          const blob = await shrinkPhoto(f);
          const fd = new FormData();
          fd.append("photo", blob, "photo.jpg");
          const res = await apiJson<{ photos: LocationPhoto[] }>(`/api/snow/dispatch/locations/${loc.id}/photos`, { method: "POST", body: fd });
          photos = res.photos;
        } catch {
          failed++;
        }
      }
      onPatch({ ...loc, photos });
      if (failed) say(`${failed} photo${failed === 1 ? "" : "s"} couldn't be added.`);
    } finally {
      setBusy(false);
    }
  }

  async function removePhoto(photoId: number) {
    setBusy(true);
    try {
      const res = await apiJson<{ photos: LocationPhoto[] }>(`/api/snow/dispatch/locations/${loc.id}/photos/${photoId}`, { method: "DELETE" });
      onPatch({ ...loc, photos: res.photos });
    } catch (e) {
      say(errMsg(e));
    } finally {
      setBusy(false);
    }
  }

  const photoCount = loc.photos?.length ?? 0;

  return (
    <div className={s.ownerLoc} data-testid="dispatch-owner-loc">
      <div className={s.ownerLocTop}>
        <span className={`${s.stChip} ${statusClass[loc.status]}`}>{STATUS_LABEL[loc.status]}</span>
        <span className={s.locName}>{loc.name}</span>
        <TimeChip loc={loc} now={now} />
      </div>
      {loc.address && (
        <a className={s.locAddr} href={mapsLink(loc)} target="_blank" rel="noreferrer">
          📍 {loc.address}
        </a>
      )}
      {siblings.length > 0 && (
        <p className={s.alsoOn} data-testid="dispatch-also-on">
          Shared spot · also on {siblings.map((x) => routeName.get(x.route_id) ?? "route").join(", ")}. The map &amp; photos are the same on each.
        </p>
      )}
      {loc.notes && <p className={s.locNotes}>{loc.notes}</p>}
      <PhotoThumbs photos={loc.photos} onRemove={(id) => void removePhoto(id)} />
      <div className={s.stormRow} role="group" aria-label={`Storms to plow ${loc.name}`}>
        <span className={s.stormLabel}>Plow in:</span>
        {SNOW_TYPES.map((t) => {
          const on = isActiveForType(loc, t);
          return (
            <button
              key={t}
              type="button"
              className={`${s.stormChip} ${on ? s.stormOn : ""}`}
              disabled={busy}
              aria-pressed={on}
              onClick={() => void toggleStorm(t)}
              data-testid={`dispatch-storm-${t}`}
            >
              {on ? "✓ " : ""}
              {SNOW_TYPE_LABEL[t]}
            </button>
          );
        })}
      </div>
      <div className={s.ownerLocBtns}>
        <select aria-label={`Assign ${loc.name}`} disabled={busy} value={loc.assigned_to ?? ""} onChange={(e) => void assign(e.target.value)} data-testid="dispatch-assign-one">
          <option value="">Unassigned</option>
          {board.crew.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </select>
        {photoCount < MAX_PHOTOS_PER_LOCATION && (
          <label className={g.linkbtn} data-testid="dispatch-owner-addphoto">
            + Photo
            <input type="file" accept="image/*" multiple hidden disabled={busy} onChange={(e) => { void addPhotos(e.target.files); e.target.value = ""; }} />
          </label>
        )}
        <button type="button" className={g.linkbtn} disabled={busy} onClick={() => setEditing(true)} data-testid="dispatch-edit-loc">
          Edit
        </button>
        <button type="button" className={g.linkbtn} disabled={busy} onClick={() => setPlanOpen(true)} data-testid="dispatch-plan-open">
          🗺 Plow plan{(loc.plan_types?.length ?? 0) > 0 ? ` (${loc.plan_types!.length})` : ""}
        </button>
        {loc.status !== "todo" && (
          <button type="button" className={g.linkbtn} disabled={busy} onClick={() => void reset()}>
            Reset
          </button>
        )}
        {moveTargets.length > 0 && (
          <select
            className={s.moveSel}
            value=""
            disabled={busy}
            onChange={(e) => {
              const v = Number(e.target.value);
              if (v) void moveTo(v);
              e.target.value = "";
            }}
            aria-label={`Move ${loc.name} to another route`}
            data-testid="dispatch-move-loc"
          >
            <option value="">Move to…</option>
            {moveTargets.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}
              </option>
            ))}
          </select>
        )}
        <button type="button" className={g.linkbtn} disabled={busy} onClick={() => void remove()} data-testid="dispatch-del-loc">
          {siblings.length > 0 ? "Remove here" : "Remove"}
        </button>
      </div>
      {editing && <EditLocationModal loc={loc} onPatch={onPatch} say={say} onClose={() => setEditing(false)} />}
      {planOpen && <PlowPlanModal loc={loc} canEdit dayType={dayType} here={here} say={say} onClose={() => setPlanOpen(false)} onSaved={onPlanSaved} onDeleted={onPlanDeleted} />}
    </div>
  );
}

/** A spot's details in a focused window: rename, fix the address (re-pins the map), edit notes. */
/**
 * One aerial map with every spot and its plow plan for the current storm type — the master overview.
 * Read-only: it draws from the board that's already loaded, so no extra fetch. Strokes use the same
 * translucent pane trick as the per-spot editor, so overlaps stay uniform.
 */
function MasterMapModal({ board, here, onClose }: { board: Board; here: Here; onClose: () => void }) {
  const boxRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<{ remove: () => void } | null>(null);
  // Snapshot the board at open so a 15s poll doesn't tear the map down and rebuild it.
  const dataRef = useRef({ locs: board.locations, here });
  const [state, setState] = useState<"loading" | "ready" | "empty" | "error">("loading");

  const located = board.locations.filter((l) => l.lat !== null && l.lng !== null);
  const withPlans = located.filter((l) => (l.plan?.features?.length ?? 0) > 0).length;
  const stormLabel = SNOW_TYPE_LABEL[board.snowType ?? "light"];

  useEffect(() => {
    const locs = dataRef.current.locs.filter((l) => l.lat !== null && l.lng !== null);
    const here0 = dataRef.current.here;
    if (locs.length === 0) {
      setState("empty");
      return;
    }
    let cancelled = false;
    const planLayers: { layer: { setStyle?: (o: unknown) => void }; meters: number }[] = [];
    void (async () => {
      try {
        const L = (await loadLeaflet()) as LeafletNS;
        if (cancelled || !boxRef.current) return;
        // Give the map a view before adding any layer — Leaflet throws "set map center and zoom first"
        // otherwise. fitBounds at the end tightens it to show every spot.
        const map = L.map(boxRef.current, { zoomControl: true }).setView([locs[0].lat as number, locs[0].lng as number], 15);
        addAerial(L, map);
        (map as unknown as { createPane: (n: string) => void }).createPane("plowAll");
        const pane = (map as unknown as { getPane: (n: string) => HTMLElement | undefined }).getPane("plowAll");
        if (pane) {
          pane.style.opacity = String(PLOW_OPACITY);
          pane.style.zIndex = "350";
        }
        const renderer = (L as unknown as { svg: (o: unknown) => unknown }).svg({ pane: "plowAll" });
        const bounds: [number, number][] = [];
        for (const l of locs) {
          const lat = l.lat as number;
          const lng = l.lng as number;
          bounds.push([lat, lng]);
          const fc = l.plan;
          if (fc?.features) {
            for (const f of fc.features) {
              const ll =
                f.geometry.type === "LineString"
                  ? f.geometry.coordinates.map(([lo, la]) => [la, lo])
                  : f.geometry.coordinates[0].map(([lo, la]) => [la, lo]);
              const style = { color: f.properties.color, weight: weightPx(f.properties.width, map as unknown as LMap), opacity: 1, lineCap: "round", lineJoin: "round", renderer };
              const layer =
                f.geometry.type === "LineString"
                  ? (L.polyline(ll, style) as { addTo: (m: unknown) => void; setStyle?: (o: unknown) => void })
                  : (L.polygon(ll, { ...style, fillOpacity: 0.5 }) as { addTo: (m: unknown) => void; setStyle?: (o: unknown) => void });
              layer.addTo(map);
              planLayers.push({ layer, meters: f.properties.width });
            }
          }
          const color = l.status === "done" ? "#34c759" : l.status === "in_progress" ? "#0a84ff" : "#ff9f0a";
          const dot = L.circleMarker([lat, lng], { radius: 6, color: "#fff", weight: 2, fillColor: color, fillOpacity: 1 }) as { addTo: (m: unknown) => void; bindTooltip: (t: string, o?: unknown) => void };
          dot.addTo(map);
          dot.bindTooltip(l.name, { direction: "top" });
        }
        if (here0) L.circleMarker([here0.lat, here0.lng], { radius: 7, color: "#fff", weight: 3, fillColor: "#0a84ff", fillOpacity: 1, interactive: false }).addTo(map);
        (map as unknown as { fitBounds: (b: unknown, o?: unknown) => void }).fitBounds(bounds, { padding: [40, 40], maxZoom: 19 });
        const restyle = () => {
          for (const p of planLayers) p.layer.setStyle?.({ weight: weightPx(p.meters, map as unknown as LMap) });
        };
        (map as { on: (e: string, cb: () => void) => void }).on("zoomend", restyle);
        mapRef.current = map as unknown as { remove: () => void };
        setState("ready");
        setTimeout(() => (map as unknown as { invalidateSize: (o?: unknown) => void }).invalidateSize({ animate: false }), 60);
      } catch {
        if (!cancelled) setState("error");
      }
    })();
    return () => {
      cancelled = true;
      mapRef.current?.remove();
      mapRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className={s.modal} role="dialog" aria-modal="true" aria-label="Master plow map" onClick={onClose} data-testid="dispatch-master-modal">
      <div className={`${s.modalCard} ${s.modalWide}`} onClick={(e) => e.stopPropagation()}>
        <div className={s.modalHead}>
          <h4>Master plow map</h4>
          <button type="button" className={s.modalClose} onClick={onClose} aria-label="Close" data-testid="dispatch-master-close">
            ×
          </button>
        </div>
        <p className={s.pinLine} data-testid="dispatch-master-legend">
          Every spot&rsquo;s {stormLabel.toLowerCase()} plow plan on one map. {located.length} spot{located.length === 1 ? "" : "s"} pinned · {withPlans} with a plan drawn. Pins: amber = to&nbsp;do, blue = in&nbsp;progress, green = done.
        </p>
        {state === "empty" ? (
          <p className={s.pinLine}>No spots have a map pin yet. Add an address on a spot (Edit → Find on map) so it shows here.</p>
        ) : state === "error" ? (
          <p className={s.formErr}>Couldn&rsquo;t load the map. Check your connection and try again.</p>
        ) : (
          <div ref={boxRef} className={s.planMap} data-testid="dispatch-master-map" />
        )}
      </div>
    </div>
  );
}

const BOZEMAN = { lat: 45.679, lng: -111.038 };

/** A small aerial map with a draggable marker — tap or drag to set a spot's pin. */
function AerialPinMap({ value, onChange }: { value: { lat: number; lng: number } | null; onChange: (ll: { lat: number; lng: number }) => void }) {
  const boxRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<{ remove: () => void } | null>(null);
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const L = (await loadLeaflet()) as LeafletNS;
        if (cancelled || !boxRef.current) return;
        const start = value ?? BOZEMAN;
        const map = L.map(boxRef.current, { zoomControl: true }).setView([start.lat, start.lng], value ? 19 : 15);
        addAerial(L, map);
        const icon = L.divIcon({ className: s.pinMarker, html: "", iconSize: [22, 22], iconAnchor: [11, 11] });
        const marker = L.marker([start.lat, start.lng], { draggable: true, icon }).addTo(map);
        marker.on("dragend", () => {
          const ll = marker.getLatLng();
          onChange({ lat: ll.lat, lng: ll.lng });
        });
        map.on("click", (e: { latlng: { lat: number; lng: number } }) => {
          marker.setLatLng(e.latlng);
          onChange({ lat: e.latlng.lat, lng: e.latlng.lng });
        });
        mapRef.current = map;
        setTimeout(() => (map as unknown as { invalidateSize: () => void }).invalidateSize(), 60);
      } catch {
        /* if the map can't load, the address field still works */
      }
    })();
    return () => {
      cancelled = true;
      mapRef.current?.remove();
      mapRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return <div ref={boxRef} className={s.pinMap} data-testid="dispatch-spot-pinmap" />;
}

function EditLocationModal({ loc, onPatch, say, onClose }: { loc: DispatchLocation; onPatch: (l: DispatchLocation) => void; say: (m: string) => void; onClose: () => void }) {
  const [name, setName] = useState(loc.name);
  const [address, setAddress] = useState(loc.address ?? "");
  const [notes, setNotes] = useState(loc.notes ?? "");
  const [pin, setPin] = useState<{ lat: number; lng: number } | null>(loc.lat !== null && loc.lng !== null ? { lat: loc.lat, lng: loc.lng } : null);
  const [pinTouched, setPinTouched] = useState(false);
  const [mapOpen, setMapOpen] = useState(false);
  const [geoBusy, setGeoBusy] = useState(false);
  const [geoMsg, setGeoMsg] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = prev;
    };
  }, [onClose]);

  async function findOnMap() {
    if (!address.trim()) return;
    setGeoBusy(true);
    setGeoMsg("");
    try {
      const hit = await geocodeAddress(address);
      setPin(hit);
      if (hit) setPinTouched(true);
      setGeoMsg(hit ? "Pin updated from address ✓ — fine-tune it on the map below if needed." : "Couldn't place that address — it'll still be saved as text.");
    } finally {
      setGeoBusy(false);
    }
  }

  async function save() {
    if (!name.trim()) return;
    setSaving(true);
    try {
      const addr = address.trim();
      const body: Record<string, unknown> = { name: name.trim(), notes: notes.trim() || null };
      const addrChanged = addr !== (loc.address ?? "");
      if (addrChanged) body.address = addr || null;
      // Figure out the pin to save. If the owner moved it on the map (pinTouched), that wins.
      let pinNow = pin;
      if (addrChanged && addr && !pinTouched) {
        try {
          pinNow = (await geocodeAddress(addr)) ?? pinNow;
        } catch {
          /* geocode is best-effort */
        }
      }
      if (addrChanged || pinTouched) {
        const keepPin = addrChanged ? !!addr : true; // clearing the address drops the pin
        body.lat = keepPin ? pinNow?.lat ?? null : null;
        body.lng = keepPin ? pinNow?.lng ?? null : null;
      }
      const { location } = await apiJson<{ location: DispatchLocation }>(`/api/snow/dispatch/locations/${loc.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      onPatch({ ...location, photos: loc.photos });
      onClose();
      say("Spot updated.");
    } catch (e) {
      say(errMsg(e));
      setSaving(false);
    }
  }

  return (
    <div className={s.modal} role="dialog" aria-modal="true" aria-label={`Edit ${loc.name}`} onClick={onClose} data-testid="dispatch-edit-modal">
      <div className={s.modalCard} onClick={(e) => e.stopPropagation()}>
        <div className={s.modalHead}>
          <h4>Edit spot</h4>
          <button type="button" className={s.modalClose} onClick={onClose} aria-label="Close" data-testid="dispatch-edit-close">
            ×
          </button>
        </div>

        <label className={g.lbl} htmlFor={`edit-name-${loc.id}`}>
          Name on this route
        </label>
        <input id={`edit-name-${loc.id}`} type="text" maxLength={160} value={name} onChange={(e) => setName(e.target.value)} />

        <label className={g.lbl} htmlFor={`edit-addr-${loc.id}`}>
          Address <span className={s.sharedTag}>shared across routes</span>
        </label>
        <div className={s.addrRow}>
          <input
            id={`edit-addr-${loc.id}`}
            type="text"
            maxLength={200}
            value={address}
            onChange={(e) => {
              setAddress(e.target.value);
              setGeoMsg("");
            }}
            placeholder="123 N Rouse Ave, Bozeman MT"
          />
          <button type="button" className={`${g.btn} ${g.sec}`} disabled={geoBusy || !address.trim()} onClick={() => void findOnMap()} data-testid="dispatch-edit-geocode">
            {geoBusy ? "Finding…" : "Find on map"}
          </button>
        </div>
        {geoMsg && <p className={s.pinLine}>{geoMsg}</p>}

        <button type="button" className={`${g.btn} ${g.sec}`} onClick={() => setMapOpen((v) => !v)} data-testid="dispatch-edit-adjustpin">
          {mapOpen ? "Hide map" : pin ? "Adjust pin on map" : "Set pin on map"}
        </button>
        {mapOpen && (
          <>
            <p className={s.pinLine}>Tap the map to drop the pin, or drag it. The aerial view makes it easy to land on the right driveway or lot.</p>
            <AerialPinMap
              value={pin}
              onChange={(ll) => {
                setPin(ll);
                setPinTouched(true);
                setGeoMsg("Pin set from the map ✓");
              }}
            />
            {pin && (
              <p className={s.pinLine}>
                Pin: {pin.lat.toFixed(5)}, {pin.lng.toFixed(5)}
              </p>
            )}
          </>
        )}

        <label className={g.lbl} htmlFor={`edit-notes-${loc.id}`}>
          Notes
        </label>
        <textarea id={`edit-notes-${loc.id}`} rows={3} maxLength={500} value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="e.g. Plow the driveway, not the alley. Gate code 0107." />

        <div className={s.actions}>
          <button type="button" className={g.btn} disabled={saving || !name.trim()} onClick={() => void save()} data-testid="dispatch-edit-save">
            {saving ? "Saving…" : "Save changes"}
          </button>
          <button type="button" className={`${g.btn} ${g.sec}`} disabled={saving} onClick={onClose}>
            Cancel
          </button>
        </div>
        <p className={s.pinLine}>Photos are managed from the spot itself, below.</p>
      </div>
    </div>
  );
}
