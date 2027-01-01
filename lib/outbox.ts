// Offline logging: saves that fail for lack of signal are kept on the phone (IndexedDB, photos included)
// and sent in order as soon as there is a connection again. Browser-only; works the same in Safari and in the app.
//
// - A job created offline gets a temporary negative id. Later saves for it (the after photo) wait for it to upload,
//   then go to its real id.
// - Each create carries a one-time client_key, so a retry after a dropped answer can't make the job twice
//   (see supabase/offline.sql), and offline=1, so the server accepts photo times up to 7 days old.
// - A save the server refuses (bad data) is kept as "stuck" with the server's message, never silently dropped.

export type Kind = "graffiti" | "job";

type StoredFile = { field: string; name: string; type: string; data: ArrayBuffer };
export type Op = {
  key: string;
  seq: number;
  kind: Kind;
  url: string;
  method: "POST" | "PATCH";
  fields: [string, string][];
  files: StoredFile[];
  /** The negative id this save creates (a new tag / job), if any. */
  createsTemp?: number;
  /** Which record this save is about (negative = not uploaded yet). */
  targetId: number;
  /** What the record should look like after this save, shown in the list until the real one comes back. */
  preview?: unknown;
  label: string;
  createdAt: number;
  stuck?: string;
};

export type OutboxState = { count: number; stuck: Op[]; syncing: boolean };

const DB = "crew-outbox";
const OPS = "ops";
const META = "meta";

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(OPS)) db.createObjectStore(OPS, { keyPath: "key" });
      if (!db.objectStoreNames.contains(META)) db.createObjectStore(META);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("Could not open the phone's storage."));
  });
}

async function tx<T>(store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T> | void): Promise<T | undefined> {
  const db = await openDb();
  return new Promise<T | undefined>((resolve, reject) => {
    const t = db.transaction(store, mode);
    const r = fn(t.objectStore(store));
    t.oncomplete = () => {
      db.close();
      resolve(r ? (r.result as T) : undefined);
    };
    t.onerror = () => {
      db.close();
      reject(t.error ?? new Error("Phone storage error."));
    };
  });
}

const allOps = async (): Promise<Op[]> => ((await tx<Op[]>(OPS, "readonly", (s) => s.getAll())) ?? []).sort((a, b) => a.seq - b.seq);
const putOp = (op: Op) => tx(OPS, "readwrite", (s) => s.put(op));
const delOp = (key: string) => tx(OPS, "readwrite", (s) => s.delete(key));
const getIdMap = async (): Promise<Record<string, number>> => (await tx<Record<string, number>>(META, "readonly", (s) => s.get("idmap"))) ?? {};
const setIdMap = (m: Record<string, number>) => tx(META, "readwrite", (s) => s.put(m, "idmap"));

