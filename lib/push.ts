import http2 from "http2";
import { createSign, sign as cryptoSign } from "crypto";

// Server-only: sends push notifications to the crew app on iPhone (Apple APNs) and Android (Firebase FCM).
// Built on Node's own crypto + http2, so no extra packages. Never import from a client component.
//
// Environment (Vercel → Settings → Environment Variables):
//   iPhone:  APNS_KEY_ID, APNS_TEAM_ID, APNS_PRIVATE_KEY (contents of the .p8 key file), APNS_BUNDLE_ID (default com.isaacborland.crew)
//   Android: FCM_SERVICE_ACCOUNT (the whole Firebase service-account JSON, pasted as one value)
// A platform whose variables are missing is skipped and reported as "not set up", nothing crashes.

export type PushMessage = { title: string; body: string; url?: string };
export type Device = { token: string; platform: "ios" | "android" };
export type SendResult = { sent: number; failed: number; dead: string[]; notSetUp: ("ios" | "android")[] };

const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
const pem = (v: string) => v.replace(/\\n/g, "\n").trim();

// ---------- iPhone (APNs) ----------

let apnsJwt: { token: string; at: number } | null = null;

function apnsConfig() {
  const keyId = process.env.APNS_KEY_ID;
  const teamId = process.env.APNS_TEAM_ID;
  const key = process.env.APNS_PRIVATE_KEY;
  if (!keyId || !teamId || !key) return null;
  return { keyId, teamId, key: pem(key), topic: process.env.APNS_BUNDLE_ID || "com.isaacborland.crew" };
}

function apnsToken(c: NonNullable<ReturnType<typeof apnsConfig>>): string {
  const now = Math.floor(Date.now() / 1000);
  if (apnsJwt && now - apnsJwt.at < 50 * 60) return apnsJwt.token; // Apple wants a fresh one at least hourly
  const head = b64url(JSON.stringify({ alg: "ES256", kid: c.keyId }));
  const claims = b64url(JSON.stringify({ iss: c.teamId, iat: now }));
  const sig = cryptoSign("sha256", Buffer.from(`${head}.${claims}`), { key: c.key, dsaEncoding: "ieee-p1363" });
  apnsJwt = { token: `${head}.${claims}.${b64url(sig)}`, at: now };
  return apnsJwt.token;
}

function apnsOne(host: string, c: NonNullable<ReturnType<typeof apnsConfig>>, token: string, msg: PushMessage): Promise<{ status: number; reason?: string }> {
  return new Promise((resolve) => {
    const client = http2.connect(host);
    client.on("error", () => resolve({ status: 0 }));
    const req = client.request({
      ":method": "POST",
      ":path": `/3/device/${token}`,
      authorization: `bearer ${apnsToken(c)}`,
      "apns-topic": c.topic,
      "apns-push-type": "alert",
      "apns-priority": "10",
      "content-type": "application/json",
    });
    let status = 0;
    let data = "";
    req.on("response", (h) => (status = Number(h[":status"]) || 0));
    req.setEncoding("utf8");
    req.on("data", (d) => (data += d));
    req.on("end", () => {
      client.close();
      let reason: string | undefined;
      try {
        reason = data ? JSON.parse(data).reason : undefined;
      } catch {
        /* no body */
      }
      resolve({ status, reason });
    });
    req.on("error", () => {
      client.close();
      resolve({ status: 0 });
    });
    req.end(JSON.stringify({ aps: { alert: { title: msg.title, body: msg.body }, sound: "default" }, url: msg.url ?? "/crew" }));
  });
}

/** App Store / TestFlight builds use Apple's production server; builds run straight from Xcode use the sandbox one. */
async function sendIos(c: NonNullable<ReturnType<typeof apnsConfig>>, token: string, msg: PushMessage): Promise<"ok" | "dead" | "fail"> {
  let r = await apnsOne("https://api.push.apple.com", c, token, msg);
  if (r.status === 400 && r.reason === "BadDeviceToken") r = await apnsOne("https://api.sandbox.push.apple.com", c, token, msg);
  if (r.status === 200) return "ok";
  if (r.status === 410 || (r.status === 400 && r.reason === "BadDeviceToken")) return "dead";
  return "fail";
}

// ---------- Android (FCM) ----------

type ServiceAccount = { project_id: string; client_email: string; private_key: string; token_uri?: string };
let fcmAccess: { token: string; exp: number } | null = null;

function fcmConfig(): ServiceAccount | null {
  const raw = process.env.FCM_SERVICE_ACCOUNT;
  if (!raw) return null;
  try {
    const sa = JSON.parse(raw) as ServiceAccount;
    return sa.project_id && sa.client_email && sa.private_key ? { ...sa, private_key: pem(sa.private_key) } : null;
  } catch {
    return null;
  }
}

async function fcmToken(sa: ServiceAccount): Promise<string | null> {
  const now = Math.floor(Date.now() / 1000);
  if (fcmAccess && fcmAccess.exp - 60 > now) return fcmAccess.token;
  const aud = sa.token_uri || "https://oauth2.googleapis.com/token";
  const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = b64url(
    JSON.stringify({ iss: sa.client_email, scope: "https://www.googleapis.com/auth/firebase.messaging", aud, iat: now, exp: now + 3600 })
  );
  const signer = createSign("RSA-SHA256");
  signer.update(`${head}.${claims}`);
  const assertion = `${head}.${claims}.${b64url(signer.sign(sa.private_key))}`;
  const res = await fetch(aud, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }),
  }).catch(() => null);
  if (!res || !res.ok) return null;
  const j = (await res.json()) as { access_token?: string; expires_in?: number };
  if (!j.access_token) return null;
  fcmAccess = { token: j.access_token, exp: now + (j.expires_in ?? 3600) };
  return fcmAccess.token;
}

async function sendAndroid(sa: ServiceAccount, access: string, token: string, msg: PushMessage): Promise<"ok" | "dead" | "fail"> {
  const res = await fetch(`https://fcm.googleapis.com/v1/projects/${sa.project_id}/messages:send`, {
    method: "POST",
    headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      message: {
        token,
        notification: { title: msg.title, body: msg.body },
        data: { url: msg.url ?? "/crew" },
        android: { priority: "HIGH", notification: { sound: "default" } },
      },
    }),
  }).catch(() => null);
  if (!res) return "fail";
  if (res.ok) return "ok";
  if (res.status === 404) return "dead"; // UNREGISTERED: the app was removed from that phone
  return "fail";
}

// ---------- both ----------

/** Sends one message to every device. Tokens that Apple/Google say are gone come back in `dead` so the caller can delete them. */
export async function sendPush(devices: Device[], msg: PushMessage): Promise<SendResult> {
  const out: SendResult = { sent: 0, failed: 0, dead: [], notSetUp: [] };
  const ios = apnsConfig();
  const sa = fcmConfig();
  const access = sa ? await fcmToken(sa) : null;
  if (!ios && devices.some((d) => d.platform === "ios")) out.notSetUp.push("ios");
  if (!access && devices.some((d) => d.platform === "android")) out.notSetUp.push("android");

  const results = await Promise.all(
    devices.map(async (d) => {
      if (d.platform === "ios") return ios ? [d.token, await sendIos(ios, d.token, msg)] : [d.token, "skip"];
      return sa && access ? [d.token, await sendAndroid(sa, access, d.token, msg)] : [d.token, "skip"];
    })
  );
  for (const [token, r] of results) {
    if (r === "ok") out.sent++;
    else if (r === "dead") out.dead.push(token);
    else if (r === "fail") out.failed++;
  }
  return out;
}
