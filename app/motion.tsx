"use client";

// Small shared motion kit: no library, just CSS transitions and element.animate().
// Everything here can be interrupted (it picks up from where it is on screen) and does nothing,
// or jumps straight to the end, when the device asks for reduced motion.
// The matching styles are in globals.css under "Motion".

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode, RefObject } from "react";
import { createPortal } from "react-dom";

const EASE_OUT = "cubic-bezier(0.23, 1, 0.32, 1)";
const useIsoLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

export function reducedMotion(): boolean {
  return typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** The site zooms tab content on big screens; pointer positions have to be divided by that. */
export function zoomOf(el: Element): number {
  return (el as Element & { currentCSSZoom?: number }).currentCSSZoom ?? 1;
}

function shift(el: Element): { x: number; y: number } {
  const t = getComputedStyle(el).transform;
  if (!t || t === "none") return { x: 0, y: 0 };
  const m = new DOMMatrix(t);
  return { x: m.m41, y: m.m42 };
}

/**
 * The pill that slides between tabs. Put it last inside the row of buttons; it finds the selected one by its
 * aria-current / aria-pressed / aria-selected. `on` is whatever decides which is selected.
 */
export function TabInk({ on }: { on: string }) {
  const ref = useRef<HTMLSpanElement>(null);

  useIsoLayoutEffect(() => {
    const ink = ref.current;
    const row = ink?.parentElement;
    if (!ink || !row) return;
    const place = (slide: boolean) => {
      const btn = row.querySelector<HTMLElement>(':scope > :is([aria-current="page"], [aria-pressed="true"], [aria-selected="true"])');
      if (!btn || btn.offsetWidth === 0) {
        row.removeAttribute("data-ink");
        return;
      }
      const wasOn = row.hasAttribute("data-ink");
      row.setAttribute("data-ink", "");
      let width = 0;
      for (const c of Array.from(row.children) as HTMLElement[]) if (c !== ink) width = Math.max(width, c.offsetLeft + c.offsetWidth);
      const height = row.clientHeight;
      const x = btn.offsetLeft;
      const y = btn.offsetTop;
      ink.style.transition = slide && wasOn ? "" : "none";
      ink.style.width = `${width}px`;
      ink.style.height = `${height}px`;
      ink.style.clipPath = `inset(${y}px ${width - x - btn.offsetWidth}px ${height - y - btn.offsetHeight}px ${x}px round ${getComputedStyle(btn).borderTopLeftRadius})`;
    };
    place(true);
    let first = true;
    const ro = new ResizeObserver(() => {
      if (first) first = false; // fires once on observe
      else place(false);
    });
    // Watch each tab as well as the row: a tab that shows up late (once access loads) or a font swap moves the
    // tabs without changing the row's own size.
    const watch = () => {
      ro.observe(row);
      for (const c of Array.from(row.children)) if (c !== ink) ro.observe(c);
    };
    watch();
    const mo = new MutationObserver(() => {
      ro.disconnect(); // drop tabs that were removed
      watch();
      place(false);
    });
    mo.observe(row, { childList: true });
    return () => {
      ro.disconnect();
      mo.disconnect();
    };
  }, [on]);

  return <span ref={ref} className="tab-ink" aria-hidden="true" />;
}

/** A number that counts to its new value instead of jumping. */
export function Count({ value, format = String }: { value: number; format?: (n: number) => string }) {
  const [shown, setShown] = useState(value);
  const at = useRef(value);
  useEffect(() => {
    const from = at.current;
    if (from === value) return;
    if (reducedMotion()) {
      at.current = value;
      setShown(value);
      return;
    }
    const t0 = performance.now();
    let raf = requestAnimationFrame(function step(t) {
      const p = Math.min(1, Math.max(0, (t - t0) / 450));
      at.current = p === 1 ? value : Math.round(from + (value - from) * (1 - Math.pow(1 - p, 4)));
      setShown(at.current);
      if (p < 1) raf = requestAnimationFrame(step);
    });
    return () => cancelAnimationFrame(raf);
  }, [value]);
  return <>{format(shown)}</>;
}

/** Opens and closes its contents smoothly. Contents exist only while open (or closing). */
export function Expand({ open, children }: { open: boolean; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const anim = useRef<Animation | null>(null);
  const was = useRef(open);
  const [mounted, setMounted] = useState(open);
  if (open && !mounted) setMounted(true);

  useIsoLayoutEffect(() => {
    if (was.current === open) return;
    was.current = open;
    const el = ref.current;
    if (!el) return;
    const running = anim.current;
    const from = running || !open ? el.offsetHeight : 0;
    const fade = running ? getComputedStyle(el).opacity : open ? "0" : "1";
    running?.cancel();
    if (reducedMotion()) {
      if (!open) setMounted(false);
      return;
    }
    el.style.overflow = "hidden";
    const a = el.animate(
      [
        { height: `${from}px`, opacity: fade },
        { height: `${open ? el.scrollHeight : 0}px`, opacity: open ? 1 : 0 },
      ],
      { duration: open ? 260 : 200, easing: EASE_OUT, fill: open ? "none" : "forwards" }
    );
    anim.current = a;
    a.onfinish = () => {
      anim.current = null;
      el.style.overflow = "";
      if (!open) setMounted(false);
    };
  }, [open]);

  if (!mounted) return null;
  return (
    <div ref={ref} style={{ display: "flow-root" }}>
      {children}
    </div>
  );
}

/** ▸ that turns to point down when open. */
export function Caret({ open }: { open: boolean }) {
  return (
    <span className="caret" data-open={open || undefined} aria-hidden="true">
      ▸
    </span>
  );
}

/** A + button that turns into × and resizes to its new label while the thing it opens is open. */
export function MorphButton({ open, label, openLabel, onClick, style }: { open: boolean; label: string; openLabel: string; onClick: () => void; style?: React.CSSProperties }) {
  const ref = useRef<HTMLButtonElement>(null);
  const width = useRef(0);
  useIsoLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.getAnimations().forEach((a) => a.id === "morph" && a.cancel());
    const next = el.offsetWidth;
    if (width.current && width.current !== next && !reducedMotion()) {
      el.animate([{ width: `${width.current}px` }, { width: `${next}px` }], { duration: 220, easing: EASE_OUT, id: "morph" });
    }
    width.current = next;
  }, [open]);
  return (
    <button ref={ref} type="button" className="morph-btn" data-magnetic aria-expanded={open} onClick={onClick} style={style}>
      <svg viewBox="0 0 12 12" data-open={open || undefined} aria-hidden="true">
        <path d="M6 1.5v9M1.5 6h9" />
      </svg>
      {open ? openLabel : label}
    </button>
  );
}

