"use client";

import { useCallback, useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { useSwipeClose } from "./swipeClose";
import styles from "./photoViewer.module.css";

// A full-screen photo viewer that stays on the page (instead of opening the photo in a new browser tab).
// Close it with the X, a swipe down, Escape, or a tap outside the photo. With more than one photo, the arrows (or the
// keyboard arrow keys) page through them. It is drawn on top of the whole page, so a detail sheet underneath
// stays open when the viewer closes.

export type ViewerPhoto = { url: string; label?: string };

export function PhotoViewer({ photos, index, onIndex, onClose }: { photos: ViewerPhoto[]; index: number; onIndex: (i: number) => void; onClose: () => void }) {
  const closeBtn = useRef<HTMLButtonElement>(null);
  const n = photos.length;
  const { back, panel, dismiss } = useSwipeClose<HTMLImageElement>(onClose);
  const go = useCallback((d: number) => onIndex((index + d + n) % n), [index, n, onIndex]);

  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    closeBtn.current?.focus();
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prevOverflow;
      opener?.focus?.();
    };
  }, []);

  useEffect(() => {
    // Captured on the window and stopped there, so the sheet underneath (which also listens for Escape) never sees the key.
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") dismiss();
      else if (e.key === "ArrowRight" && n > 1) go(1);
      else if (e.key === "ArrowLeft" && n > 1) go(-1);
      else return;
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [go, n, dismiss]);

  const photo = photos[index];
  if (!photo || typeof document === "undefined") return null;
  const stop = (e: { stopPropagation: () => void }) => e.stopPropagation();

  return createPortal(
    // React events bubble through a portal to the component that opened it, so every click is stopped here:
    // a tap on the dark area closes the viewer, and nothing reaches the sheet underneath.
    <div
      ref={back}
      className={styles.back}
      role="dialog"
      aria-modal="true"
      aria-label={photo.label ? `${photo.label} photo` : "Photo"}
      onClick={(e) => {
        stop(e);
        dismiss();
      }}
      data-testid="photo-viewer"
    >
      <button ref={closeBtn} type="button" className={styles.close} onClick={(e) => { stop(e); dismiss(); }} aria-label="Close photo" data-testid="photo-viewer-close">
        ×
      </button>
      {n > 1 && (
        <button type="button" className={`${styles.nav} ${styles.prev}`} onClick={(e) => { stop(e); go(-1); }} aria-label="Previous photo" data-testid="photo-viewer-prev">
          ‹
        </button>
      )}
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img ref={panel} className={styles.img} src={photo.url} alt={photo.label ? `${photo.label} photo` : "Photo"} onClick={stop} data-testid="photo-viewer-img" />
      {n > 1 && (
        <button type="button" className={`${styles.nav} ${styles.next}`} onClick={(e) => { stop(e); go(1); }} aria-label="Next photo" data-testid="photo-viewer-next">
          ›
        </button>
      )}
      {(photo.label || n > 1) && (
        <span className={styles.cap} onClick={stop} data-testid="photo-viewer-cap">
          {photo.label}
          {photo.label && n > 1 ? " · " : ""}
          {n > 1 ? `${index + 1} / ${n}` : ""}
        </span>
      )}
    </div>,
    document.body,
  );
}
