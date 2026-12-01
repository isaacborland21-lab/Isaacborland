"use client";

import { useEffect, useState } from "react";
import { ROLES, ROLE_LABEL, Role, roleOf } from "@/lib/roles";

// Admin tab: invite someone by email with their access already set, and see / revoke pending invites.
// Sign-up is invite-only, so this is how new crew (or anyone) gets an account. Talks to /api/admin/invitations.

const mono = "'IBM Plex Mono', monospace";
const sans = "'IBM Plex Sans', sans-serif";

type Pending = { id: string; email: string; createdAt: number; tabAdmin: Record<string, boolean> };

const input: React.CSSProperties = {
  background: "var(--bg)",
  border: "1px solid var(--surface-border)",
  borderRadius: 4,
  color: "var(--text)",
  fontFamily: sans,
  fontSize: 14,
  padding: "8px 10px",
};
const label: React.CSSProperties = { display: "flex", alignItems: "center", gap: 6, fontFamily: sans, fontSize: 13, color: "var(--text-dim)" };
const small: React.CSSProperties = { fontFamily: sans, fontSize: 12, color: "var(--text-dim)", margin: 0 };

/** What an invite will give, in words, for the pending list. */
function accessText(t: Record<string, boolean>): string {
  const role = roleOf(t);
  const parts = [role === "custom" ? "Custom" : ROLE_LABEL[role]];
  if (t.snow) parts.push("Snow removal");
  if (t.sidewalks) parts.push("Sidewalks");
  return parts.join(" + ");
}

export default function InviteCard() {
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<Role>("graffiti_crew");
  const [snow, setSnow] = useState(false);
  const [sidewalks, setSidewalks] = useState(false);
  const [sending, setSending] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, setPending] = useState<Pending[] | null>(null);
  const [revoking, setRevoking] = useState<string | null>(null);

  useEffect(() => {
    fetch("/api/admin/invitations", { cache: "no-store" })
      .then(async (r) => (r.ok ? r.json() : Promise.reject(new Error((await r.json().catch(() => ({}))).error || "Couldn't load invitations."))))
      .then((d) => setPending(d.invitations))
      .catch((e) => {
        setPending([]);
        setMessage({ ok: false, text: (e as Error).message });
      });
  }, []);

  async function send(e: React.FormEvent) {
    e.preventDefault();
    setSending(true);
    setMessage(null);
    try {
      const res = await fetch("/api/admin/invitations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, role, snow, sidewalks }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d.error || "Couldn't send the invite.");
      setPending((p) => [d.invitation as Pending, ...(p ?? []).filter((x) => x.email !== d.invitation.email)]);
      setMessage({ ok: true, text: `Invite sent to ${d.invitation.email}. They'll get an email with a link to make their account.` });
      setEmail("");
    } catch (err) {
      setMessage({ ok: false, text: (err as Error).message });
    } finally {
      setSending(false);
    }
  }

  async function revoke(id: string) {
    setRevoking(id);
    setMessage(null);
    try {
      const res = await fetch("/api/admin/invitations", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d.error || "Couldn't revoke the invite.");
      setPending((p) => (p ?? []).filter((x) => x.id !== id));
    } catch (err) {
      setMessage({ ok: false, text: (err as Error).message });
    } finally {
      setRevoking(null);
    }
  }

  return (
    <div style={{ borderTop: "1px solid var(--surface-border)", paddingTop: 16, marginBottom: 20 }}>
      <p style={{ fontFamily: mono, fontSize: 11, color: "var(--text-dim)", textTransform: "uppercase", letterSpacing: "0.06em", margin: "0 0 6px 0" }}>
        Invite someone
      </p>
      <p style={{ ...small, marginBottom: 12, maxWidth: 520 }}>
        Sign-up is invite-only. They get an email with a link to make their account, and land with this access already on.
      </p>
      <form onSubmit={send} style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
          <input
            type="email"
            required
            inputMode="email"
            autoComplete="off"
            placeholder="name@example.com"
            aria-label="Email to invite"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            style={{ ...input, flex: "1 1 220px", minWidth: 0 }}
          />
          <select aria-label="Role for the invite" value={role} onChange={(e) => setRole(e.target.value as Role)} style={{ ...input, flex: "1 1 220px" }}>
            {ROLES.map((r) => (
              <option key={r} value={r}>
                {ROLE_LABEL[r]}
              </option>
            ))}
          </select>
        </div>
        <div style={{ display: "flex", gap: 16, flexWrap: "wrap", alignItems: "center" }}>
          <label style={label}>
            <input type="checkbox" checked={snow} onChange={(e) => setSnow(e.target.checked)} />
            Snow removal
          </label>
          <label style={label}>
            <input type="checkbox" checked={sidewalks} onChange={(e) => setSidewalks(e.target.checked)} />
            Sidewalks
          </label>
          <button
            type="submit"
            disabled={sending || !email.trim()}
            style={{
              marginLeft: "auto",
              background: "var(--accent)",
              color: "#fff",
              border: "none",
              borderRadius: 6,
              fontFamily: sans,
              fontWeight: 600,
              fontSize: 14,
              padding: "9px 18px",
              cursor: sending ? "wait" : "pointer",
              opacity: sending || !email.trim() ? 0.6 : 1,
            }}
          >
            {sending ? "Sending…" : "Send invite"}
          </button>
        </div>
      </form>
      {message && (
        <p role="status" style={{ ...small, marginTop: 10, color: message.ok ? "var(--accent)" : "#ff8a80" }}>
          {message.text}
        </p>
      )}

      {pending && pending.length > 0 && (
        <div style={{ marginTop: 16 }}>
          <p style={{ ...small, marginBottom: 6 }}>Waiting to sign up</p>
          {pending.map((p) => (
            <div
              key={p.id}
              style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, padding: "8px 0", borderTop: "1px dashed var(--surface-border)", flexWrap: "wrap" }}
            >
              <div style={{ minWidth: 0 }}>
                <div style={{ fontFamily: sans, fontSize: 14, overflowWrap: "anywhere" }}>{p.email}</div>
                <div style={small}>
                  {accessText(p.tabAdmin)} · sent {new Date(p.createdAt).toLocaleDateString()}
                </div>
              </div>
              <button
                type="button"
                onClick={() => revoke(p.id)}
                disabled={revoking === p.id}
                style={{ background: "none", border: "1px solid var(--surface-border)", borderRadius: 6, color: "var(--text-dim)", fontFamily: sans, fontSize: 13, padding: "6px 12px", cursor: "pointer" }}
              >
                {revoking === p.id ? "Revoking…" : "Revoke"}
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
