"use client";

// The Manage view of the dispatch board, in two tabs:
//  - Order & timing: each route's stops in plowing order, a "find a shorter order" button, when the route starts
//    and when a stop has to be done by.
//  - Locations: every spot once, with its address and pin, where to push the snow, notes, photos and routes.

import { useEffect, useMemo, useRef, useState } from "react";
import g from "../graffiti/graffiti.module.css";
import s from "./snow.module.css";
import { Caret, Expand, TabInk } from "../motion";
import { useSwipeClose } from "../swipeClose";
import { apiJson, geocodeAddress, shrinkPhoto } from "../graffiti/clientUtil";
import { fmtTime, optimizeOrder, pathMeters } from "@/lib/snowRouteOrder";
import { DispatchLocation, DispatchRoute, LocationPhoto, MAX_PHOTOS_PER_LOCATION, PlanGeojson, STATUS_LABEL, SnowType, fmtDuration, progressOf, sortByPosition, totalDoneMs } from "@/lib/snowDispatch";
import { AerialPinMap, Board, Here, PhotoThumbs, PlowPlanModal, ProgressBar, errMsg, mapsLink, statusClass } from "./Dispatch";

type Common = { board: Board; onReload: () => Promise<void>; say: (m: string) => void };
type Patch = (l: DispatchLocation) => void;

const send = <T,>(url: string, method: string, body?: unknown) =>
  apiJson<T>(url, { method, ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }) });
const miles = (m: number) => `${(m / 1609.344).toFixed(1)} mi`;
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

export function ManageView({ board, here, onPatch, onReload, say }: Common & { here: Here; onPatch: Patch }) {
  const [tab, setTab] = useState<"order" | "places">("order");
  return (
    <div data-testid="dispatch-owner">
      <div className={`${s.viewToggle} ${s.manageTabs}`} role="group" aria-label="Manage">
        <button type="button" className={tab === "order" ? s.viewOn : ""} aria-pressed={tab === "order"} onClick={() => setTab("order")} data-testid="manage-tab-order">
          Order &amp; timing
        </button>
        <button type="button" className={tab === "places" ? s.viewOn : ""} aria-pressed={tab === "places"} onClick={() => setTab("places")} data-testid="manage-tab-places">
          Locations
        </button>
        <TabInk on={tab} />
      </div>
      {tab === "order" ? <OrderTab board={board} onReload={onReload} say={say} /> : <PlacesTab board={board} here={here} onPatch={onPatch} onReload={onReload} say={say} />}
    </div>
  );
}

// ---------------- order & timing ----------------

