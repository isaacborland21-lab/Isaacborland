"use client";

import { useEffect, useState } from "react";
import { OutboxState, discard, subscribe, syncNow } from "@/lib/outbox";

// Shows what is saved on this phone waiting for signal (offline logging, lib/outbox.ts), and anything the
// server refused, so nothing is ever lost silently. Hidden when there's nothing waiting.

export default function OfflineBar() {
  const [s, setS] = useState<OutboxState>({ count: 0, stuck: [], syncing: false });
  const [online, setOnline] = useState(true);

  useEffect(() => subscribe(setS), []);
  useEffect(() => {
    const up = () => setOnline(navigator.onLine);
    up();
    window.addEventListener("online", up);
    window.addEventListener("offline", up);
    return () => {
      window.removeEventListener("online", up);
      window.removeEventListener("offline", up);
    };
  }, []);

  const waiting = s.count - s.stuck.length;
  if (s.count === 0 && online) return null;

  const box: React.CSSProperties = {
    border: "1px solid #b45309",
    background: "rgba(180, 83, 9, 0.12)",
    borderRadius: 12,
    padding: "10px 12px",
    margin: "0 0 12px",
    fontSize: 14,
    lineHeight: 1.45,
  };
  const btn: React.CSSProperties = {
    font: "inherit",
    fontWeight: 700,
    minHeight: 40,
    padding: "6px 14px",
    borderRadius: 10,
    border: "1px solid currentColor",
    background: "transparent",
    color: "inherit",
    cursor: "pointer",
  };

  return (
    <div style={box} data-testid="offline-bar" role="status">
      {!online && s.count === 0 && <b>No signal. Keep logging: jobs save on this phone and upload when signal comes back.</b>}
      {waiting > 0 && (
        <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          <b data-testid="offline-count">
            {waiting} save{waiting === 1 ? "" : "s"} on this phone, waiting for signal
            {s.syncing ? " · uploading…" : ""}
          </b>
          {online && !s.syncing && (
            <button type="button" style={btn} onClick={() => void syncNow()} data-testid="offline-send">
              Send now
            </button>
          )}
        </div>
      )}
      {s.stuck.map((op) => (
        <div key={op.key} style={{ marginTop: 8, color: "#b91c1c" }} data-testid="offline-stuck">
          <b>Couldn&apos;t upload: {op.label}.</b> {op.stuck}{" "}
          <button
            type="button"
            style={{ ...btn, minHeight: 32, padding: "2px 10px" }}
            onClick={() => {
              if (window.confirm(`Throw away "${op.label}"? It was never uploaded, so it will be gone.`)) void discard(op.key);
            }}
          >
            Discard
          </button>
        </div>
      ))}
    </div>
  );
}
