// Browser-only helpers for the graffiti tracker (never import from a server file).
import { MAX_PHOTO_BYTES } from "@/lib/graffiti";

export const photoUrl = (name: string | null | undefined) =>
  name ? `/api/graffiti/photo/${encodeURIComponent(name)}` : null;

/** URL for a snow dispatch location photo (served from the private snow bucket). */
export const snowPhotoUrl = (name: string | null | undefined) =>
  name ? `/api/snow/dispatch/photo/${encodeURIComponent(name)}` : null;

/**
 * Turns a typed street address into a map pin, or null (never throws). Free OpenStreetMap service, no key.
 * Biased to the US; the crew can still drop a pin by hand when a rural address doesn't resolve.
 */
export async function geocodeAddress(address: string): Promise<{ lat: number; lng: number } | null> {
  const q = address.trim();
  if (q.length < 3) return null;
  try {
    const res = await fetch(`https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&countrycodes=us&q=${encodeURIComponent(q)}`);
    if (!res.ok) return null;
    const hits = (await res.json()) as { lat?: string; lon?: string }[];
    const h = hits[0];
    if (!h || h.lat === undefined || h.lon === undefined) return null;
    const lat = Number(h.lat);
    const lng = Number(h.lon);
    return Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : null;
  } catch {
    return null;
  }
}

