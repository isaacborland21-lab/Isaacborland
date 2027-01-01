"use client";

import { useEffect, useState } from "react";

// Owner-only box in the Admin tab: sends a push notification to phones that have the crew app installed.

const mono = "'IBM Plex Mono', monospace";
const sans = "'IBM Plex Sans', sans-serif";
const inputStyle: React.CSSProperties = {
  width: "100%",
  boxSizing: "border-box",
  fontFamily: sans,
  fontSize: 16,
  padding: "10px 12px",
  borderRadius: 8,
  border: "1px solid var(--surface-border)",
  background: "var(--bg)",
  color: "var(--text)",
};

const AUD_LABEL = { all: "Everyone", snow: "Snow crews", sidewalks: "Sidewalks crews", graffiti: "Graffiti crews", jobs: "Jobs crews" } as const;
type Aud = keyof typeof AUD_LABEL;

export default function CrewAlert() {
  const [counts, setCounts] = useState<Record<Aud, number> | null>(null);
  const [audience, setAudience] = useState<Aud>("snow");
  const [title, setTitle] = useState("Snow call-out");
  const [body, setBody] = useState("Plow your routes now.");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    fetch("/api/push/send")
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => d && setCounts(d.counts))
      .catch(() => {});
  }, []);

  async function send() {
    const n = counts?.[audience] ?? 0;
    if (!window.confirm(`Send "${title}" to ${AUD_LABEL[audience].toLowerCase()} (${n} phone${n === 1 ? "" : "s"})?`)) return;
    setBusy(true);
    setNote(null);
    try {
      const res = await fetch("/api/push/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title, body, audience }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d.error || "Could not send.");
      const parts = [`Sent to ${d.sent} phone${d.sent === 1 ? "" : "s"}.`];
      if (d.failed) parts.push(`${d.failed} failed.`);
      if (d.dead?.length) parts.push(`${d.dead.length} removed (app deleted).`);
      if (d.notSetUp?.length) parts.push(`Not set up yet: ${d.notSetUp.join(", ")}.`);
      setNote({ ok: d.sent > 0, text: parts.join(" ") });
    } catch (e) {
      setNote({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div data-testid="crew-alert">
      <h2 style={{ fontFamily: mono, fontSize: 15, margin: "0 0 8px" }}>Send crew alert</h2>
      <p style={{ fontFamily: sans, fontSize: 13, color: "var(--text-dim)", margin: "0 0 12px" }}>
        A push notification to phones with the crew app installed. Tapping it opens the crew page.
      </p>
      <div style={{ display: "flex", flexDirection: "column", gap: 8, maxWidth: 420 }}>
        <select aria-label="Who gets it" value={audience} onChange={(e) => setAudience(e.target.value as Aud)} style={inputStyle}>
          {(Object.keys(AUD_LABEL) as Aud[]).map((a) => (
            <option key={a} value={a}>
              {AUD_LABEL[a]}
              {counts ? ` (${counts[a]} phone${counts[a] === 1 ? "" : "s"})` : ""}
            </option>
          ))}
        </select>
        <input aria-label="Title" value={title} maxLength={80} onChange={(e) => setTitle(e.target.value)} style={inputStyle} />
        <textarea aria-label="Message" value={body} maxLength={300} rows={3} onChange={(e) => setBody(e.target.value)} style={{ ...inputStyle, resize: "vertical" }} />
        <button
          type="button"
          onClick={send}
          disabled={busy || !title.trim() || !body.trim()}
          style={{ fontFamily: sans, fontSize: 15, fontWeight: 700, minHeight: 48, borderRadius: 10, border: 0, background: "var(--accent)", color: "var(--on-accent)", cursor: "pointer" }}
        >
          {busy ? "Sending…" : "Send alert"}
        </button>
        {note && <p style={{ fontFamily: sans, fontSize: 13, margin: 0, color: note.ok ? "var(--text)" : "#e5484d" }}>{note.text}</p>}
      </div>
    </div>
  );
}
