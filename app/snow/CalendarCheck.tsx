"use client";

import { useCallback, useEffect, useState } from "react";
import s from "./snowboard.module.css";
import { Caret, Expand } from "../motion";
import type { BoardCrew } from "@/lib/snowBoard";

type Msg = { text: string; bad?: boolean } | null;

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const r = await fetch(url, { cache: "no-store", ...init });
  const j = (await r.json().catch(() => ({}))) as T & { error?: string };
  if (!r.ok) throw new Error(j.error || "Something went wrong. Try again.");
  return j;
}
const why = (e: unknown) => (e instanceof Error ? e.message : "Something went wrong. Try again.");

/** Owner only: check the crew's Google Calendars right now, and connect each person's calendar. */
export default function CalendarCheck({ crew, onUpdated }: { crew: BoardCrew[]; onUpdated: () => Promise<void> }) {
  const [connected, setConnected] = useState<string[] | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<Msg>(null);

  const loadLinks = useCallback(async () => {
    try {
      setConnected((await api<{ connected: string[] }>("/api/snow/board/links")).connected);
    } catch (e) {
      setMsg({ text: why(e), bad: true });
    }
  }, []);
  useEffect(() => {
    void loadLinks();
  }, [loadLinks]);

  const missing = connected ? crew.filter((c) => !connected.includes(c.id)) : [];
  const none = !!connected && crew.length > 0 && missing.length === crew.length;

  async function check() {
    if (none) {
      setOpen(true);
      setMsg({ text: "Connect at least one calendar below first." });
      return;
    }
    setBusy(true);
    setMsg(null);
    try {
      const r = await api<{ updated: number; total: number; failed: string[] }>("/api/snow/board/refresh", { method: "POST" });
      await onUpdated();
      setMsg(
        r.failed.length
          ? { text: `Updated ${r.updated} of ${r.total}. Couldn’t read ${r.failed.join(", ")}.`, bad: true }
          : { text: r.updated === r.total ? "Everyone’s calendar is up to date." : `Updated ${r.updated} of ${r.total} people.` }
      );
    } catch (e) {
      setMsg({ text: why(e), bad: true });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={s.check}>
      <div className={s.checkRow}>
        <button type="button" className={s.checkBtn} onClick={() => void check()} disabled={busy || !connected} data-testid="calendar-check">
          <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" data-busy={busy || undefined}>
            <path d="M20 11a8 8 0 1 0-2.3 6.3M20 5v6h-6" />
          </svg>
          {busy ? "Checking…" : "Check Google Calendar"}
        </button>
        <button type="button" className={s.linksBtn} aria-expanded={open} onClick={() => setOpen((o) => !o)}>
          Calendar links
          <Caret open={open} />
        </button>
      </div>
      <div className={`${s.checkMsg} ${msg?.bad ? s.checkBad : ""}`} role="status">
        {msg?.text ?? (missing.length && !none ? `Not connected: ${missing.map((c) => c.name).join(", ")}` : "")}
      </div>
      <Expand open={open}>
        <div className={s.links}>
          <p className={s.linksHelp}>
            On a computer, open Google Calendar settings, pick the person&rsquo;s calendar on the left, and scroll to <b>Integrate calendar</b>. Copy the{" "}
            <b>Secret address in iCal format</b> and paste it here.
          </p>
          {crew.map((c) => (
            <LinkRow key={c.id} person={c} on={!!connected?.includes(c.id)} onSaved={loadLinks} />
          ))}
        </div>
      </Expand>
    </div>
  );
}

function LinkRow({ person, on, onSaved }: { person: BoardCrew; on: boolean; onSaved: () => Promise<void> }) {
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<Msg>(null);

  async function save(next: string) {
    setBusy(true);
    setMsg(null);
    try {
      const r = await api<{ name: string | null }>("/api/snow/board/links", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ crew_id: person.id, url: next }),
      });
      setUrl("");
      await onSaved();
      // Naming the calendar makes it easy to spot a link pasted next to the wrong person.
      setMsg({ text: next ? `Saved${r.name ? `: “${r.name}”` : "."}` : "Link removed." });
    } catch (e) {
      setMsg({ text: why(e), bad: true });
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      className={s.linkRow}
      onSubmit={(e) => {
        e.preventDefault();
        if (url.trim()) void save(url);
      }}
    >
      <div className={s.linkHead}>
        <span className={s.linkName}>{person.name}</span>
        <span className={on ? s.linkOn : s.linkOff}>{on ? "✓ Connected" : "Not connected"}</span>
      </div>
      <div className={s.linkField}>
        <input
          type="text"
          inputMode="url"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          placeholder={on ? "Paste new link" : "Paste the secret address"}
          aria-label={`Calendar link for ${person.name}`}
        />
        <button type="submit" disabled={busy || !url.trim()}>
          {busy ? "Saving…" : "Save"}
        </button>
        {on && !url ? (
          <button type="button" disabled={busy} onClick={() => void save("")} aria-label={`Remove the link for ${person.name}`}>
            Remove
          </button>
        ) : null}
      </div>
      {msg ? <div className={`${s.checkMsg} ${msg.bad ? s.checkBad : ""}`} role="status">{msg.text}</div> : null}
    </form>
  );
}
