"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import styles from "../graffiti/graffiti.module.css";
import extra from "./sidewalks.module.css";
import { apiJson, shrinkPhoto } from "../graffiti/clientUtil";
import { PhotoButton, errMsg } from "../graffiti/GraffitiTab";
import { addressParts } from "@/lib/addressPins";
import { localDate } from "@/lib/graffiti";
import { Sidewalk, fmtDay, sameProperty } from "@/lib/sidewalks";
import { SidewalkTodo, isOpen, pasteProblem, planPaste } from "@/lib/sidewalkTodos";

// The to-do list: the owner pastes addresses, and whoever gets there first reports the sidewalk clear or not clear.
// Only a "not clear" one offers the before photo, which starts a normal job (see OnSiteCard in SidewalksTab).

type Toast = (msg: string) => void;

const when = (isoStr: string, tz: string) =>
  `${fmtDay(localDate(isoStr, tz))}, ${new Date(isoStr).toLocaleTimeString("en-US", { timeZone: tz, hour: "numeric", minute: "2-digit" })}`;

const mapUrl = (address: string) => {
  const p = addressParts(address);
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${p.street}, ${p.city}, ${p.state} ${p.zip}`.trim())}`;
};

export type Todos = {
  todos: SidewalkTodo[];
  loaded: boolean;
  canEdit: boolean;
  loadErr: string | null;
  reload: () => Promise<void>;
  put: (t: SidewalkTodo) => void;
  drop: (id: number) => void;
};

/** Loads the list, then keeps it fresh like the rest of the tab (every 15 seconds and when the phone wakes up). */
export function useTodos(): Todos {
  const [todos, setTodos] = useState<SidewalkTodo[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [canEdit, setCanEdit] = useState(false);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  // a refresh that started before a change here is thrown away, so it can't bring the old copy back
  const seq = useRef(0);

  const reload = useCallback(async () => {
    const started = seq.current;
    try {
      const d = await apiJson<{ todos: SidewalkTodo[]; canEdit: boolean }>("/api/sidewalks/todo");
      if (started !== seq.current) return;
      setTodos(d.todos);
      setCanEdit(d.canEdit === true);
      setLoadErr(null);
    } catch (e) {
      setLoadErr(errMsg(e));
    }
    setLoaded(true);
  }, []);

  useEffect(() => {
    void reload();
    const refresh = () => {
      if (document.visibilityState === "visible") void reload();
    };
    const timer = window.setInterval(refresh, 15_000);
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("online", refresh);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("online", refresh);
    };
  }, [reload]);

  const put = useCallback((t: SidewalkTodo) => {
    seq.current += 1;
    setTodos((prev) => prev.map((x) => (x.id === t.id ? t : x)));
  }, []);
  const drop = useCallback((id: number) => {
    seq.current += 1;
    setTodos((prev) => prev.filter((x) => x.id !== id));
  }, []);

  return { todos, loaded, canEdit, loadErr, reload, put, drop };
}

export function TodoView({ list, rows, tz, toast, onStarted }: { list: Todos; rows: Sidewalk[]; tz: string; toast: Toast; onStarted: (r: Sidewalk) => void }) {
  const { todos, loaded, canEdit, loadErr } = list;
  const need = todos.filter((t) => t.status === "not_clear");
  const check = todos.filter((t) => t.status === "todo");
  const clear = todos.filter((t) => t.status === "clear");
  const card = (t: SidewalkTodo) => <TodoCard key={t.id} todo={t} list={list} rows={rows} tz={tz} toast={toast} onStarted={onStarted} />;

  return (
    <div data-testid="todo-view">
      {canEdit && <PasteBox list={list} toast={toast} />}
      {loadErr && <div className={extra.warn}>Couldn&apos;t refresh the to-do list: {loadErr}</div>}
      {!loaded ? (
        <div className={styles.empty}>Loading…</div>
      ) : need.length + check.length === 0 ? (
        !loadErr && <div className={styles.empty}>Nothing to check right now.</div>
      ) : (
        <>
          {need.length > 0 && <h3 className={extra.todoHead}>Needs clearing ({need.length})</h3>}
          {need.map(card)}
          {check.length > 0 && <h3 className={extra.todoHead}>To check ({check.length})</h3>}
          {check.map(card)}
        </>
      )}
      {clear.length > 0 && (
        <details className={styles.details} data-testid="todo-clear">
          <summary>Reported clear ({clear.length})</summary>
          {clear.map(card)}
        </details>
      )}
    </div>
  );
}

