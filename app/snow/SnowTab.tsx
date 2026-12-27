"use client";

import { useEffect, useState } from "react";
import g from "../graffiti/graffiti.module.css";
import s from "./snow.module.css";
import b from "./snowboard.module.css";
import { fmtDistance } from "@/lib/snow";
import Dispatch from "./Dispatch";
import SnowBoard from "./SnowBoard";
import { TabInk } from "../motion";

type SnowView = "dispatch" | "board";

// Snow removal is run entirely from the dispatch board: the owner sets up routes and spots, assigns the
// crew, picks the storm size, and draws a plow plan on the aerial map for each spot; the crew work their
// list and mark each spot done. GPS here is only used to show how far each spot is and "you are here" on
// the plow-plan map.

type Gps = "off" | "wait" | "ok" | "denied" | "none";
type Here = { lat: number; lng: number; acc: number } | null;

export default function SnowTab({ isOwner, active = true }: { isOwner: boolean; active?: boolean }) {
  const [here, setHere] = useState<Here>(null);
  const [gps, setGps] = useState<Gps>("off");
  const [view, setView] = useState<SnowView>("dispatch");

  // GPS only while the tab is on screen (it costs battery)
  useEffect(() => {
    if (!active) return;
    if (!("geolocation" in navigator)) {
      setGps("none");
      return;
    }
    setGps((g0) => (g0 === "ok" ? g0 : "wait"));
    const id = navigator.geolocation.watchPosition(
      (p) => {
        setHere({ lat: p.coords.latitude, lng: p.coords.longitude, acc: p.coords.accuracy });
        setGps("ok");
      },
      (e) => setGps(e.code === 1 ? "denied" : "wait"),
      { enableHighAccuracy: true, maximumAge: 10_000, timeout: 30_000 },
    );
    return () => navigator.geolocation.clearWatch(id);
  }, [active]);

  const gpsChip =
    gps === "ok" && here
      ? { cls: here.acc <= 50 ? s.gpsOk : here.acc <= 300 ? s.gpsWarn : s.gpsBad, text: `GPS ±${fmtDistance(here.acc)}` }
      : gps === "denied"
        ? { cls: s.gpsBad, text: "Location off" }
        : gps === "none"
          ? { cls: s.gpsBad, text: "No GPS" }
          : { cls: s.gpsWarn, text: "Finding you…" };

  return (
    <section className={`${g.root} ${s.snowSkin}`} data-testid="snow-tab">
      <div className={g.head}>
        <h2 className={g.title}>Snow removal</h2>
        <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          <div className={b.toggle} role="tablist" aria-label="Snow view">
            <button
              role="tab"
              aria-selected={view === "dispatch"}
              className={`${b.segBtn} ${view === "dispatch" ? b.segOn : ""}`}
              onClick={() => setView("dispatch")}
            >
              Dispatch
            </button>
            <button
              role="tab"
              aria-selected={view === "board"}
              className={`${b.segBtn} ${view === "board" ? b.segOn : ""}`}
              onClick={() => setView("board")}
            >
              Crew &amp; weather
            </button>
            <TabInk on={view} />
          </div>
          {isOwner && (
            <a className={g.linkbtn} href="/snow/invoice" data-testid="snow-invoicing-link" style={{ textDecoration: "none" }}>
              Invoicing
            </a>
          )}
          {view === "dispatch" && (
            <span className={`${s.gps} ${gpsChip.cls}`} data-testid="snow-gps">
              {gpsChip.text}
            </span>
          )}
        </div>
      </div>

      <div style={{ display: view === "dispatch" ? "block" : "none" }}>
        <Dispatch isOwner={isOwner} here={here} active={active && view === "dispatch"} />
      </div>
      {view === "board" && <SnowBoard active={active && view === "board"} />}
    </section>
  );
}
