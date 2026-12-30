"use client";

// One way out of every pop-up and photo: it slides up when it opens, follows a finger dragged down, and slides back
// down when it closes (X, tap outside, Escape or swipe). With "reduce motion" on, it simply appears and disappears.

import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { reducedMotion, zoomOf } from "./motion";
import styles from "./swipeClose.module.css";

const EASE_OUT = "cubic-bezier(0.23, 1, 0.32, 1)";
const OUT_MS = 220;
const useIsoLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

/** A finger on one of these is typing, picking or moving a map, never closing the pop-up. */
const NOT_A_SWIPE = "input, textarea, select, .leaflet-container, [contenteditable='true']";

type Options = {
  /** For a pop-up that stays in the page while hidden; most exist only while open. */
  open?: boolean;
  /** The pop-up's own CSS already slides it in and out, so only the finger-following is added here. */
  ownSlide?: boolean;
  /** Ask before closing if something was typed and not saved. */
  confirmEdits?: boolean;
  /** Same, for edits that aren't typed (a drawing). */
  unsaved?: boolean;
};

/**
 * Put `back` on the dark backdrop and `panel` on the part that slides.
 * `dismiss` is for the person closing it (asks about unsaved edits); `close` is for after a save.
 */
export function useSwipeClose<P extends HTMLElement = HTMLDivElement>(onClose: () => void, { open = true, ownSlide = false, confirmEdits = false, unsaved = false }: Options = {}) {
  const back = useRef<HTMLDivElement>(null);
  const panel = useRef<P>(null);
  const y = useRef(0); // how far down the finger has pulled it, in the panel's own pixels
  const tint = useRef(""); // the backdrop's colour at rest
  const typed = useRef(false);
  const closing = useRef<number | null>(null);
  const latest = useRef({ onClose, unsaved, ownSlide });
  latest.current = { onClose, unsaved, ownSlide };

  /** Distance from where the panel is now to just below the screen. */
  const toBottom = (el: HTMLElement) => Math.max(0, window.innerHeight - el.getBoundingClientRect().top) / zoomOf(el);

  const settle = useCallback(() => {
    const el = panel.current;
    const from = y.current;
    y.current = 0;
    if (back.current) back.current.style.backgroundColor = "";
    if (!el) return;
    el.style.translate = "";
    if (from && !reducedMotion()) el.animate([{ translate: `0 ${from}px` }, { translate: "0 0" }], { duration: 260, easing: EASE_OUT });
  }, []);

  const close = useCallback(() => {
    if (closing.current !== null) return;
    const el = panel.current;
    if (!el || latest.current.ownSlide || reducedMotion()) {
      latest.current.onClose();
      settle();
      return;
    }
    const from = y.current;
    const keep = { duration: OUT_MS, easing: "ease-in", fill: "forwards" as const };
    const now = back.current ? getComputedStyle(back.current).backgroundColor : "";
    el.animate([{ translate: `0 ${from}px` }, { translate: `0 ${from + toBottom(el)}px` }], keep);
    back.current?.animate([{ backgroundColor: now }, { backgroundColor: "transparent" }], keep);
    // a timer, not onfinish: it must still close if the phone pauses animations
    closing.current = window.setTimeout(() => latest.current.onClose(), OUT_MS);
  }, [settle]);

  const dismiss = useCallback(() => {
    if (closing.current !== null) return;
    if ((typed.current || latest.current.unsaved) && !window.confirm("Close without saving your changes?")) settle();
    else close();
  }, [close, settle]);

  useEffect(
    () => () => {
      if (closing.current !== null) window.clearTimeout(closing.current);
      closing.current = null;
    },
    [],
  );

  useIsoLayoutEffect(() => {
    const el = panel.current;
    if (!open || !el) return;
    typed.current = false;
    tint.current = back.current ? getComputedStyle(back.current).backgroundColor : "";
    if (ownSlide || reducedMotion()) return;
    el.animate([{ translate: `0 ${toBottom(el)}px` }, { translate: "0 0" }], { duration: 320, easing: EASE_OUT });
    back.current?.animate([{ backgroundColor: "transparent" }, { backgroundColor: tint.current }], { duration: 220, easing: "ease-out" });
  }, [open, ownSlide]);

  useEffect(() => {
    const el = panel.current;
    if (!open || !el) return;
    const area: HTMLElement = back.current?.contains(el) ? back.current : el;
    let start: { x: number; y: number } | null = null;
    let dragging = false;
    let last = { at: 0, y: 0, speed: 0 };

    const down = (e: TouchEvent) => {
      if (dragging) settle(); // a second finger landed: let go
      start = null;
      dragging = false;
      const at = e.target instanceof Element ? e.target : null;
      if (e.touches.length !== 1 || closing.current !== null || !at || at.closest(NOT_A_SWIPE)) return;
      if ((window.visualViewport?.scale ?? 1) > 1.01) return; // pinched in: the finger is looking around the photo
      for (let n: Element | null = at; n; n = n === area ? null : n.parentElement) if (n.scrollTop > 0) return; // scroll back up first
      start = { x: e.touches[0].clientX, y: e.touches[0].clientY };
    };
    const move = (e: TouchEvent) => {
      if (!start) return;
      const t = e.touches[0];
      const dx = t.clientX - start.x;
      const dy = t.clientY - start.y;
      if (!dragging) {
        if (dx === 0 && dy === 0) return;
        if (dy <= Math.abs(dx) || !e.cancelable) {
          start = null; // up or sideways: an ordinary scroll
          return;
        }
        dragging = true;
        el.getAnimations().forEach((a) => a.cancel());
        last = { at: e.timeStamp, y: dy, speed: 0 };
      }
      e.preventDefault();
      const ms = e.timeStamp - last.at;
      if (ms > 0) last = { at: e.timeStamp, y: dy, speed: (dy - last.y) / ms };
      y.current = Math.max(0, dy) / zoomOf(el);
      el.style.translate = `0 ${y.current}px`;
      const c = tint.current.match(/[\d.]+/g);
      if (back.current && c && c.length >= 3) {
        const left = Math.max(0.15, 1 - (Math.max(0, dy) / window.innerHeight) * 1.2);
        back.current.style.backgroundColor = `rgba(${c[0]}, ${c[1]}, ${c[2]}, ${Number(c[3] ?? 1) * left})`;
      }
    };
    const up = (e: TouchEvent) => {
      if (!dragging) return;
      dragging = false;
      start = null;
      const flick = e.timeStamp - last.at < 80 && last.speed > 0.5 && last.y > 30;
      if (e.type === "touchend" && last.speed > -0.2 && (flick || last.y > Math.min(140, window.innerHeight * 0.2))) dismiss();
      else settle();
    };
    const input = (e: Event) => {
      if (!(e.target instanceof HTMLInputElement && e.target.type === "file")) typed.current = true; // photos upload by themselves
    };

    area.addEventListener("touchstart", down, { passive: true });
    area.addEventListener("touchmove", move, { passive: false });
    area.addEventListener("touchend", up);
    area.addEventListener("touchcancel", up);
    if (confirmEdits) el.addEventListener("input", input);
    return () => {
      area.removeEventListener("touchstart", down);
      area.removeEventListener("touchmove", move);
      area.removeEventListener("touchend", up);
      area.removeEventListener("touchcancel", up);
      el.removeEventListener("input", input);
    };
  }, [open, confirmEdits, dismiss, settle]);

  return { back, panel, close, dismiss };
}

/** The grab bar and X that stay at the top of a sheet while it scrolls. Goes first inside the sheet. */
export function SheetTop({ onClose }: { onClose: () => void }) {
  return (
    <div className={styles.top}>
      <span className={styles.grab} aria-hidden="true" />
      <button type="button" className={styles.x} onClick={onClose} aria-label="Close" data-testid="sheet-close">
        ×
      </button>
    </div>
  );
}
