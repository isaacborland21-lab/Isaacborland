// Client-side helpers for when the crew app runs inside the native iPhone / Android shell (mobile/ folder).
// Uses the Capacitor bridge the shell injects as window.Capacitor, so the website itself needs no Capacitor
// packages: in a normal browser every function here is a harmless no-op.

type Listener = { remove: () => void };
type PushPlugin = {
  checkPermissions: () => Promise<{ receive: string }>;
  requestPermissions: () => Promise<{ receive: string }>;
  register: () => Promise<void>;
  addListener: (event: string, cb: (data: any) => void) => Promise<Listener> | Listener;
};
type Bridge = {
  isNativePlatform?: () => boolean;
  getPlatform?: () => string;
  isPluginAvailable?: (name: string) => boolean;
  Plugins?: Record<string, unknown>;
};

function bridge(): Bridge | null {
  if (typeof window === "undefined") return null;
  return ((window as unknown as { Capacitor?: Bridge }).Capacitor ?? null) as Bridge | null;
}

// The app shell puts its native plugins on window.Capacitor.Plugins before the page loads. (registerPlugin() exists only
// on sites that bundle @capacitor/core, which this one doesn't.)
function plugin<T>(name: string): T | null {
  const b = bridge();
  if (!b?.isNativePlatform?.()) return null;
  return (b.Plugins?.[name] as T | undefined) ?? null;
}

/** True only inside the installed crew app (not in Safari / Chrome). */
export function isNativeApp(): boolean {
  return bridge()?.isNativePlatform?.() === true;
}

export function nativePlatform(): "ios" | "android" | null {
  const p = bridge()?.getPlatform?.();
  return p === "ios" || p === "android" ? p : null;
}

let started = false;

/**
 * Inside the app: ask once for notification permission, then send this phone's push token to the server
 * so crew alerts reach it. Tapping a notification opens the page it points to (default: the crew page).
 * Safe to call on every page load; it only runs once per app launch.
 */
export async function setupPush(): Promise<void> {
  if (started || !isNativeApp()) return;
  const push = plugin<PushPlugin>("PushNotifications");
  const platform = nativePlatform();
  if (!push || !platform) return;
  started = true;
  try {
    await push.addListener("registration", (t: { value: string }) => {
      fetch("/api/push/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: t.value, platform }),
      }).catch(() => {});
    });
    await push.addListener("pushNotificationActionPerformed", (a: { notification?: { data?: { url?: string } } }) => {
      const url = a?.notification?.data?.url;
      window.location.href = typeof url === "string" && url.startsWith("/") ? url : "/crew";
    });
    let perm = await push.checkPermissions();
    if (perm.receive === "prompt" || perm.receive === "prompt-with-rationale") perm = await push.requestPermissions();
    if (perm.receive === "granted") await push.register();
  } catch {
    started = false; // try again next launch
  }
}

// ---------- Background GPS (patrol) ----------
// @capgo/background-geolocation in the app: keeps recording with the screen locked or another app open.

export type BgLocation = { latitude: number; longitude: number; accuracy: number; time: number | null; simulated?: boolean };
type BgPlugin = {
  start: (
    opts: {
      backgroundTitle?: string;
      backgroundMessage?: string;
      requestPermissions?: boolean;
      stale?: boolean;
      distanceFilter?: number;
      /** also write every fix to a log on the phone, even while iOS has this page paused */
      locationLog?: boolean;
    },
    cb: (loc?: BgLocation, err?: { code?: string; message?: string }) => void,
  ) => Promise<unknown>;
  stop: () => Promise<void>;
  openSettings: () => Promise<void>;
  getLocationLog: (opts: { afterId?: number; limit?: number }) => Promise<{ entries: (BgLocation & { id: number })[] }>;
  clearLocationLog: (opts?: { upToId?: number }) => Promise<void>;
};

/** The native background GPS, or null in a browser (or an app build without the plugin). */
export function backgroundGps(): BgPlugin | null {
  const p = plugin<BgPlugin>("BackgroundGeolocation");
  // the shell's own start() returns a plain id, not a promise, so make it one
  return p && { ...p, start: async (opts, cb) => p.start(opts, cb) };
}
