// Client-safe labels for Admin -> Merge accounts. The work itself is in app/api/admin/merge/route.ts and
// supabase/account_merge.sql.

/** What a "table.column" count from the database means, in plain words. Unknown keys fall back to the key. */
export const MERGE_LABEL: Record<string, string> = {
  "graffiti_incidents.created_by": "graffiti tags logged",
  "graffiti_incidents.claimed_by": "graffiti tags taken",
  "graffiti_incidents.deleted_by": "graffiti tags deleted",
  "graffiti_photos.added_by": "graffiti photos added",
  "graffiti_history.created_by": "graffiti history entries",
  "graffiti_invoices.invoiced_by": "graffiti invoices marked sent",
  "job_invoices.invoiced_by": "job invoices marked sent",
  "jobs.created_by": "work orders, lawn and other jobs logged",
  "sidewalk_jobs.created_by": "sidewalk jobs logged",
  "snow_dispatch_locations.assigned_to": "snow spots pinned to them",
  "snow_dispatch_route_assignees.user_id": "snow routes they're on",
  "snow_dispatch_route_assignees.duplicate": "snow routes both accounts were on (kept once)",
  "snow_dispatch_log.by_user": "plow log entries",
  "snowday_override.set_by": "snow schedule changes",
  "patrol_points.user_id": "patrol GPS points",
  "push_devices.user_id": "phones getting crew alerts",
  "coverage_cells.last_by": "coverage map squares",
  "tab_content.updated_by": "page edits",
  "project_suggestions.submitter_id": "suggestions sent",
  "project_suggestions.reviewed_by": "suggestions reviewed",
};

export type MergeCounts = Record<string, number>;

/** "12 graffiti tags logged, 3 plow log entries" — or "nothing to move". */
export function describeCounts(counts: MergeCounts | null | undefined): string {
  const parts = Object.entries(counts ?? {})
    .filter(([, n]) => Number(n) > 0)
    .map(([k, n]) => `${n} ${MERGE_LABEL[k] ?? k}`);
  return parts.length > 0 ? parts.join(", ") : "nothing to move";
}

export type MergeRecord = {
  id: number;
  primaryId: string;
  secondaryId: string;
  mergedAt: string;
  counts: MergeCounts;
  undoneAt: string | null;
};