function PasteBox({ list, toast }: { list: Todos; toast: Toast }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const open = list.todos.filter(isOpen);
  const plan = planPaste(text, open.map((t) => t.address));
  const typed = text.trim() !== "";
  const problem = typed ? pasteProblem(plan, open.length) : null;

  async function add() {
    if (busy || !typed || problem) return;
    setBusy(true);
    try {
      const d = await apiJson<{ added: number; repeats: number }>("/api/sidewalks/todo", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
      });
      setText("");
      toast(`Added ${d.added} ${d.added === 1 ? "address" : "addresses"}`);
      await list.reload();
    } catch (e) {
      toast(`Not added: ${errMsg(e)}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <details className={styles.details} style={{ marginTop: 0, marginBottom: 12 }}>
      <summary>+ Paste a list of addresses</summary>
      <label className={styles.lbl} htmlFor="todo-paste">
        One address per line
      </label>
      <textarea id="todo-paste" rows={6} placeholder={"412 S Willson Ave\n121 N Rouse Ave\n12 Main St, Belgrade"} value={text} onChange={(e) => setText(e.target.value)} />
      {typed && !problem && plan.repeats.length > 0 && (
        <div className={styles.hint}>
          Skipping {plan.repeats.length} already on the list: {plan.repeats.slice(0, 5).join("; ")}
          {plan.repeats.length > 5 ? "..." : ""}
        </div>
      )}
      {typed && !problem && plan.odd.length > 0 && (
        <div className={extra.warn}>
          No house number on: {plan.odd.slice(0, 5).join("; ")}
          {plan.odd.length > 5 ? "..." : ""}. Delete any line that isn&apos;t an address.
        </div>
      )}
      {problem && <div className={extra.warn}>{problem}</div>}
      <button type="button" className={`${styles.btn} ${styles.block}`} style={{ marginTop: 10 }} disabled={busy || !typed || problem !== null} onClick={() => void add()} data-testid="todo-add">
        {busy ? "Adding..." : typed && !problem ? `Add ${plan.add.length} to the to-do list` : "Add to the to-do list"}
      </button>
    </details>
  );
}

export function TodoCard({ todo, list, rows, tz, toast, onStarted }: { todo: SidewalkTodo; list: Todos; rows: Sidewalk[]; tz: string; toast: Toast; onStarted: (r: Sidewalk) => void }) {
  const [busy, setBusy] = useState(false);
  const before = isOpen(todo) ? sameProperty(todo.address, localDate(new Date().toISOString(), tz), rows)[0] : undefined;

  /** Runs one change; if it fails, reloads too, since the usual reason is that someone else got there first. */
  async function run(work: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    try {
      await work();
    } catch (e) {
      toast(`Not saved: ${errMsg(e)}`);
      void list.reload();
    } finally {
      setBusy(false);
    }
  }

  const report = (act: "clear" | "not_clear" | "reset") =>
    run(async () => {
      const { todo: saved } = await apiJson<{ todo: SidewalkTodo }>(`/api/sidewalks/todo/${todo.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ act }),
      });
      list.put(saved);
      toast(act === "clear" ? `Reported clear · ${todo.address}` : act === "not_clear" ? "Reported not clear" : "Back to To check");
    });

  const start = (photo: File, at: number) =>
    run(async () => {
      const fd = new FormData();
      fd.set("mode", "arrive");
      fd.set("address", todo.address);
      fd.set("todo_id", String(todo.id));
      fd.set("photo_at", String(at));
      fd.set("photo", await shrinkPhoto(photo), "before.jpg");
      const { row } = await apiJson<{ row: Sidewalk }>("/api/sidewalks", { method: "POST", body: fd });
      list.drop(todo.id);
      onStarted(row);
      toast(`Arrived at ${row.address}`);
    });

  const remove = () => {
    if (!window.confirm(`Take ${todo.address} off the to-do list?`)) return;
    void run(async () => {
      await apiJson(`/api/sidewalks/todo/${todo.id}`, { method: "DELETE" });
      list.drop(todo.id);
      toast("Removed");
    });
  };

  return (
    <div
      className={`${extra.todo} ${todo.status === "clear" ? extra.todoClear : todo.status === "not_clear" || todo.status === "started" ? extra.todoNotClear : ""}`}
      data-testid="todo-card"
      data-status={todo.status}
    >
      <div className={extra.todoTop}>
        <div className={styles.cardTitle}>{todo.address}</div>
        <a href={mapUrl(todo.address)} target="_blank" rel="noreferrer">
          Map
        </a>
      </div>
      {todo.status !== "todo" && todo.checked_at && (
        <div className={styles.cardMeta}>
          <span className={todo.status === "clear" ? extra.tagClear : extra.tagNotClear}>{todo.status === "clear" ? "✓ Clear" : "✕ Not clear"}</span> Reported by {todo.checked_by_name || "crew"}, {when(todo.checked_at, tz)}
        </div>
      )}
      {before && (
        <div className={styles.cardMeta}>
          Already logged this period: {fmtDay(before.work_date)} by {before.done_by_name || before.created_by_name || "crew"}
        </div>
      )}
      {todo.status === "todo" && (
        <>
          <div className={styles.hint}>Is the sidewalk clear?</div>
          <div className={styles.row} style={{ marginTop: 6 }}>
            <button type="button" className={`${styles.btn} ${extra.btnClear}`} disabled={busy} onClick={() => void report("clear")} data-testid="todo-is-clear">
              Yes, clear
            </button>
            <button type="button" className={`${styles.btn} ${extra.btnNotClear}`} disabled={busy} onClick={() => void report("not_clear")} data-testid="todo-not-clear">
              Not clear
            </button>
          </div>
        </>
      )}
      {todo.status === "not_clear" && (
        <PhotoButton disabled={busy} text="Take before photo – Arrived" sub="Starts the timer for this property" onPhoto={(f, at) => void start(f, at)} />
      )}
      {(todo.status !== "todo" || list.canEdit) && (
        <div className={extra.todoFoot}>
          {todo.status !== "todo" && (
            <button type="button" className={styles.linkbtn} disabled={busy} onClick={() => void report("reset")}>
              Undo report
            </button>
          )}
          {list.canEdit && (
            <button type="button" className={styles.linkbtn} disabled={busy} onClick={remove}>
              Remove
            </button>
          )}
        </div>
      )}
    </div>
  );
}
