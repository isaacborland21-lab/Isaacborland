"use client";

import { ChangeEvent, useState } from "react";
import styles from "../graffiti/graffiti.module.css";
import { PhotoViewer } from "../PhotoViewer";
import { apiJson, shrinkPhoto } from "../graffiti/clientUtil";
import { errMsg } from "../graffiti/GraffitiTab";
import { MAX_MORE_PHOTOS, Sidewalk, SidewalkPhoto } from "@/lib/sidewalks";

/** The photos beyond before / after: add several at once, any time, on site or after the job is done. */
export function MorePhotos({
  row,
  tz,
  toast,
  onPhotos,
}: {
  row: Sidewalk;
  tz: string;
  toast: (msg: string) => void;
  onPhotos: (id: number, photos: SidewalkPhoto[]) => void;
}) {
  const photos = row.photos;
  const room = MAX_MORE_PHOTOS - photos.length;
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [removing, setRemoving] = useState<number | null>(null);
  const [viewer, setViewer] = useState<number | null>(null);
  const busy = progress !== null;

  async function add(files: File[]) {
    if (files.length === 0 || busy) return;
    const take = files.slice(0, Math.max(0, room));
    let added = 0;
    let unreadable = 0;
    let stopped = "";
    for (let i = 0; i < take.length; i++) {
      setProgress({ done: i, total: take.length });
      let blob: Blob;
      try {
        blob = await shrinkPhoto(take[i]);
      } catch {
        unreadable++; // this phone can't read that picture: skip it and carry on with the rest
        continue;
      }
      try {
        const fd = new FormData();
        fd.set("photo", blob, "photo.jpg");
        const res = await apiJson<{ photos: SidewalkPhoto[] }>(`/api/sidewalks/${row.id}/photos`, { method: "POST", body: fd });
        onPhotos(row.id, res.photos);
        added++;
      } catch (e) {
        stopped = errMsg(e); // no signal or a server problem: stop here so nothing is silently lost
        break;
      }
    }
    setProgress(null);
    const parts: string[] = [];
    if (stopped) parts.push(`Added ${added} of ${take.length}. ${stopped.replace(/\.?$/, ".")} Choose the other ${take.length - added - unreadable} again.`);
    else if (added) parts.push(added === 1 ? "Photo added" : `${added} photos added`);
    if (unreadable) parts.push(`${unreadable} could not be read on this phone.`);
    if (files.length > take.length) parts.push(`Only room for ${take.length} more (${MAX_MORE_PHOTOS} per property).`);
    toast(parts.join(". ").replace(/\.\. /g, ". "));
  }

  async function remove(p: SidewalkPhoto) {
    if (!window.confirm("Remove this photo? This can't be undone.")) return;
    setRemoving(p.id);
    try {
      const res = await apiJson<{ photos: SidewalkPhoto[] }>(`/api/sidewalks/${row.id}/photos/${p.id}`, { method: "DELETE" });
      onPhotos(row.id, res.photos);
      toast("Photo removed");
    } catch (e) {
      toast(`Not removed: ${errMsg(e)}`);
    } finally {
      setRemoving(null);
    }
  }

  const shots = photos.map((p) => ({
    url: `/api/sidewalks/photo/${encodeURIComponent(p.name)}`,
    label: `${p.by ?? "Crew"} \u00b7 ${new Date(p.at).toLocaleString("en-US", { timeZone: tz, month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}`,
  }));
  const pick = (e: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = "";
    void add(files);
  };

  return (
    <div className={styles.morePhotos} data-testid="more-photos">
      <span className={styles.lbl}>Extra photos{photos.length ? ` (${photos.length})` : " (optional)"}</span>
      {photos.length > 0 && (
        <div className={styles.photoGrid}>
          {photos.map((p, i) => (
            <figure key={p.id} data-testid="more-photo">
              <button type="button" className={styles.photoBtn} onClick={() => setViewer(i)} aria-label="View this photo full size">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={shots[i].url} alt={`Extra photo by ${p.by ?? "crew"}`} loading="lazy" />
              </button>
              <button type="button" className={styles.photoX} aria-label="Remove this photo" disabled={removing === p.id} onClick={() => void remove(p)}>
                {"\u00d7"}
              </button>
              <figcaption>{shots[i].label}</figcaption>
            </figure>
          ))}
        </div>
      )}
      {room > 0 ? (
        <div className={styles.row} style={{ marginTop: photos.length ? 10 : 4 }}>
          <label className={`${styles.addBtn} ${busy ? styles.busy : ""}`}>
            <input type="file" accept="image/*" capture="environment" data-testid="more-camera" disabled={busy} onChange={pick} />
            Take extra photo
          </label>
          <label className={`${styles.addBtn} ${busy ? styles.busy : ""}`}>
            <input type="file" accept="image/*" multiple data-testid="more-library" disabled={busy} onChange={pick} />
            Choose photos
          </label>
        </div>
      ) : (
        <div className={styles.hint}>This property has the most extra photos it can hold ({MAX_MORE_PHOTOS}).</div>
      )}
      {progress && (
        <div className={styles.hint} role="status">
          Uploading {progress.done + 1} of {progress.total}...
        </div>
      )}
      {viewer !== null && shots[viewer] && <PhotoViewer photos={shots} index={viewer} onIndex={setViewer} onClose={() => setViewer(null)} />}
    </div>
  );
}
