// Server-only helpers for the Snow Day Board API routes. Never import from a client component.

/** True when a Supabase error means the table doesn't exist yet (the migration hasn't been run). */
export function isMissingTable(err: { code?: string | null; message?: string | null }): boolean {
  const code = err.code ?? "";
  const msg = (err.message ?? "").toLowerCase();
  return code === "42P01" || code === "PGRST205" || msg.includes("does not exist") || msg.includes("could not find the table");
}

/** YYYY-MM-DD in America/Denver for a Date. */
export function denverDay(d: Date): string {
  return d.toLocaleDateString("en-CA", { timeZone: "America/Denver" });
}
