// Public privacy policy (both app stores require a link to one). Keep it in step with what the app actually collects.

const sans = "'IBM Plex Sans', sans-serif";
const mono = "'IBM Plex Mono', monospace";
const CONTACT = "isaacborland21@gmail.com";
const UPDATED = "December 29, 2026";

const h2: React.CSSProperties = { fontFamily: mono, fontSize: 16, margin: "28px 0 8px" };
const p: React.CSSProperties = { fontFamily: sans, fontSize: 15, lineHeight: 1.65, margin: "0 0 12px" };

export const metadata = { title: "Crew · Privacy policy" };

export default function PrivacyPage() {
  return (
    <main style={{ maxWidth: 720, margin: "0 auto", padding: "calc(24px + env(safe-area-inset-top)) 22px 64px", position: "relative", zIndex: 1 }}>
      <p style={{ margin: "0 0 20px" }}>
        <a href="/crew" style={{ display: "inline-block", padding: "10px 0", fontFamily: mono, fontSize: 14, color: "var(--accent)" }}>
          ← Crew app
        </a>
      </p>
      <h1 style={{ fontFamily: mono, fontSize: 24, margin: "0 0 6px" }}>Crew app privacy policy</h1>
      <p style={{ ...p, color: "var(--text-dim)", fontSize: 13 }}>Last updated {UPDATED}</p>

      <p style={p}>
        The Crew app is a private work tool for invited crew members who do graffiti removal, work orders, lawn care, snow removal and sidewalk
        clearing under city contracts. There is no public sign-up. This page explains what the app collects and why.
      </p>

      <h2 style={h2}>What we collect</h2>
      <p style={p}>
        <b>Your account:</b> your name and email address, used to sign you in and to show who logged each job.
      </p>
      <p style={p}>
        <b>Job records:</b> photos you take of each job (before and after), the address or street intersection, job details and notes, and
        start and finish times. If you have no signal, these are kept on your phone until they upload.
      </p>
      <p style={p}>
        <b>Location:</b> your phone&apos;s location when you use a feature that needs it: placing a job on the map, or showing the snow route
        for where you are. When you switch <b>Patrolling</b> on, the app records the streets you drive, including while your phone is locked,
        until you switch it off (or after 10 hours). Patrol tracks are kept 90 days. Location is never recorded in the background unless
        Patrolling is on.
      </p>
      <p style={p}>
        <b>Notifications:</b> if you allow notifications, a push token for your phone, so crew alerts can reach it.
      </p>

      <h2 style={h2}>How it&apos;s used</h2>
      <p style={p}>
        To run the work: tracking jobs, billing the city and other clients for completed work, and sending crew alerts. Nothing is used for
        advertising. Nothing is sold.
      </p>

      <h2 style={h2}>Who can see it</h2>
      <p style={p}>
        The owner and the managers they authorize. Clients (such as the city) receive invoices and may get a map of finished graffiti
        removals with locations and dates. That map does not include crew names, notes or photos.
      </p>
      <p style={p}>
        The app runs on service providers that store or deliver data on our behalf: Clerk (sign-in), Supabase (database and photo
        storage), Vercel (hosting), and Apple and Google (delivering notifications).
      </p>

      <h2 style={h2}>How long it&apos;s kept</h2>
      <p style={p}>Job records and photos are kept as business and billing records. Push tokens are deleted when a phone no longer has the app.</p>

      <h2 style={h2}>Deleting your account or data</h2>
      <p style={p}>
        Email <a href={`mailto:${CONTACT}`}>{CONTACT}</a> and your account will be deleted. Job records you logged may be kept where they are
        needed for billing, without being linked to your account.
      </p>

      <h2 style={h2}>Contact</h2>
      <p style={p}>
        Questions: <a href={`mailto:${CONTACT}`}>{CONTACT}</a>
      </p>
    </main>
  );
}