/**
 * When the order of a list changes, each row glides to its new place. Rows are the [data-flip="id"] elements inside `ref`.
 * A row that is mid-glide, or was just let go after a drag, continues from where it is on screen.
 */
export function useFlip(ref: RefObject<HTMLElement>, order: string) {
  const seen = useRef<{ order: string; at: Map<string, { x: number; y: number }> } | null>(null);
  useIsoLayoutEffect(() => {
    const box = ref.current;
    if (!box) {
      seen.current = null;
      return;
    }
    const rows = Array.from(box.querySelectorAll<HTMLElement>("[data-flip]"));
    const at = new Map(rows.map((r) => [r.dataset.flip as string, { x: r.offsetLeft, y: r.offsetTop }]));
    const before = seen.current;
    seen.current = { order, at };
    if (!before || before.order === order) return;
    const still = reducedMotion();
    for (const r of rows) {
      const id = r.dataset.flip as string;
      const now = at.get(id)!;
      const old = before.at.get(id);
      const s = shift(r);
      r.style.transition = "none";
      r.style.transform = "";
      r.getAnimations().forEach((a) => a.id === "flip" && a.cancel());
      if (!still) {
        if (!old) {
          r.animate([{ opacity: 0, transform: "scale(0.97)" }, { opacity: 1, transform: "none" }], { duration: 220, easing: EASE_OUT, id: "flip" });
        } else {
          const x = old.x - now.x + s.x;
          const y = old.y - now.y + s.y;
          if (Math.abs(x) + Math.abs(y) > 0.5) r.animate([{ transform: `translate(${x}px, ${y}px)` }, { transform: "none" }], { duration: 280, easing: EASE_OUT, id: "flip" });
        }
      }
      void r.offsetHeight;
      r.style.transition = "";
    }
  });
}

/**
 * Drag a row by its handle to reorder. Spread the result on the handle inside a [data-flip] row; pair with useFlip on
 * the same list so rows settle into place. Arrow keys on the handle do the same job without dragging.
 */
