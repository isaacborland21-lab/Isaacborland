"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import g from "../graffiti/graffiti.module.css";
import s from "./snow.module.css";
import { apiJson } from "../graffiti/clientUtil";
import { SnowRoute, fmtDistance, metersBetween } from "@/lib/snow";
import {
  Crew,
  DispatchLocation,
  DispatchRoute,
  DispatchStatus,
  Progress,
  STATUS_LABEL,
  progressOf,
  sortByPosition,
  sortForCrew,
} from "@/lib/snowDispatch";
import { errMsg } from "./pdf";

// Snow dispatch: assign plow locations to crew and track what's done. Lives in the Snow tab.
// Crew see "My snow list" — their spots, tap Start / Done, open the map. The owner sees the whole board:
// every route with its progress, who has how many, and the controls to import locations and assign them.

type Here = { lat: number; lng: number; acc: number } | null;
type Board = { routes: DispatchRoute[]; locations: DispatchLocation[]; crew: Crew[]; owner: boolean; canManage: boolean };
type OpenMap = (pdfRouteId: string, page: number | null) => void;

const statusClass: Record<DispatchStatus, string> = { todo: s.stTodo, in_progress: s.stProg, done: s.stDone };

export default function Dispatch({
  isOwner,
  here,
  pdfRoutes,
  onOpenMap,
  active = true,
}: {
  isOwner: boolean;
  here: Here;
  pdfRoutes: SnowRoute[];
  onOpenMap: OpenMap;
  active?: boolean;
}) {
  const [board, setBoard] = useState<Board | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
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

  function patchLocation(next: DispatchLocation) {
    setBoard((b) => (b ? { ...b, locations: b.locations.map((l) => (l.id === next.id ? next : l)) } : b));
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
    return <CrewList board={board} here={here} onOpenMap={onOpenMap} onPatch={patchLocation} say={say} toast={toast} onRefresh={load} />;
  }

  return (
    <div className={s.section} data-testid="dispatch-board">
      <div className={s.sectionHead}>
        <h3>Dispatch board</h3>
        <span className={s.headActions}>
          <button type="button" className={g.linkbtn} onClick={() => void load()} data-testid="dispatch-refresh">
            Refresh
          </button>
          <button type="button" className={g.linkbtn} onClick={() => setOpen((o) => !o)} aria-expanded={open}>
            {open ? "Hide" : "Show"}
          </button>
        </span>
      </div>
      <BoardSummary board={board} />
      {open && <OwnerBoard board={board} pdfRoutes={pdfRoutes} onReload={load} onOpenMap={onOpenMap} onPatch={patchLocation} say={say} locById={locById} />}
      {toast && (
        <div className={g.toast} role="status">
          {toast}
        </div>
      )}
    </div>
  );
}

function fmtTo(here: Here, l: DispatchLocation): string {
  if (!here || l.lat === null || l.lng === null) return "";
  return fmtDistance(metersBetween(here.lat, here.lng, l.lat, l.lng));
}

// ---------------- crew: my snow list ----------------

