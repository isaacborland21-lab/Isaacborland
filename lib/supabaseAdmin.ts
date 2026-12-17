import { createClient } from "@supabase/supabase-js";

// Server-only client using the service role key, which bypasses row level
// security entirely. NEVER import this file from a "use client" component
// or otherwise let it reach the browser bundle — it belongs in API routes
// only.
export function getSupabaseAdmin() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    throw new Error("Supabase server environment variables are not configured.");
  }
  return createClient(url, key, {
    auth: { persistSession: false },
  });
}

export const VALID_TABS = ["home", "projects", "food", "about", "contact", "graffiti", "workorders", "lawn", "otherjobs", "snow", "sidewalks", "poker"] as const;
export type ValidTab = (typeof VALID_TABS)[number];

export function isValidTab(tab: string): tab is ValidTab {
  return (VALID_TABS as readonly string[]).includes(tab);
}

// Extra per-user switches that are not tabs. "invoice" lets someone who already has a graffiti / work order /
// lawn / other-jobs tab open that tab's monthly invoice (view, download, mark as invoiced) and see its prices.
// Rates and the template stay owner-only.
// "snowStorm" lets someone who already has the snow tab set the day's storm type (light / heavy / 4"+)
// from their own account.
// "snowManage" lets someone who already has the snow tab run the dispatch board like the owner: see every
// route and spot, assign crew (Assign tab), add/edit/remove spots and routes and their plow plans (Manage
// tab), see the plow log, and reset the board. Only the owner can hand it out (Admin tab is owner-only).
export const EXTRA_PERMISSIONS = ["invoice", "snowStorm", "snowManage"] as const;
export type ExtraPermission = (typeof EXTRA_PERMISSIONS)[number];
export function isValidPermission(p: string): p is ValidTab | ExtraPermission {
  return isValidTab(p) || (EXTRA_PERMISSIONS as readonly string[]).includes(p);
}

export type PublicMetadata = {
  owner?: boolean;
  tabAdmin?: Partial<Record<ValidTab | ExtraPermission, boolean>>;
};

// Applied automatically to every new sign-up (see app/api/webhooks/clerk/route.ts). Sign-up is open to
// anyone, so a new account starts with no access at all: no tab, and no edit rights anywhere. The owner
// approves crew from the Admin tab ("New sign-ups waiting"), which grants the right role in one tap.
export const DEFAULT_TAB_ADMIN: Partial<Record<ValidTab, boolean>> = {};

export function canEditTab(metadata: PublicMetadata | null | undefined, tab: ValidTab): boolean {
  if (!metadata) return false;
  if (metadata.owner === true) return true;
  return metadata.tabAdmin?.[tab] === true;
}

/** The owner, or a crew account that has the given tab (graffiti by default) AND the invoice switch. */
export function canInvoice(metadata: PublicMetadata | null | undefined, tab: ValidTab = "graffiti"): boolean {
  if (!metadata) return false;
  if (metadata.owner === true) return true;
  return metadata.tabAdmin?.[tab] === true && metadata.tabAdmin?.invoice === true;
}
