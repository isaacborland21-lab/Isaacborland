"use client";

// The installed app has no browser Back button or download bar, so a few links that are fine in Safari would leave
// the crew stuck there. This handles them for the whole app, and does nothing in a normal browser:
//  - a spreadsheet, map file or list opens the phone's Save / Share menu instead of replacing the page
//  - "Back to ..." on an invoice or report returns to the crew page when that is where the person came from

import { useEffect, useState } from "react";
import { isNativeApp } from "@/lib/native";
import styles from "./swipeClose.module.css";

const HOME_KEY = "appHome";

export default function AppExits() {
  const [note, setNote] = useState<{ text: string; file?: File } | null>(null);

  useEffect(() => {
    if (!isNativeApp()) return;

    async function grab(href: string, name: string) {
      setNote({ text: "Getting the file…" });
      try {
        const res = await fetch(href);
        if (!res.ok) throw new Error();
        const named = name || res.headers.get("Content-Disposition")?.match(/filename="?([^";]+)/)?.[1] || "download.csv";
        const blob = await res.blob();
        const file = new File([blob], named, { type: blob.type.split(";")[0] || "application/octet-stream" });
        setNote({ text: `${named} is ready.`, file });
      } catch {
        setNote({ text: "Couldn't get the file. Check your signal and try again." });
      }
    }

    const onClick = (e: MouseEvent) => {
      const a = e.target instanceof Element ? e.target.closest<HTMLAnchorElement>("a[href]") : null;
      if (!a || e.defaultPrevented || a.target === "_blank") return;
      const url = new URL(a.href);
      const here = window.location;
      if (a.hasAttribute("download") || /^(csv|xlsx)$/.test(url.searchParams.get("format") ?? "")) {
        e.preventDefault();
        void grab(a.href, a.download);
        return;
      }
      const toHub = url.origin === here.origin && url.pathname === "/" && url.searchParams.has("tab");
      if (!toHub || here.pathname === "/" || here.pathname === "/crew") return;
      try {
        if (window.sessionStorage.getItem(HOME_KEY) !== "/crew") return;
      } catch {
        return;
      }
      e.preventDefault();
      here.assign("/crew");
    };

    try {
      const p = window.location.pathname;
      if (p === "/" || p === "/crew") window.sessionStorage.setItem(HOME_KEY, p);
    } catch {
      /* private mode: Back goes to the full site */
    }
    document.addEventListener("click", onClick);
    return () => document.removeEventListener("click", onClick);
  }, []);

  if (!note) return null;
  const { file } = note;
  return (
    <div className={styles.file} role="status" data-testid="app-file">
      <span>{note.text}</span>
      {file && (
        <button
          type="button"
          className={styles.share}
          onClick={() => {
            navigator.share({ files: [file] }).then(
              () => setNote(null),
              (e: Error) => e.name !== "AbortError" && setNote({ text: "This phone couldn't share the file." }),
            );
          }}
        >
          Save or share
        </button>
      )}
      <button type="button" className={styles.x} onClick={() => setNote(null)} aria-label="Close">
        ×
      </button>
    </div>
  );
}