const newKey = () =>
  typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `k${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;

// ---------- listeners ----------

let state: OutboxState = { count: 0, stuck: [], syncing: false };
const listeners = new Set<(s: OutboxState) => void>();
const syncedListeners = new Set<(kind: Kind) => void>();

async function refreshState(patch: Partial<OutboxState> = {}) {
  let ops: Op[] = [];
  try {
    ops = await allOps();
  } catch {
    /* storage unavailable (private mode): nothing queued */
  }
  state = { ...state, ...patch, count: ops.length, stuck: ops.filter((o) => o.stuck) };
  listeners.forEach((f) => f(state));
}

/** Count of saves waiting on this phone, the stuck ones, and whether an upload is running. */
export function subscribe(fn: (s: OutboxState) => void): () => void {
  listeners.add(fn);
  fn(state);
  startAutoSync();
  return () => listeners.delete(fn);
}

/** Called after queued saves of this kind reached the server, so the list can reload the real records. */
export function onSynced(fn: (kind: Kind) => void): () => void {
  syncedListeners.add(fn);
  return () => syncedListeners.delete(fn);
}

// ---------- queueing ----------

let tempCounter = 0;
/** A fresh temporary id for a record created offline (always negative, never collides with a real one). */
export function tempId(): number {
  tempCounter = (tempCounter + 1) % 1000;
  return -(Date.now() * 1000 + tempCounter);
}

/** Is this error "no signal" (queue it) rather than the server saying no (show it)? */
export function isNoConnection(e: unknown): boolean {
  return (e instanceof Error && e.name === "NoConnection") || (typeof navigator !== "undefined" && navigator.onLine === false);
}

/**
 * Keep a save on the phone to send later. `fd` is the exact form that would have been sent.
 * For a new record pass createsTemp (from tempId()); for a save on an existing one, targetId is its id.
 */
export async function queue(o: {
  kind: Kind;
  url: string;
  method: "POST" | "PATCH";
  fd: FormData;
  targetId: number;
  createsTemp?: number;
  preview?: unknown;
  label: string;
}): Promise<void> {
  const key = newKey();
  const fields: [string, string][] = [];
  const files: StoredFile[] = [];
  for (const [k, v] of o.fd.entries()) {
    if (typeof v === "string") fields.push([k, v]);
    else files.push({ field: k, name: (v as File).name || "photo.jpg", type: v.type || "image/jpeg", data: await v.arrayBuffer() });
  }
  fields.push(["offline", "1"]);
  if (o.createsTemp !== undefined) fields.push(["client_key", key]);
  const ops = await allOps().catch(() => [] as Op[]);
  const seq = ops.length ? ops[ops.length - 1].seq + 1 : 1;
  await putOp({ key, seq, kind: o.kind, url: o.url, method: o.method, fields, files, targetId: o.targetId, createsTemp: o.createsTemp, preview: o.preview, label: o.label, createdAt: Date.now() });
  await refreshState();
}

/** Saves still waiting for this kind of record (oldest first). */
export async function pendingOps(kind: Kind): Promise<Op[]> {
  try {
    return (await allOps()).filter((o) => o.kind === kind);
  } catch {
    return [];
  }
}

/**
 * The server's list with everything still waiting on this phone laid over it:
 * records created offline are added, and records saved offline show their saved version.
 */
export function overlay<T extends { id: number }>(server: T[], ops: Op[]): T[] {
  const latest = new Map<number, T>();
  for (const o of ops) if (o.preview) latest.set(o.targetId, o.preview as T);
  if (latest.size === 0) return server;
  const out = server.map((r) => latest.get(r.id) ?? r);
  const added = [...latest.entries()].filter(([id]) => id < 0).map(([, r]) => r);
  return [...added, ...out];
}

/** Throw away a stuck save (and anything that was waiting on it). */
export async function discard(key: string): Promise<void> {
  const ops = await allOps();
  const op = ops.find((o) => o.key === key);
  if (!op) return;
  await delOp(key);
  if (op.createsTemp !== undefined) for (const o of ops) if (o.targetId === op.createsTemp) await delOp(o.key);
  await refreshState();
  syncedListeners.forEach((f) => f(op.kind));
}

// ---------- sending ----------

let running = false;
let again = false;

/** Send everything waiting, in order. Stops at the first sign of no signal and tries again later. */
export async function syncNow(): Promise<void> {
  if (typeof window === "undefined") return;
  if (running) {
    again = true; // signal came back mid-run: go round once more as soon as this run ends
    return;
  }
  if (navigator.onLine === false) return;
  running = true;
  await refreshState({ syncing: true });
  const synced = new Set<Kind>();
  try {
    const ops = await allOps();
    const idMap = await getIdMap();
    const blocked = new Set<number>(); // temp ids whose create is stuck: their later saves must wait
    for (const op of ops) {
      if (op.stuck) {
        if (op.createsTemp !== undefined) blocked.add(op.createsTemp);
        continue;
      }
      if (blocked.has(op.targetId)) continue;
      // swap temporary ids in the address for the real ones
      let unresolved = false;
      const url = op.url.replace(/\/(-\d+)(?=\/|$)/g, (_m, t: string) => {
        const real = idMap[t];
        if (real === undefined) unresolved = true;
        return `/${real ?? t}`;
      });
      if (unresolved) continue;

      const fd = new FormData();
      for (const [k, v] of op.fields) fd.append(k, v);
      for (const f of op.files) fd.append(f.field, new Blob([f.data], { type: f.type }), f.name);

      let res: Response;
      try {
        res = await fetch(url, { method: op.method, body: fd });
      } catch {
        break; // no signal: keep everything, try again later
      }
      const isJson = (res.headers.get("content-type") ?? "").includes("application/json");
      if (!isJson || res.status >= 500 || res.status === 408 || res.status === 429 || res.status === 401) break; // signed out / server busy: retry later
      const data = (await res.json().catch(() => ({}))) as { error?: string; incident?: { id: number }; job?: { id: number } };
      if (!res.ok) {
        await putOp({ ...op, stuck: data.error || `Refused (${res.status}).` });
        if (op.createsTemp !== undefined) blocked.add(op.createsTemp);
        continue;
      }
      if (op.createsTemp !== undefined) {
        const real = data.incident?.id ?? data.job?.id;
        if (typeof real === "number") {
          idMap[String(op.createsTemp)] = real;
          await setIdMap(idMap);
        }
      }
      await delOp(op.key);
      synced.add(op.kind);
    }
    // Keep the temp -> real id map (a card opened before the list refreshed may still save to the temp id),
    // but cap it: temp ids are negative timestamps, so the most negative are the newest.
    const ids = Object.keys(idMap);
    if (ids.length > 300) {
      for (const t of ids.sort((a, b) => Number(a) - Number(b)).slice(300)) delete idMap[t];
      await setIdMap(idMap);
    }
  } catch {
    /* storage hiccup: try again next time */
  } finally {
    running = false;
    await refreshState({ syncing: false });
    synced.forEach((k) => syncedListeners.forEach((f) => f(k)));
    if (again) {
      again = false;
      void syncNow();
    }
  }
}

let auto = false;
/** Send whenever the connection comes back, the app comes to the front, and every 30 s while anything waits. */
export function startAutoSync(): void {
  if (auto || typeof window === "undefined") return;
  auto = true;
  const kick = () => void syncNow();
  window.addEventListener("online", kick);
  document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && kick());
  window.setInterval(() => state.count > state.stuck.length && kick(), 30_000);
  void refreshState().then(kick);
}