function CrewList({
  board,
  here,
  onOpenMap,
  onPatch,
  say,
  toast,
  onRefresh,
}: {
  board: Board;
  here: Here;
  onOpenMap: OpenMap;
  onPatch: (l: DispatchLocation) => void;
  say: (m: string) => void;
  toast: string | null;
  onRefresh: () => void;
}) {
  const pdfOf = useMemo(() => new Map(board.routes.map((r) => [r.id, r.pdf_route_id])), [board.routes]);
  const routeName = useMemo(() => new Map(board.routes.map((r) => [r.id, r.name])), [board.routes]);
  const mine = board.locations;
  const prog = progressOf(mine);

  if (mine.length === 0) return null; // nothing assigned yet: the crew member just sees the normal route viewer

  // group by route, each route's spots sorted (in progress, then to do, then done)
  const groups = sortByPosition(board.routes.filter((r) => mine.some((l) => l.route_id === r.id))).map((r) => ({
    route: r,
    locs: sortForCrew(mine.filter((l) => l.route_id === r.id)),
  }));

  return (
    <div className={s.section} data-testid="dispatch-mine">
      <div className={s.sectionHead}>
        <h3>My snow list</h3>
        <span className={s.headActions}>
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
              pdfRouteId={pdfOf.get(l.route_id) ?? null}
              routeLabel={routeName.get(l.route_id) ?? ""}
              onOpenMap={onOpenMap}
              onPatch={onPatch}
              say={say}
              showAssignee={false}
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

/** One spot with its status buttons. The crew tap Start / Done; everyone can open the map if it's linked. */
function LocationRow({
  loc,
  dist,
  pdfRouteId,
  onOpenMap,
  onPatch,
  say,
  showAssignee,
}: {
  loc: DispatchLocation;
  dist: string;
  pdfRouteId: string | null;
  routeLabel: string;
  onOpenMap: OpenMap;
  onPatch: (l: DispatchLocation) => void;
  say: (m: string) => void;
  showAssignee: boolean;
}) {
  const [busy, setBusy] = useState(false);

  async function act(action: "start" | "finish" | "reopen") {
    setBusy(true);
    try {
      const { location } = await apiJson<{ location: DispatchLocation }>(`/api/snow/dispatch/locations/${loc.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action }),
      });
      onPatch(location);
    } catch (e) {
      say(errMsg(e));
    } finally {
      setBusy(false);
    }
  }

  const canMap = !!pdfRouteId;
  return (
    <div className={`${s.locRow} ${loc.status === "done" ? s.locDone : ""}`} data-testid="dispatch-loc">
      <div className={s.locMain}>
        <span className={`${s.stChip} ${statusClass[loc.status]}`}>{STATUS_LABEL[loc.status]}</span>
        <span className={s.locName}>{loc.name}</span>
      </div>
      <div className={s.locMeta}>
        {showAssignee && loc.assigned_name && <span className={s.locWho}>{loc.assigned_name}</span>}
        {dist && <span className={s.locDist}>{dist}</span>}
        {loc.status === "done" && loc.done_by_name && <span className={s.locWho}>by {loc.done_by_name}</span>}
      </div>
      <div className={s.locBtns}>
        {loc.status === "todo" && (
          <button type="button" className={`${g.btn} ${g.sec}`} disabled={busy} onClick={() => void act("start")} data-testid="dispatch-start">
            Start
          </button>
        )}
        {loc.status !== "done" && (
          <button type="button" className={g.btn} disabled={busy} onClick={() => void act("finish")} data-testid="dispatch-done">
            Done
          </button>
        )}
        {loc.status === "done" && (
          <button type="button" className={`${g.btn} ${g.sec}`} disabled={busy} onClick={() => void act("reopen")} data-testid="dispatch-reopen">
            Reopen
          </button>
        )}
        {canMap && (
          <button type="button" className={`${g.btn} ${g.sec}`} onClick={() => onOpenMap(pdfRouteId!, loc.pdf_page)} data-testid="dispatch-map">
            Map
          </button>
        )}
      </div>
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

// ---------------- owner board ----------------

function OwnerBoard({
  board,
  pdfRoutes,
  onReload,
  onOpenMap,
  onPatch,
  say,
  locById,
}: {
  board: Board;
  pdfRoutes: SnowRoute[];
  onReload: () => Promise<void>;
  onOpenMap: OpenMap;
  onPatch: (l: DispatchLocation) => void;
  say: (m: string) => void;
  locById: Map<number, DispatchLocation>;
}) {
  const [newName, setNewName] = useState("");
  const [newPdf, setNewPdf] = useState("");
  const [adding, setAdding] = useState(false);

  async function addRoute() {
    if (!newName.trim()) return;
    setAdding(true);
    try {
      await apiJson("/api/snow/dispatch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: newName, pdf_route_id: newPdf || undefined }),
      });
      setNewName("");
      setNewPdf("");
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
        <RouteCard key={route.id} route={route} board={board} pdfRoutes={pdfRoutes} onReload={onReload} onOpenMap={onOpenMap} onPatch={onPatch} say={say} />
      ))}

      <div className={s.box}>
        <h4>Add a route</h4>
        <label className={g.lbl} htmlFor="disp-new-name">
          Route name
        </label>
        <input id="disp-new-name" type="text" maxLength={80} placeholder="e.g. SR Mag route" value={newName} onChange={(e) => setNewName(e.target.value)} />
        {pdfRoutes.length > 0 && (
          <>
            <label className={g.lbl} htmlFor="disp-new-pdf">
              Link a route map (optional)
            </label>
            <select id="disp-new-pdf" value={newPdf} onChange={(e) => setNewPdf(e.target.value)}>
              <option value="">No map</option>
              {pdfRoutes.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name}
                </option>
              ))}
            </select>
          </>
        )}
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
  pdfRoutes,
  onReload,
  onOpenMap,
  onPatch,
  say,
}: {
  route: DispatchRoute;
  board: Board;
  pdfRoutes: SnowRoute[];
  onReload: () => Promise<void>;
  onOpenMap: OpenMap;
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
  const pdf = pdfRoutes.find((r) => r.id === route.pdf_route_id) ?? null;

  const [linking, setLinking] = useState(false);

  async function linkMap(pdfRouteId: string) {
    setLinking(true);
    try {
      await apiJson(`/api/snow/dispatch/routes/${route.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pdf_route_id: pdfRouteId || null }),
      });
      await onReload();
      say(pdfRouteId ? "Map linked — matching pages filled in." : "Map unlinked.");
    } catch (e) {
      say(errMsg(e));
    } finally {
      setLinking(false);
    }
  }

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

  async function importList() {
    if (!paste.trim()) return;
    setImporting(true);
    try {
      const r = await apiJson<{ added: number }>(`/api/snow/dispatch/routes/${route.id}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: paste, match: !!route.pdf_route_id }),
      });
      setPaste("");
      await onReload();
      say(`Added ${r.added} location${r.added === 1 ? "" : "s"}.`);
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
      </div>
      <ProgressBar p={prog} />

      <div className={s.assignRow}>
        <label className={g.lbl} htmlFor={`disp-map-${route.id}`}>
          Route map
        </label>
        {pdfRoutes.length > 0 ? (
          <select
            id={`disp-map-${route.id}`}
            disabled={linking}
            value={route.pdf_route_id ?? ""}
            onChange={(e) => void linkMap(e.target.value)}
            data-testid="dispatch-link-map"
          >
            <option value="">No map</option>
            {pdfRoutes.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}
              </option>
            ))}
          </select>
        ) : (
          <p className={s.pinLine}>Upload route-map PDFs under “Manage routes” to link one here.</p>
        )}
        {pdf && <p className={s.pinLine}>Crews open {pdf.name} from the Map button.</p>}
      </div>

      <div className={s.assignRow}>
        <label className={g.lbl} htmlFor={`disp-assign-${route.id}`}>
          Give whole route to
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
            <OwnerLocationRow key={l.id} loc={l} route={route} board={board} onReload={onReload} onOpenMap={onOpenMap} onPatch={onPatch} say={say} />
          ))}
          <label className={g.lbl} htmlFor={`disp-paste-${route.id}`}>
            Add locations (one per line)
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
              {importing ? "Adding…" : "Add locations"}
            </button>
            <button type="button" className={`${g.btn} ${g.danger}`} onClick={() => void removeRoute()} data-testid="dispatch-del-route">
              {confirmDel ? "Tap again to delete route" : "Delete route"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function OwnerLocationRow({
  loc,
  route,
  board,
  onReload,
  onOpenMap,
  onPatch,
  say,
}: {
  loc: DispatchLocation;
  route: DispatchRoute;
  board: Board;
  onReload: () => Promise<void>;
  onOpenMap: OpenMap;
  onPatch: (l: DispatchLocation) => void;
  say: (m: string) => void;
}) {
  const [busy, setBusy] = useState(false);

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

  async function setPage(raw: string) {
    const page = raw.trim() === "" ? null : Math.max(1, Math.round(Number(raw)));
    if (page !== null && !Number.isFinite(page)) return;
    setBusy(true);
    try {
      const { location } = await apiJson<{ location: DispatchLocation }>(`/api/snow/dispatch/locations/${loc.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pdf_page: page }),
      });
      onPatch(location);
    } catch (e) {
      say(errMsg(e));
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    setBusy(true);
    try {
      await apiJson(`/api/snow/dispatch/locations/${loc.id}`, { method: "DELETE" });
      await onReload();
    } catch (e) {
      say(errMsg(e));
      setBusy(false);
    }
  }

  return (
    <div className={s.ownerLoc} data-testid="dispatch-owner-loc">
      <div className={s.ownerLocTop}>
        <span className={`${s.stChip} ${statusClass[loc.status]}`}>{STATUS_LABEL[loc.status]}</span>
        <span className={s.locName}>{loc.name}</span>
        {route.pdf_route_id && (
          <span className={s.ownerLocPage}>
            <label htmlFor={`disp-page-${loc.id}`}>p.</label>
            <input
              id={`disp-page-${loc.id}`}
              type="number"
              min={1}
              inputMode="numeric"
              disabled={busy}
              defaultValue={loc.pdf_page ?? ""}
              key={loc.pdf_page ?? "none"}
              placeholder="—"
              aria-label={`Map page for ${loc.name}`}
              onBlur={(e) => {
                const v = e.target.value.trim();
                if (v === String(loc.pdf_page ?? "")) return;
                void setPage(v);
              }}
              data-testid="dispatch-page-input"
            />
            {loc.pdf_page && (
              <button type="button" className={g.linkbtn} onClick={() => onOpenMap(route.pdf_route_id!, loc.pdf_page)}>
                open
              </button>
            )}
          </span>
        )}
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
        {loc.status !== "todo" && (
          <button type="button" className={g.linkbtn} disabled={busy} onClick={() => void reset()}>
            Reset
          </button>
        )}
        <button type="button" className={g.linkbtn} disabled={busy} onClick={() => void remove()} data-testid="dispatch-del-loc">
          Remove
        </button>
      </div>
    </div>
  );
}