/** fetch + JSON with friendly errors (offline, expired sign-in, server messages). */
export async function apiJson<T>(url: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, init);
  } catch {
    // named so the offline queue (lib/outbox.ts) can tell "no signal" apart from the server saying no
    const err = new Error("No connection. Check your signal and try again.");
    err.name = "NoConnection";
    throw err;
  }
  const isJson = (res.headers.get("content-type") ?? "").includes("application/json");
  // A signed-out session gets bounced to the sign-in page (HTML), not an API error.
  if (!isJson) throw new Error(res.ok ? "Your session expired. Reload the page and sign in again." : `Request failed (${res.status}).`);
  const data = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status}).`);
  return data as T;
}

// ---------- Leaflet (loaded on demand from unpkg, pinned to 1.9.4 with the official integrity hashes) ----------

/* eslint-disable @typescript-eslint/no-explicit-any */
export type LeafletNS = any;
const LEAFLET = "https://unpkg.com/leaflet@1.9.4/dist/leaflet";
const LEAFLET_CSS_SRI = "sha256-p4NxAoJBhIIN+hmNHrzRCf9tD/miZyoHS5obTRR9BMY=";
const LEAFLET_JS_SRI = "sha256-20nQCchB9co0qIjJZRGuk2/Z9VM+kNiyxNV1lvTlZBo=";
let leafletPromise: Promise<LeafletNS> | null = null;

export function loadLeaflet(): Promise<LeafletNS> {
  const w = window as unknown as { L?: LeafletNS };
  if (w.L) return Promise.resolve(w.L);
  if (leafletPromise) return leafletPromise;
  leafletPromise = new Promise<LeafletNS>((resolve, reject) => {
    // Resolve only once BOTH the stylesheet and the script are in. If the map is created before
    // Leaflet's CSS applies, its panes are mis-positioned and clicks/drawing land off the cursor.
    let cssDone = false;
    let jsDone = false;
    const settle = () => {
      if (!cssDone || !jsDone) return;
      if (w.L) resolve(w.L);
      else reject(new Error("The map library did not start."));
    };
    const css = document.createElement("link");
    css.rel = "stylesheet";
    css.href = `${LEAFLET}.css`;
    css.integrity = LEAFLET_CSS_SRI;
    css.crossOrigin = "";
    css.onload = () => {
      cssDone = true;
      settle();
    };
    css.onerror = () => {
      cssDone = true;
      settle();
    }; // a missing stylesheet shouldn't hang the map forever
    document.head.appendChild(css);
    const js = document.createElement("script");
    js.src = `${LEAFLET}.js`;
    js.integrity = LEAFLET_JS_SRI;
    js.crossOrigin = "";
    js.onload = () => {
      jsDone = true;
      settle();
    };
    js.onerror = () => {
      leafletPromise = null; // allow a retry
      css.remove();
      js.remove();
      reject(new Error("The map could not load (check your connection)."));
    };
    document.head.appendChild(js);
  });
  return leafletPromise;
}

export const TILE_URL = "https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png";
export const TILE_ATTRIBUTION = "&copy; OpenStreetMap";

// Aerial imagery for drawing plow plans on the actual lot. Esri World Imagery is free and needs no key.
export const SAT_TILE_URL = "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}";
export const SAT_ATTRIBUTION = "Imagery &copy; Esri";
// Transparent reference overlays to lay over the aerial imagery so street and place names show.
// World_Transportation = roads + street names; World_Boundaries_and_Places = city/neighborhood labels.
export const SAT_STREETS_URL = "https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Transportation/MapServer/tile/{z}/{y}/{x}";
export const SAT_PLACES_URL = "https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}";

// ---------- Photos ----------

async function decode(file: Blob): Promise<{ source: CanvasImageSource; width: number; height: number; done: () => void }> {
  try {
    // applies the phone's rotation so pictures never come out sideways
    const bmp = await createImageBitmap(file, { imageOrientation: "from-image" });
    return { source: bmp, width: bmp.width, height: bmp.height, done: () => bmp.close() };
  } catch {
    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      await new Promise<void>((ok, bad) => {
        img.onload = () => ok();
        img.onerror = () => bad(new Error("Could not read that photo. Try taking it again."));
        img.src = url;
      });
      return { source: img, width: img.naturalWidth, height: img.naturalHeight, done: () => URL.revokeObjectURL(url) };
    } catch (e) {
      URL.revokeObjectURL(url);
      throw e;
    }
  }
}

/**
 * About how big a stored photo should be. Every graffiti and job photo shares Supabase's free 1 GB, so photos are
 * kept near 100 KB: plenty to show the wall and the tag, and room for years of photos rather than months.
 */
export const PHOTO_TARGET_BYTES = 100 * 1024;
/** A photo a little over the target is kept as is rather than shrunk again (each pass costs detail and time). */
const PHOTO_TARGET_SLACK = 1.15;
const PHOTO_MAX_SIDE = 1600;
/** Never smaller than this on the long side, so lettering on a busy wall stays readable. */
const PHOTO_MIN_SIDE = 720;
const PHOTO_HIGH_QUALITY = 0.82;
const PHOTO_QUALITY = 0.66;
const PHOTO_LOW_QUALITY = 0.55;

/**
 * Shrinks a phone photo to about 100 KB and re-saves it as a JPEG, upright (the phone's rotation is applied first).
 * A simple scene already under the target keeps 1600px at high quality. A busy wall drops to medium quality and then
 * to fewer pixels, sized from how far over the target it came out (JPEG size grows about with the pixel count), down
 * to 720px on the long side. Re-saving also strips the hidden EXIF data; the tag's own location and time are read
 * from the original file before this runs (see lib/exif.ts) and saved with the tag, so nothing the app uses is lost.
 */
export async function shrinkPhoto(file: Blob): Promise<Blob> {
  const img = await decode(file);
  try {
    if (!img.width || !img.height) throw new Error("Could not read that photo. Try taking it again.");
    const long = Math.max(img.width, img.height);
    const encode = async (side: number, quality: number) => {
      const scale = Math.min(1, side / long);
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(img.width * scale));
      canvas.height = Math.max(1, Math.round(img.height * scale));
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("This browser can't process photos.");
      ctx.drawImage(img.source, 0, 0, canvas.width, canvas.height);
      return new Promise<Blob | null>((ok) => canvas.toBlob(ok, "image/jpeg", quality));
    };
    const fits = (b: Blob) => b.size <= PHOTO_TARGET_BYTES * PHOTO_TARGET_SLACK;

    let side = Math.min(PHOTO_MAX_SIDE, long);
    let best = await encode(side, PHOTO_HIGH_QUALITY);
    if (!best) throw new Error("Could not read that photo. Try taking it again.");
    if (!fits(best)) {
      for (let pass = 0; pass < 4; pass++) {
        const blob = await encode(side, PHOTO_QUALITY);
        if (!blob) break;
        if (blob.size < best.size) best = blob;
        if (fits(blob) || side <= PHOTO_MIN_SIDE) break;
        // aim a little under the target so the next pass lands inside it
        side = Math.max(PHOTO_MIN_SIDE, Math.floor(side * Math.sqrt(PHOTO_TARGET_BYTES / blob.size) * 0.97));
      }
      if (!fits(best)) {
        // a very busy wall even at the smallest size: give up a little quality rather than more pixels
        const low = await encode(side, PHOTO_LOW_QUALITY);
        if (low && low.size < best.size) best = low;
      }
    }
    if (best.size <= MAX_PHOTO_BYTES) return best;
    throw new Error("That photo is too large to upload.");
  } finally {
    img.done();
  }
}

// ---------- Auto location: GPS -> nearest intersection ----------

const meters = (a: number, b: number, c: number, d: number) => {
  const x = ((d - b) * Math.cos((((a + c) / 2) * Math.PI) / 180) * 111320);
  const y = (c - a) * 110540;
  return Math.hypot(x, y);
};

type OverpassWay = { type: string; nodes?: number[]; geometry?: { lat: number; lon: number }[]; tags?: { name?: string } };

/** Closest corner where two differently named streets meet ("Near A & B" when the pin is >60 m from it). */
async function nearestIntersection(lat: number, lng: number): Promise<string | null> {
  const q = `[out:json][timeout:12];way(around:120,${lat},${lng})["highway"~"^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street)$"]["name"];out body geom;`;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 12000);
  try {
    const res = await fetch("https://overpass-api.de/api/interpreter", {
      method: "POST",
      signal: ctl.signal,
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "data=" + encodeURIComponent(q),
    });
    if (!res.ok) throw new Error("overpass " + res.status);
    const j = (await res.json()) as { elements?: OverpassWay[] };
    const nodes = new Map<number, { names: Set<string>; lat: number; lng: number }>();
    for (const w of j.elements ?? []) {
      if (w.type !== "way" || !w.nodes || !w.geometry || !w.tags?.name) continue;
      const name = w.tags.name;
      w.nodes.forEach((id, k) => {
        const g = w.geometry![k];
        if (!g) return;
        let n = nodes.get(id);
        if (!n) {
          n = { names: new Set<string>(), lat: g.lat, lng: g.lon };
          nodes.set(id, n);
        }
        n.names.add(name);
      });
    }
    let best: { names: Set<string>; lat: number; lng: number } | null = null;
    let bd = Infinity;
    nodes.forEach((n) => {
      if (n.names.size < 2) return;
      const d = meters(lat, lng, n.lat, n.lng);
      if (d < bd) {
        bd = d;
        best = n;
      }
    });
    if (!best) return null;
    const label = [...(best as { names: Set<string> }).names].sort().slice(0, 2).join(" & ");
    return bd > 60 ? "Near " + label : label;
  } finally {
    clearTimeout(timer);
  }
}

/** "123 Main Street" for a spot (house number when OpenStreetMap has one), or null. Used for property addresses. */
export async function nearestStreet(lat: number, lng: number): Promise<string | null> {
  const res = await fetch(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=18&lat=${lat}&lon=${lng}`);
  if (!res.ok) return null;
  const a = ((await res.json()) as { address?: Record<string, string> }).address ?? {};
  const road = a.road || a.pedestrian || a.footway;
  return road ? (a.house_number ? a.house_number + " " : "") + road : null;
}

/** Best label for a spot, or null (never throws). Free OpenStreetMap services, no API keys. */
export async function lookupPlace(lat: number, lng: number): Promise<string | null> {
  let label: string | null = null;
  try {
    label = await nearestIntersection(lat, lng);
  } catch {
    /* fall through to the street lookup */
  }
  if (!label) {
    try {
      label = await nearestStreet(lat, lng);
    } catch {
      /* give up quietly; the crew types it */
    }
  }
  return label;
}