function OrderTab({ board, onReload, say }: Common) {
  const [newName, setNewName] = useState("");
  const [busy, setBusy] = useState(false);
  const routes = sortByPosition(board.routes);

  async function addRoute() {
    if (!newName.trim()) return;
    setBusy(true);
    try {
      await send("/api/snow/dispatch", "POST", { name: newName });
      setNewName("");
      await onReload();
      say("Route added.");
    } catch (e) {
      say(errMsg(e));
    } finally {
      setBusy(false);
    }
  }

  async function moveRoute(i: number, by: -1 | 1) {
    const next = [...routes];
    const [r] = next.splice(i, 1);
    next.splice(i + by, 0, r);
    setBusy(true);
    try {
      await Promise.all(next.map((x, position) => (x.position === position ? null : send(`/api/snow/dispatch/routes/${x.id}`, "PUT", { position }))));
      await onReload();
    } catch (e) {
      say(errMsg(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <p className={s.progSub}>Put each route&rsquo;s stops in the order you plow them, and set when it starts. The crew sees this order and these times.</p>
      {routes.map((r, i) => (
        <RouteOrderCard key={r.id} route={r} board={board} onReload={onReload} say={say} onUp={i > 0 && !busy ? () => void moveRoute(i, -1) : null} onDown={i < routes.length - 1 && !busy ? () => void moveRoute(i, 1) : null} />
      ))}
      <div className={s.box}>
        <h4>Add a route</h4>
        <label className={g.lbl} htmlFor="disp-new-name">
          Route name
        </label>
        <input id="disp-new-name" type="text" maxLength={80} placeholder="e.g. SR Mag route" value={newName} onChange={(e) => setNewName(e.target.value)} />
        <button type="button" className={`${g.btn} ${g.block}`} style={{ marginTop: 12 }} disabled={busy || !newName.trim()} onClick={() => void addRoute()} data-testid="dispatch-add-route">
          Add route
        </button>
      </div>
    </>
  );
}

/** A time box that saves when you leave it, not on every turn of the phone's time wheel. */
function TimeField({ label, value, onSave, testid }: { label: string; value: string | null | undefined; onSave: (t: string | null) => Promise<void>; testid: string }) {
  const [t, setT] = useState(value ?? "");
  const editing = useRef(false);
  useEffect(() => {
    if (!editing.current) setT(value ?? "");
  }, [value]);
  return (
    <span className={s.timeField}>
      <input
        type="time"
        aria-label={label}
        value={t}
        onFocus={() => (editing.current = true)}
        onChange={(e) => setT(e.target.value)}
        onBlur={() => {
          editing.current = false;
          if (t !== (value ?? "")) void onSave(t || null);
        }}
        data-testid={testid}
      />
      {value && (
        <button type="button" className={s.assigneeX} aria-label={`Clear: ${label}`} onClick={() => void onSave(null)}>
          ×
        </button>
      )}
    </span>
  );
}

function RouteOrderCard({ route, board, onReload, say, onUp, onDown }: Common & { route: DispatchRoute; onUp: (() => void) | null; onDown: (() => void) | null }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState(route.name);
  const [confirmDel, setConfirmDel] = useState(false);
  const saved = useMemo(() => sortByPosition(board.locations.filter((l) => l.route_id === route.id)), [board.locations, route.id]);
  // `mine`: moves made here that the server hasn't confirmed yet. `idea`: a shorter order waiting for a yes or no.
  const [mine, setMine] = useState<number[] | null>(null);
  const [idea, setIdea] = useState<number[] | null>(null);
  const timer = useRef<number | null>(null);
  const waiting = useRef<number[] | null>(null);

  useEffect(() => setName(route.name), [route.name]);

  const inOrder = (ids: number[] | null) => {
    if (!ids) return saved;
    const by = new Map(saved.map((l) => [l.id, l]));
    const known = ids.map((id) => by.get(id)).filter((l): l is DispatchLocation => !!l);
    return [...known, ...saved.filter((l) => !ids.includes(l.id))];
  };
  const current = inOrder(mine);
  const locs = idea ? inOrder(idea) : current;
  const prog = progressOf(saved);
  const logged = totalDoneMs(saved);
  const onlyHere = saved.filter((l) => !board.locations.some((o) => o.place_id === l.place_id && o.route_id !== route.id)).length;
  const noPin = saved.filter((l) => l.lat === null || l.lng === null).length;

  async function saveOrder() {
    const order = waiting.current;
    if (!order) return;
    waiting.current = null;
    if (timer.current) window.clearTimeout(timer.current);
    try {
      await send(`/api/snow/dispatch/routes/${route.id}`, "PUT", { order });
      await onReload();
    } catch (e) {
      say(errMsg(e));
    }
    if (!waiting.current) setMine(null); // unless they've moved something else since
  }
  const saveRef = useRef(saveOrder);
  saveRef.current = saveOrder;
  useEffect(() => () => void saveRef.current(), []); // leaving the tab right after a move still saves it

  function setOrder(ids: number[], now = false) {
    setMine(ids);
    waiting.current = ids;
    if (timer.current) window.clearTimeout(timer.current);
    if (now) void saveRef.current();
    else timer.current = window.setTimeout(() => void saveRef.current(), 700); // several quick taps, one save
  }
  function move(from: number, to: number) {
    const ids = current.map((l) => l.id);
    const [x] = ids.splice(from, 1);
    ids.splice(to, 0, x);
    setOrder(ids);
  }
  function optimize() {
    const ids = optimizeOrder(current);
    if (ids.every((id, i) => id === current[i].id)) say("This is already the shortest order I can find.");
    else setIdea(ids);
  }

  async function run(job: () => Promise<unknown>, done: string) {
    try {
      await job();
      await onReload();
      say(done);
    } catch (e) {
      say(errMsg(e));
    }
  }
  async function rename() {
    const next = name.trim();
    if (!next || next === route.name) return setName(route.name);
    await run(() => send(`/api/snow/dispatch/routes/${route.id}`, "PUT", { name: next }), "Route renamed.");
  }
  function removeRoute() {
    if (!confirmDel) {
      setConfirmDel(true);
      window.setTimeout(() => setConfirmDel(false), 8000);
      return;
    }
    void run(() => send(`/api/snow/dispatch/routes/${route.id}`, "DELETE"), `${route.name} deleted.`);
  }

  return (
    <div className={s.box} data-testid="dispatch-route">
      <div className={s.routeCardHead}>
        <button type="button" className={s.routeCardName} onClick={() => setOpen((x) => !x)} aria-expanded={open} data-testid="manage-route-toggle">
          <span className={s.locCaret}>
            <Caret open={open} />
          </span>{" "}
          {route.name}
        </button>
        <span className={s.progNums}>
          {prog.done}/{prog.total}
        </span>
      </div>
      <p className={s.pinLine}>
        {plural(saved.length, "stop")}
        {route.start_time ? ` · starts ${fmtTime(route.start_time)}` : ""}
        {pathMeters(current) > 0 ? ` · ${miles(pathMeters(current))} between stops` : ""}
      </p>
      <ProgressBar p={prog} />

      <Expand open={open}>
        <div className={s.manageBodyGap}>
          <div className={s.timeRow}>
            <span>Start time</span>
            <TimeField label={`Start time for ${route.name}`} value={route.start_time} testid="manage-start-time" onSave={(t) => run(() => send(`/api/snow/dispatch/routes/${route.id}`, "PUT", { start_time: t }), t ? `${route.name} starts at ${fmtTime(t)}.` : "Start time cleared.")} />
          </div>

          {locs.length > 2 && !idea && (
            <button type="button" className={`${g.btn} ${g.block}`} onClick={optimize} data-testid="manage-optimize">
              Find a shorter order
            </button>
          )}
          {idea && (
            <div className={s.ideaBox} role="status" data-testid="manage-idea">
              <p>
                <b>Suggested order:</b> {miles(pathMeters(inOrder(idea)))} between stops. Now it&rsquo;s {miles(pathMeters(current))}.
              </p>
              <p className={s.progSub}>
                Measured in a straight line, not by road.{saved.some((l) => l.by_time) ? " Stops with a “done by” time go first." : " Your first stop stays first."}
                {noPin ? ` ${plural(noPin, "stop")} without a map pin couldn’t be placed.` : ""}
              </p>
              <div className={s.actions}>
                <button
                  type="button"
                  className={g.btn}
                  onClick={() => {
                    setOrder(idea, true);
                    setIdea(null);
                    say("New order saved.");
                  }}
                  data-testid="manage-idea-use"
                >
                  Use this order
                </button>
                <button type="button" className={`${g.btn} ${g.sec}`} onClick={() => setIdea(null)} data-testid="manage-idea-keep">
                  Keep mine
                </button>
              </div>
            </div>
          )}

          {locs.length === 0 ? (
            <p className={s.pinLine}>No stops yet. Open the Locations tab and add this route to a location.</p>
          ) : (
            <ol className={s.orderList}>
              {locs.map((l, i) => (
                <li key={l.id} className={s.orderRow} data-testid="manage-stop">
                  <select className={s.orderNum} value={i} disabled={!!idea} onChange={(e) => move(i, Number(e.target.value))} aria-label={`Stop number for ${l.name}`}>
                    {locs.map((_, n) => (
                      <option key={n} value={n}>
                        {n + 1}
                      </option>
                    ))}
                  </select>
                  <span className={s.orderMain}>
                    <span className={s.locName}>{l.name}</span>
                    <span className={s.orderBy}>
                      Done by
                      <TimeField label={`Done by time for ${l.name}`} value={l.by_time} testid="manage-by-time" onSave={(t) => run(() => send(`/api/snow/dispatch/locations/${l.id}`, "PUT", { by_time: t }), t ? `${l.name}: done by ${fmtTime(t)}.` : "Time cleared.")} />
                      {(l.lat === null || l.lng === null) && <span className={`${s.chip} ${s.chipWarn}`}>No pin</span>}
                    </span>
                  </span>
                  <span className={s.orderBtns}>
                    <button type="button" disabled={!!idea || i === 0} onClick={() => move(i, i - 1)} aria-label={`Move ${l.name} earlier`} data-testid="manage-stop-up">
                      ↑
                    </button>
                    <button type="button" disabled={!!idea || i === locs.length - 1} onClick={() => move(i, i + 1)} aria-label={`Move ${l.name} later`} data-testid="manage-stop-down">
                      ↓
                    </button>
                  </span>
                </li>
              ))}
            </ol>
          )}
          {logged > 0 && (
            <p className={s.routeTotalLine} data-testid="dispatch-route-total">
              ⏱ {fmtDuration(logged)} of plowing logged on this route
            </p>
          )}

          <label className={g.lbl} htmlFor={`route-name-${route.id}`}>
            Route name
          </label>
          <input id={`route-name-${route.id}`} type="text" maxLength={80} value={name} onChange={(e) => setName(e.target.value)} onBlur={() => void rename()} data-testid="manage-route-name" />
          <div className={s.actions}>
            <button type="button" className={`${g.btn} ${g.sec}`} disabled={!onUp} onClick={() => onUp?.()}>
              Move route up
            </button>
            <button type="button" className={`${g.btn} ${g.sec}`} disabled={!onDown} onClick={() => onDown?.()}>
              Move route down
            </button>
            <button type="button" className={`${s.routeDelBtn} ${confirmDel ? s.routeDelArmed : ""}`} onClick={removeRoute} data-testid="dispatch-del-route">
              {confirmDel ? "Tap again to delete" : "Delete route"}
            </button>
          </div>
          {confirmDel && onlyHere > 0 && (
            <p className={g.lbl} role="alert">
              {plural(onlyHere, "location")} {onlyHere === 1 ? "is" : "are"} only on this route and will be gone from the board too. To keep {onlyHere === 1 ? "it" : "them"}, add another route first in the Locations tab.
            </p>
          )}
        </div>
      </Expand>
    </div>
  );
}

// ---------------- locations ----------------

/** One shared spot and its placement on each route. Address, pin, notes, photos and plow map are the same on all of them. */
type Place = { id: number; name: string; on: DispatchLocation[] };
function placesOf(board: Board): Place[] {
  const by = new Map<number, Place>();
  for (const l of board.locations) {
    const p = by.get(l.place_id) ?? { id: l.place_id, name: l.place_name || l.name, on: [] };
    p.on.push(l);
    by.set(l.place_id, p);
  }
  return Array.from(by.values()).sort((a, b) => a.name.localeCompare(b.name));
}
const hasMap = (l: DispatchLocation) => (l.plan_types?.length ?? 0) > 0;

function PlacesTab({ board, here, onPatch, onReload, say }: Common & { here: Here; onPatch: Patch }) {
  const [find, setFind] = useState("");
  const [show, setShow] = useState("all");
  const places = useMemo(() => placesOf(board), [board]);
  const q = find.trim().toLowerCase();
  const shown = places.filter((p) => {
    if (q && ![p.name, p.on[0].address ?? "", ...p.on.map((l) => l.name)].some((t) => t.toLowerCase().includes(q))) return false;
    if (show === "nomap") return !hasMap(p.on[0]);
    if (show === "nopin") return p.on[0].lat === null;
    return show === "all" || p.on.some((l) => String(l.route_id) === show);
  });
  return (
    <>
      <p className={s.progSub}>Every location once. Changes here show on every route it&rsquo;s on.</p>
      <AddLocation board={board} onReload={onReload} say={say} />
      <div className={s.findRow}>
        <input type="search" placeholder="Find a location" aria-label="Find a location" value={find} onChange={(e) => setFind(e.target.value)} data-testid="manage-find" />
        <select aria-label="Show" value={show} onChange={(e) => setShow(e.target.value)} data-testid="manage-show">
          <option value="all">All locations</option>
          {sortByPosition(board.routes).map((r) => (
            <option key={r.id} value={r.id}>
              {r.name}
            </option>
          ))}
          <option value="nomap">Missing a plow map</option>
          <option value="nopin">Missing a pin</option>
        </select>
      </div>
      <p className={s.pinLine}>{shown.length === places.length ? plural(places.length, "location") : `${shown.length} of ${plural(places.length, "location")}`}</p>
      {shown.map((p) => (
        <PlaceCard key={p.id} place={p} board={board} here={here} onPatch={onPatch} onReload={onReload} say={say} />
      ))}
      {shown.length === 0 && <p className={g.empty}>{places.length ? "Nothing matches." : "No locations yet. Add the first one above."}</p>}
    </>
  );
}

function PlaceCard({ place, board, here, onPatch, onReload, say }: Common & { place: Place; here: Here; onPatch: Patch }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [planOpen, setPlanOpen] = useState(false);
  const loc = place.on[0]; // the shared details are the same on every placement
  const day: SnowType = board.snowType ?? "light";
  const routes = sortByPosition(board.routes);
  const photos = loc.photos ?? [];

  /** Change shared details on screen for every route this spot is on. */
  const patchAll = (p: (l: DispatchLocation) => Partial<DispatchLocation>) => place.on.forEach((l) => onPatch({ ...l, ...p(l) }));

  async function run(job: () => Promise<unknown>, done?: string) {
    setBusy(true);
    try {
      await job();
      await onReload();
      if (done) say(done);
    } catch (e) {
      say(errMsg(e));
    } finally {
      setBusy(false);
    }
  }

  function toggleRoute(r: DispatchRoute) {
    const at = place.on.find((l) => l.route_id === r.id);
    if (!at) return void run(() => send(`/api/snow/dispatch/routes/${r.id}`, "POST", { place_id: place.id, label: place.name }), `Added to ${r.name}, as the last stop.`);
    if (place.on.length === 1) return say("It has to be on at least one route. Add another route first, or delete the location.");
    if ((at.status !== "todo" || at.assigned_to) && !window.confirm(`Take “${at.name}” off ${r.name}? Its status and who it's assigned to on that route will be cleared.`)) return;
    void run(() => send(`/api/snow/dispatch/locations/${at.id}`, "DELETE"), `Taken off ${r.name}.`);
  }

  async function addPhotos(files: File[]) {
    setBusy(true);
    let failed = 0;
    let latest: LocationPhoto[] | null = null;
    for (const f of files) {
      if ((latest ?? photos).length >= MAX_PHOTOS_PER_LOCATION) {
        failed++;
        continue;
      }
      try {
        latest = await uploadPhoto(loc.id, f);
      } catch {
        failed++;
      }
    }
    const next = latest;
    if (next) patchAll(() => ({ photos: next }));
    if (failed) say(`${plural(failed, "photo")} couldn't be added.`);
    setBusy(false);
  }

  const onPlanSaved = (t: SnowType, geojson: PlanGeojson) => patchAll((l) => ({ plan_types: Array.from(new Set([...(l.plan_types ?? []), t])), plan: t === day ? geojson : l.plan }));
  const onPlanDeleted = (t: SnowType) => patchAll((l) => ({ plan_types: (l.plan_types ?? []).filter((x) => x !== t), plan: t === day ? null : l.plan }));

  return (
    <div className={s.box} data-testid="manage-place">
      <button type="button" className={s.placeHead} onClick={() => setOpen((o) => !o)} aria-expanded={open} data-testid="manage-place-toggle">
        <span className={s.locCaret}>
          <Caret open={open} />
        </span>
        <span className={s.placeHeadMain}>
          <span className={s.placeName}>{place.name}</span>
          <span className={s.spotRoutes}>
            {routes
              .filter((r) => place.on.some((l) => l.route_id === r.id))
              .map((r) => (
                <span key={r.id} className={s.spotRouteChip}>
                  {r.name}
                </span>
              ))}
            {!hasMap(loc) && <span className={`${s.chip} ${s.chipWarn}`}>No plow map</span>}
            {loc.lat === null && <span className={`${s.chip} ${s.chipWarn}`}>No pin</span>}
          </span>
        </span>
      </button>

      <Expand open={open}>
        <div className={s.manageBodyGap}>
          {loc.address ? (
            <a className={s.locAddr} href={mapsLink(loc)} target="_blank" rel="noreferrer">
              📍 {loc.address}
            </a>
          ) : (
            <p className={s.pinLine}>No address yet.</p>
          )}
          <p className={s.placeNotes}>{loc.notes || "No notes yet."}</p>
          <PhotoThumbs photos={loc.photos} onRemove={(id) => void run(async () => void (await send(`/api/snow/dispatch/locations/${loc.id}/photos/${id}`, "DELETE")))} />

          <button type="button" className={`${g.btn} ${g.block} ${s.planBtn}`} disabled={busy} onClick={() => setPlanOpen(true)} data-testid="dispatch-plan-open">
            {hasMap(loc) ? "Where to push: open the plow map" : "Where to push: draw the plow map"}
          </button>
          <div className={s.actions}>
            <button type="button" className={`${g.btn} ${g.sec}`} disabled={busy} onClick={() => setEditing(true)} data-testid="dispatch-edit-loc">
              Edit details &amp; notes
            </button>
            {photos.length < MAX_PHOTOS_PER_LOCATION && (
              <label className={`${g.btn} ${g.sec} ${s.photoAdd}`} data-testid="dispatch-owner-addphoto">
                + Photo
                <input
                  type="file"
                  accept="image/*"
                  multiple
                  hidden
                  disabled={busy}
                  onChange={(e) => {
                    const files = Array.from(e.target.files ?? []);
                    e.target.value = "";
                    if (files.length) void addPhotos(files);
                  }}
                />
              </label>
            )}
          </div>

          <p className={g.lbl}>On these routes</p>
          <div className={s.routePick}>
            {routes.map((r) => {
              const on = place.on.some((l) => l.route_id === r.id);
              return (
                <label key={r.id} className={`${s.routeOpt} ${on ? s.routeOptOn : ""}`}>
                  <input type="checkbox" checked={on} disabled={busy} onChange={() => toggleRoute(r)} data-testid="manage-place-route" />
                  {r.name}
                </label>
              );
            })}
          </div>
          {place.on
            .filter((l) => l.status !== "todo" || l.name !== place.name)
            .map((l) => (
              <div key={l.id} className={s.ownerLocTop}>
                <span className={`${s.stChip} ${statusClass[l.status]}`}>{STATUS_LABEL[l.status]}</span>
                <span className={s.pinLine}>
                  {board.routes.find((r) => r.id === l.route_id)?.name}
                  {l.name !== place.name ? `: called “${l.name}”` : ""}
                </span>
                {l.status !== "todo" && (
                  <button type="button" className={g.linkbtn} disabled={busy} onClick={() => void run(() => send(`/api/snow/dispatch/locations/${l.id}`, "PUT", { action: "reset" }), "Back to to-do.")}>
                    Reset
                  </button>
                )}
              </div>
            ))}
          <button
            type="button"
            className={s.routeDelBtn}
            disabled={busy}
            onClick={() => {
              if (window.confirm(`Delete “${place.name}” from every route? This also deletes its plow map, notes and photos.`)) void run(() => send(`/api/snow/dispatch/places/${place.id}`, "DELETE"), "Location deleted.");
            }}
            data-testid="dispatch-spot-del"
          >
            Delete location
          </button>
        </div>
      </Expand>
      {editing && <EditPlaceModal place={place} board={board} onReload={onReload} say={say} onClose={() => setEditing(false)} />}
      {planOpen && <PlowPlanModal loc={loc} canEdit dayType={day} here={here} say={say} onClose={() => setPlanOpen(false)} onSaved={onPlanSaved} onDeleted={onPlanDeleted} />}
    </div>
  );
}

async function uploadPhoto(locId: number, f: File): Promise<LocationPhoto[]> {
  const fd = new FormData();
  fd.append("photo", await shrinkPhoto(f), "photo.jpg");
  return (await apiJson<{ photos: LocationPhoto[] }>(`/api/snow/dispatch/locations/${locId}/photos`, { method: "POST", body: fd })).photos;
}

/** Add one location (with everything about it), or paste a whole list of names onto a route. */
function AddLocation({ board, onReload, say }: Common) {
  const [open, setOpen] = useState(false);
  const [list, setList] = useState(false);
  const [name, setName] = useState("");
  const [address, setAddress] = useState("");
  const [notes, setNotes] = useState("");
  const [paste, setPaste] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [routeIds, setRouteIds] = useState<number[]>([]);
  const [busy, setBusy] = useState(false);
  const toggle = (id: number) => setRouteIds((ids) => (ids.includes(id) ? ids.filter((x) => x !== id) : list ? [id] : [...ids, id]));

  async function add() {
    setBusy(true);
    try {
      if (list) {
        const r = await send<{ added: number }>(`/api/snow/dispatch/routes/${routeIds[0]}`, "POST", { text: paste });
        await onReload();
        say(`Added ${plural(r.added, "location")}.`);
      } else {
        const addr = address.trim();
        const pin = addr ? await geocodeAddress(addr).catch(() => null) : null;
        const r = await send<{ location_ids: number[] }>("/api/snow/dispatch/places", "POST", { name, address: addr || null, lat: pin?.lat ?? null, lng: pin?.lng ?? null, notes: notes.trim() || null, route_ids: routeIds });
        let failed = 0;
        for (const f of files.slice(0, MAX_PHOTOS_PER_LOCATION)) await uploadPhoto(r.location_ids[0], f).catch(() => failed++);
        await onReload();
        say(failed ? `Location added, but ${plural(failed, "photo")} couldn't upload.` : addr && !pin ? "Location added. That address couldn't be found on the map, so set its pin under Edit." : "Location added.");
      }
      setName("");
      setAddress("");
      setNotes("");
      setPaste("");
      setFiles([]);
      setRouteIds([]);
      setOpen(false);
    } catch (e) {
      say(errMsg(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={s.catalog}>
      <button type="button" className={s.catalogHead} onClick={() => setOpen((o) => !o)} aria-expanded={open} data-testid="dispatch-newspot-toggle">
        <span className={s.locCaret}>
          <Caret open={open} />
        </span>
        + Add a location
      </button>
      <Expand open={open}>
        <div className={s.catalogBody}>
          {list ? (
            <textarea rows={4} aria-label="Location names, one per line" placeholder={"One name per line\nTinworks Art\n1515 S Black Ave"} value={paste} onChange={(e) => setPaste(e.target.value)} data-testid="dispatch-paste" />
          ) : (
            <>
              <input type="text" aria-label="Location name" maxLength={160} placeholder="Name (e.g. Warbler lot)" value={name} onChange={(e) => setName(e.target.value)} data-testid="dispatch-newspot-name" />
              <input type="text" aria-label="Address" maxLength={200} placeholder="Address (sets the map pin)" value={address} onChange={(e) => setAddress(e.target.value)} />
              <textarea rows={2} aria-label="Notes" maxLength={500} placeholder="Notes (e.g. Push to the north side. Gate code 0107.)" value={notes} onChange={(e) => setNotes(e.target.value)} />
              <label className={g.lbl}>
                Photos (optional, up to {MAX_PHOTOS_PER_LOCATION})
                <input key={open ? "o" : "c"} className={s.fileIn} type="file" accept="image/*" multiple onChange={(e) => setFiles(Array.from(e.target.files ?? []))} />
              </label>
            </>
          )}
          <p className={s.progSub}>{list ? "Which route?" : "Which routes? Pick one or more."}</p>
          <div className={s.routePick}>
            {sortByPosition(board.routes).map((r) => (
              <label key={r.id} className={`${s.routeOpt} ${routeIds.includes(r.id) ? s.routeOptOn : ""}`}>
                <input type="checkbox" checked={routeIds.includes(r.id)} onChange={() => toggle(r.id)} />
                {r.name}
              </label>
            ))}
            {board.routes.length === 0 && <span className={s.pinLine}>Add a route first, in the Order &amp; timing tab.</span>}
          </div>
          <button type="button" className={`${g.btn} ${g.block}`} disabled={busy || routeIds.length === 0 || !(list ? paste : name).trim()} onClick={() => void add()} data-testid="dispatch-newspot-add">
            {busy ? "Adding…" : list ? "Add this list" : "Add location"}
          </button>
          <button
            type="button"
            className={g.linkbtn}
            onClick={() => {
              setList((v) => !v);
              setRouteIds((ids) => ids.slice(0, 1));
            }}
          >
            {list ? "Add just one instead" : "Paste a list of names instead"}
          </button>
        </div>
      </Expand>
    </div>
  );
}

/** Name, address, pin and notes. If it's on several routes, or has its own name on one, each route's name can be set too. */
function EditPlaceModal({ place, board, onReload, say, onClose }: Common & { place: Place; onClose: () => void }) {
  // Kept from when it opened, so the board's 15-second refresh can't change what "edited" is compared with.
  const [start] = useState(place);
  const loc = start.on[0];
  const [pinTouched, setPinTouched] = useState(false);
  const { back, panel, close, dismiss } = useSwipeClose(onClose, { confirmEdits: true, unsaved: pinTouched });
  const [name, setName] = useState(start.name);
  const [labels, setLabels] = useState<Record<number, string>>({});
  const [address, setAddress] = useState(loc.address ?? "");
  const [notes, setNotes] = useState(loc.notes ?? "");
  const [pin, setPin] = useState<{ lat: number; lng: number } | null>(loc.lat !== null && loc.lng !== null ? { lat: loc.lat, lng: loc.lng } : null);
  const [mapOpen, setMapOpen] = useState(false);
  const [geoBusy, setGeoBusy] = useState(false);
  const [geoMsg, setGeoMsg] = useState("");
  const [saving, setSaving] = useState(false);
  const perRoute = start.on.length > 1 || loc.name !== start.name;
  // A route that uses the location's own name follows it when that changes; one with its own name keeps it.
  const labelOf = (l: DispatchLocation) => labels[l.id] ?? (l.name === start.name ? name : l.name);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") dismiss();
    };
    window.addEventListener("keydown", onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = prev;
    };
  }, [dismiss]);

  async function findOnMap() {
    setGeoBusy(true);
    setGeoMsg("");
    try {
      const hit = await geocodeAddress(address);
      if (hit) {
        setPin(hit);
        setPinTouched(true);
      }
      setGeoMsg(hit ? "Pin moved to that address ✓ Fine-tune it on the map if needed." : "Couldn't find that address on the map. The pin stays where it was.");
    } catch {
      setGeoMsg("Couldn't look that up. Check your connection.");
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
      let pinNow = pin;
      // A pin set by hand wins; otherwise a new address moves it.
      if (addrChanged && addr && !pinTouched) pinNow = (await geocodeAddress(addr).catch(() => null)) ?? pinNow;
      if (addrChanged || pinTouched) {
        body.lat = pinNow?.lat ?? null;
        body.lng = pinNow?.lng ?? null;
      }
      await send(`/api/snow/dispatch/places/${start.id}`, "PUT", body);
      for (const l of start.on) {
        const label = labelOf(l).trim() || name.trim();
        if (label !== l.name) await send(`/api/snow/dispatch/locations/${l.id}`, "PUT", { name: label });
      }
      await onReload();
      close();
      say("Location updated.");
    } catch (e) {
      say(errMsg(e));
      setSaving(false);
    }
  }

  return (
    <div ref={back} className={s.modal} role="dialog" aria-modal="true" aria-label={`Edit ${start.name}`} onClick={dismiss} data-testid="dispatch-edit-modal">
      <div ref={panel} className={s.modalCard} onClick={(e) => e.stopPropagation()}>
        <div className={s.modalHead}>
          <h4>Edit location</h4>
          <button type="button" className={s.modalClose} onClick={dismiss} aria-label="Close" data-testid="dispatch-edit-close">
            ×
          </button>
        </div>

        <label className={g.lbl} htmlFor="edit-place-name">
          Name
        </label>
        <input id="edit-place-name" type="text" maxLength={160} value={name} onChange={(e) => setName(e.target.value)} />
        {perRoute &&
          start.on.map((l) => (
            <span key={l.id}>
              <label className={g.lbl} htmlFor={`edit-label-${l.id}`}>
                Name the crew sees on {board.routes.find((r) => r.id === l.route_id)?.name ?? "this route"}
              </label>
              <input id={`edit-label-${l.id}`} type="text" maxLength={160} value={labelOf(l)} onChange={(e) => setLabels((x) => ({ ...x, [l.id]: e.target.value }))} data-testid="manage-edit-label" />
            </span>
          ))}

        <label className={g.lbl} htmlFor="edit-place-addr">
          Address
        </label>
        <div className={s.addrRow}>
          <input
            id="edit-place-addr"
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
            <p className={s.pinLine}>Tap the map to drop the pin, or drag it.</p>
            <AerialPinMap
              value={pin}
              onChange={(ll) => {
                setPin(ll);
                setPinTouched(true);
                setGeoMsg("Pin set from the map ✓");
              }}
            />
          </>
        )}

        <label className={g.lbl} htmlFor="edit-place-notes">
          Notes
        </label>
        <textarea id="edit-place-notes" rows={4} maxLength={500} value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="e.g. Push to the north side, not the alley. Gate code 0107." />

        <div className={s.actions}>
          <button type="button" className={g.btn} disabled={saving || !name.trim()} onClick={() => void save()} data-testid="dispatch-edit-save">
            {saving ? "Saving…" : "Save changes"}
          </button>
          <button type="button" className={`${g.btn} ${g.sec}`} disabled={saving} onClick={dismiss}>
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}
