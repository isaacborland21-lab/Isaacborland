import { addressKey } from "@/lib/sidewalks";

// Turns typed property addresses into map spots for the Google My Maps file. Pins go by the address alone, never by
// where the phone or the photos were. Uses the US Census address finder: free, no key, a whole list in one request.
// Whatever it doesn't know (it lacks some streets) is then asked of OpenStreetMap, one at a time.
// They only get the street addresses (no names, notes or photos). Server only.

export type LatLng = { lat: number; lng: number };
type Line = { street: string; city: string; state: string; zip: string };

/** "412 S Willson Ave", "12 Main St, Belgrade" or "412 S Willson Ave, Bozeman, MT 59715" in parts. Bozeman, MT unless it says otherwise. */
export function addressParts(address: string): Line {
  let rest = address.trim().replace(/,?\s*(usa|united states)\s*$/i, "");
  let zip = "";
  rest = rest.replace(/[,\s]+(\d{5})(?:-\d{4})?$/, (_m, z: string) => {
    zip = z;
    return "";
  });
  rest = rest.replace(/[,\s]+(mt|montana)\.?$/i, "").replace(/([^,\s])\s+bozeman$/i, "$1, Bozeman");
  const parts = rest.split(",").map((x) => x.trim()).filter(Boolean);
  return { street: parts[0] ?? "", city: parts.length > 1 ? parts[parts.length - 1] : "Bozeman", state: "MT", zip };
}

/** The same property typed two ways gets the same key. */
export function propertyKey(address: string): string {
  const p = addressParts(address);
  return `${addressKey(p.street)}|${p.city.toLowerCase()}`;
}

/** One line of the finder's CSV answer -> its cells. */
function cells(line: string): string[] {
  return Array.from(line.matchAll(/"((?:[^"]|"")*)"/g)).map((m) => m[1].replace(/""/g, '"'));
}

/** The finder's answer -> spots by line number. A match on a different house number is not trusted. */
export function readMatches(csv: string, lines: Line[]): Map<number, LatLng> {
  const out = new Map<number, LatLng>();
  for (const line of csv.split(/\r?\n/)) {
    const c = cells(line);
    if (c[2] !== "Match" || !c[5]) continue;
    const i = Number(c[0]);
    const want = /^\d+/.exec(lines[i]?.street ?? "")?.[0];
    if (!want || /^\d+/.exec(c[4])?.[0] !== want) continue;
    const [lng, lat] = c[5].split(",").map(Number);
    if (Number.isFinite(lat) && Number.isFinite(lng)) out.set(i, { lat, lng });
  }
  return out;
}

/** OpenStreetMap's answer -> a spot. Only an exact house number in Montana is trusted, never "somewhere on that street". */
export function readOsm(json: unknown, line: Line): LatLng | null {
  const want = /^\d+\w*/.exec(line.street)?.[0].toLowerCase();
  const hits = (Array.isArray(json) ? json : []) as { lat?: string; lon?: string; address?: Record<string, string> }[];
  const hit = hits.find((h) => want && h.address?.house_number?.toLowerCase() === want && h.address?.state === "Montana");
  const lat = Number(hit?.lat);
  const lng = Number(hit?.lon);
  return hit && Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : null;
}

async function askOsm(line: Line): Promise<LatLng | null> {
  const q = new URLSearchParams({ format: "jsonv2", addressdetails: "1", limit: "5", countrycodes: "us", street: line.street, city: line.city, state: "Montana" });
  if (line.zip) q.set("postalcode", line.zip);
  try {
    const res = await fetch(`https://nominatim.openstreetmap.org/search?${q}`, {
      headers: { "User-Agent": "sidewalk-map-export/1.0" },
      cache: "no-store",
      signal: AbortSignal.timeout(5_000),
    });
    return res.ok ? readOsm(await res.json(), line) : null;
  } catch {
    return null; // the export lists it as not found
  }
}

/** Map spots for a list of typed addresses, by propertyKey. Addresses that can't be found are simply not in the map. */
export async function findAddresses(addresses: string[]): Promise<Map<string, LatLng>> {
  const byKey = new Map<string, Line>();
  for (const a of addresses) byKey.set(propertyKey(a), addressParts(a));
  const keys = Array.from(byKey.keys());
  const lines = Array.from(byKey.values());
  const found = new Map<string, LatLng>();
  if (lines.length === 0) return found;
  const stopAt = Date.now() + 50_000; // the export has 60 seconds in all
  const cell = (v: string) => `"${v.replace(/[\r\n]+/g, " ").replace(/"/g, "")}"`;
  const csv = lines.map((l, i) => [String(i), cell(l.street), cell(l.city), l.state, l.zip].join(",")).join("\n") + "\n";
  const form = new FormData();
  form.set("benchmark", "Public_AR_Current");
  form.set("addressFile", new Blob([csv], { type: "text/csv" }), "addresses.csv");
  const res = await fetch("https://geocoding.geo.census.gov/geocoder/locations/addressbatch", {
    method: "POST",
    body: form,
    cache: "no-store",
    signal: AbortSignal.timeout(40_000),
  });
  if (!res.ok) throw new Error(`Address finder answered ${res.status}.`);
  readMatches(await res.text(), lines).forEach((spot, i) => found.set(keys[i], spot));
  for (let i = 0; i < lines.length && Date.now() < stopAt - 6_000; i++) {
    if (found.has(keys[i])) continue;
    const spot = await askOsm(lines[i]);
    if (spot) found.set(keys[i], spot);
    await new Promise((r) => setTimeout(r, 1_000)); // OpenStreetMap allows one question a second
  }
  return found;
}