export function useDragSort(ref: RefObject<HTMLElement>, ids: string[], onOrder: (ids: string[]) => void, disabled: boolean) {
  const stop = useRef<(() => void) | null>(null);
  useEffect(() => () => stop.current?.(), []);

  const moved = (from: number, to: number) => {
    const next = [...ids];
    next.splice(to, 0, ...next.splice(from, 1));
    return next;
  };

  return (id: string) => ({
    onKeyDown: (e: React.KeyboardEvent) => {
      if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
      e.preventDefault();
      const from = ids.indexOf(id);
      const to = from + (e.key === "ArrowUp" ? -1 : 1);
      if (!disabled && to >= 0 && to < ids.length) onOrder(moved(from, to));
    },
    onPointerDown: (e: React.PointerEvent) => {
      const box = ref.current;
      if (disabled || !box || e.button !== 0 || stop.current) return;
      const rows = Array.from(box.querySelectorAll<HTMLElement>("[data-flip]"));
      const from = ids.indexOf(id);
      const row = rows[from];
      if (!row) return;
      const pointer = e.pointerId;
      const startY = e.clientY + window.scrollY;
      const zoom = zoomOf(row);
      const mids = rows.map((r) => r.offsetTop + r.offsetHeight / 2);
      const min = rows[0].offsetTop - row.offsetTop;
      const last = rows[rows.length - 1];
      const max = last.offsetTop + last.offsetHeight - row.offsetTop - row.offsetHeight;
      let to = from;
      row.setAttribute("data-dragging", "");
      rows.forEach((r) => (r.style.transition = r === row ? "none" : ""));

      const move = (ev: PointerEvent) => {
        if (ev.pointerId !== pointer) return;
        const dy = Math.min(max, Math.max(min, (ev.clientY + window.scrollY - startY) / zoom));
        row.style.transform = `translateY(${dy}px)`;
        const top = row.offsetTop + dy;
        const bottom = top + row.offsetHeight;
        to = from;
        while (to < rows.length - 1 && bottom > mids[to + 1]) to++;
        while (to > 0 && top < mids[to - 1]) to--;
        rows.forEach((r, i) => {
          if (r === row) return;
          const by = i > from && i <= to ? -row.offsetHeight : i < from && i >= to ? row.offsetHeight : 0;
          r.style.transform = by ? `translateY(${by}px)` : "";
        });
      };
      const end = (keep: boolean) => {
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", up);
        window.removeEventListener("pointercancel", cancel);
        stop.current = null;
        row.removeAttribute("data-dragging");
        if (keep && to !== from) {
          onOrder(moved(from, to)); // useFlip takes over from the current positions
        } else {
          rows.forEach((r) => {
            r.style.transition = "";
            r.style.transform = "";
          });
        }
      };
      const up = (ev: PointerEvent) => ev.pointerId === pointer && end(true);
      const cancel = (ev: PointerEvent) => ev.pointerId === pointer && end(false);
      stop.current = () => end(false);
      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", up);
      window.addEventListener("pointercancel", cancel);
    },
  });
}

const UNDO_MS = 6000;

/** "Removed · Undo", with a bar showing the time left. Give it a new `key` for each removal. */
export function UndoToast({ label, busy, onUndo, onGone }: { label: string; busy: boolean; onUndo: () => void; onGone: () => void }) {
  const [state, setState] = useState<"in" | "out">("in");
  const gone = useRef(onGone);
  gone.current = onGone;
  useEffect(() => {
    const t = window.setTimeout(() => (state === "in" ? setState("out") : gone.current()), state === "in" ? UNDO_MS : 220);
    return () => window.clearTimeout(t);
  }, [state]);
  // Rendered on <body>: glass cards would otherwise trap a fixed toast inside the card.
  return createPortal(
    <div className="undo-toast" data-state={state} role="status">
      <span className="undo-label">{label}</span>
      <button
        type="button"
        disabled={busy || state === "out"}
        onClick={() => {
          setState("out");
          onUndo();
        }}
      >
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M9 14 4 9l5-5M4 9h10a6 6 0 0 1 0 12h-3" />
        </svg>
        Undo
      </button>
      <span className="undo-time" style={{ animationDuration: `${UNDO_MS}ms` }} aria-hidden="true" />
    </div>,
    document.body
  );
}

/**
 * Mouse-only touches: main buttons ([data-magnetic]) lean toward the pointer, and a soft light follows it across cards.
 * Mounted once per page. Does nothing on touch screens.
 */
export function PointerEffects() {
  useEffect(() => {
    if (!window.matchMedia("(hover: hover) and (pointer: fine)").matches || reducedMotion()) return;
    let raf = 0;
    let last: PointerEvent | null = null;
    let lit: HTMLElement | null = null;
    const frame = () => {
      raf = 0;
      const e = last;
      if (!e) return;
      const target = e.target instanceof Element ? e.target : null;
      const card = target?.closest<HTMLElement>(".shell .card") ?? null;
      if (lit && lit !== card) lit.style.setProperty("--lit", "0");
      lit = card;
      if (card) {
        const r = card.getBoundingClientRect();
        const z = zoomOf(card);
        card.style.setProperty("--mx", `${(e.clientX - r.left) / z}px`);
        card.style.setProperty("--my", `${(e.clientY - r.top) / z}px`);
        card.style.setProperty("--lit", "1");
      }
      document.querySelectorAll<HTMLElement>("[data-magnetic]").forEach((b) => {
        const r = b.getBoundingClientRect();
        const z = zoomOf(b);
        const [tx, ty] = (b.dataset.pull ?? "0 0").split(" ").map(Number);
        const dx = (e.clientX - (r.left + r.width / 2)) / z + tx;
        const dy = (e.clientY - (r.top + r.height / 2)) / z + ty;
        const near = Math.abs(dx) < r.width / z / 2 + 28 && Math.abs(dy) < r.height / z / 2 + 28;
        const x = near ? Math.max(-8, Math.min(8, dx * 0.18)) : 0;
        const y = near ? Math.max(-8, Math.min(8, dy * 0.25)) : 0;
        b.dataset.pull = `${x} ${y}`;
        b.style.translate = near ? `${x}px ${y}px` : "";
      });
    };
    const move = (e: PointerEvent) => {
      last = e;
      if (!raf) raf = requestAnimationFrame(frame);
    };
    window.addEventListener("pointermove", move, { passive: true });
    return () => {
      window.removeEventListener("pointermove", move);
      cancelAnimationFrame(raf);
    };
  }, []);
  return null;
}
