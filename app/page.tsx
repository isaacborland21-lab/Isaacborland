"use client";

import { useEffect, useRef, useState } from "react";
import { SignOutButton, UserButton, useUser } from "@clerk/nextjs";
import WeatherEffects, { WeatherInfo } from "./WeatherEffects";
import FoodTab, { FoodContent } from "./FoodTab";
import ProjectsTab from "./ProjectsTab";
import GraffitiTab from "./graffiti/GraffitiTab";
import JobsTab from "./jobs/JobsTab";
import SnowTab from "./snow/SnowTab";
import SidewalksTab from "./sidewalks/SidewalksTab";
import PokerTab, { PokerContent, normalizePoker } from "./poker/PokerTab";
import { normalizeProjects, Project } from "@/lib/projects";
import { readUrl, writeUrl } from "@/lib/urlState";
import { MergeCounts, MergeRecord, describeCounts } from "@/lib/accountMerge";
import { APPROVE_ROLES, ROLES, ROLE_LABEL, Role, applyRole, isRole, isWaitingForAccess, roleOf } from "@/lib/roles";
import AliveBackground from "./AliveBackground";
import { isNativeApp } from "@/lib/native";
import CrewAlert from "./CrewAlert";
import { PointerEffects, TabInk } from "./motion";
import { DEFAULT_PLAN } from "./foodDefaults";

const seasonLabels: Record<string, string> = {
  fall: "Fall theme",
  winter: "Winter theme",
  spring: "Spring theme",
  summer: "Summer theme",
};

const baseTabs = ["Home", "Projects", "Graffiti", "Work orders", "Lawn care", "Other jobs", "Snow removal", "Sidewalks", "Food", "Poker", "About", "Contact"] as const;
type Tab = (typeof baseTabs)[number] | "Admin";

// Nav groups. The top bar shows Home · Work · Personal · Admin; a group with
// more than one visible tab gets a second row of sub-tabs. Addresses stay
// per-tab (?tab=graffiti, ?tab=lawn care…), so every existing link still works.
type GroupId = "work" | "personal";
type TabGroup = { id: GroupId; label: "Work" | "Personal"; tabs: readonly Tab[] };
const tabGroups: readonly TabGroup[] = [
  { id: "work", label: "Work", tabs: ["Graffiti", "Work orders", "Lawn care", "Other jobs", "Snow removal", "Sidewalks"] },
  { id: "personal", label: "Personal", tabs: ["Projects", "Food", "Poker", "About", "Contact"] },
];
const groupOf = (tab: Tab) => tabGroups.find((g) => g.tabs.includes(tab)) ?? null;
// Top-bar order: plain tabs and groups.
const navOrder: readonly (Tab | GroupId)[] = ["Home", "work", "personal", "Admin"];
type NavItem = { kind: "tab"; tab: Tab } | { kind: "group"; group: TabGroup; visible: Tab[] };
const LAST_IN_GROUP_KEY = "navLastInGroup";

const mono = "'IBM Plex Mono', monospace";
const sans = "'IBM Plex Sans', sans-serif";

const inputStyle: React.CSSProperties = {
  width: "100%",
  background: "var(--bg)",
  border: "1px solid var(--surface-border)",
  borderRadius: 4,
  color: "var(--text)",
  fontFamily: sans,
  fontSize: 14,
  padding: "8px 10px",
};

const buttonBase: React.CSSProperties = {
  fontFamily: sans,
  fontSize: 13,
  padding: "8px 14px",
  borderRadius: 4,
  cursor: "pointer",
};

const saveButtonStyle: React.CSSProperties = {
  ...buttonBase,
  background: "var(--accent)",
  border: "none",
  color: "#1a0f08",
  fontWeight: 600,
};

const cancelButtonStyle: React.CSSProperties = {
  ...buttonBase,
  background: "none",
  border: "1px solid var(--surface-border)",
  color: "var(--text-dim)",
};

const editButtonStyle: React.CSSProperties = {
  background: "none",
  border: "none",
  cursor: "pointer",
  fontFamily: mono,
  fontSize: 12,
  color: "var(--accent)",
  padding: 0,
};

const errorStyle: React.CSSProperties = {
  fontFamily: sans,
  fontSize: 13,
  color: "#e88",
  margin: "8px 0 0 0",
};

type HomeContent = { headline: string; body: string };
type AboutContent = { body: string };
type ContactContent = { body: string; email: string };

type TabContentData = {
  home: HomeContent;
  projects: Project[];
  food: FoodContent;
  poker?: PokerContent;
  about: AboutContent;
  contact: ContactContent;
};

type EditableTab = "home" | "projects" | "graffiti" | "workorders" | "lawn" | "otherjobs" | "snow" | "sidewalks" | "food" | "poker" | "about" | "contact";

// Which nav tab corresponds to each permission key, in display order —
// used to build the visible tab list for a given identity (real or
// previewed): a tab only shows up in nav if that identity can edit it.
const tabLabelForKey: Record<EditableTab, Tab> = {
  home: "Home",
  projects: "Projects",
  graffiti: "Graffiti",
  workorders: "Work orders",
  lawn: "Lawn care",
  otherjobs: "Other jobs",
  snow: "Snow removal",
  sidewalks: "Sidewalks",
  food: "Food",
  poker: "Poker",
  about: "About",
  contact: "Contact",
};

type PublicMetadata = {
  owner?: boolean;
  tabAdmin?: Partial<Record<EditableTab | "invoice" | "snowStorm" | "snowManage", boolean>>;
};

type AdminUser = {
  id: string;
  email: string;
  firstName: string | null;
  lastName?: string | null;
  createdAt?: number;
  lastActiveAt?: number | null;
  owner: boolean;
  tabAdmin: Partial<Record<EditableTab | "invoice" | "snowStorm" | "snowManage", boolean>>;
  // Account linking: a secondary account points at its main account; the main account lists its secondaries.
  linkedTo?: string | null;
  linkedAccounts?: string[];
};

// What the Admin tab's "View as" selector lets the owner preview: either a
// real user's actual metadata, or one of the built-in presets below. The
// rest of the page renders exactly as it would for someone with this
// metadata — same visible tabs, same edit buttons — without touching the
// owner's own Clerk session or anyone else's permissions.
type PreviewTarget = {
  id: string;
  label: string;
  metadata: PublicMetadata;
};

// Mirrors DEFAULT_TAB_ADMIN in lib/supabaseAdmin.ts (what a brand-new
// sign-up actually gets via the Clerk webhook). Kept as a separate literal
// because that file is server-only and must never reach the client bundle.
// If you change one, change the other. A new sign-up starts with no access until the owner approves it.
const DEFAULT_NEW_USER_TAB_ADMIN: Partial<Record<EditableTab, boolean>> = {};

const emptyFood: FoodContent = { recipes: [], todos: [] };

function Card({ children, corner }: { children: React.ReactNode; corner?: React.ReactNode }) {
  return (
    <div className="card">
      {corner && <div style={{ position: "absolute", top: 16, right: 16 }}>{corner}</div>}
      {children}
    </div>
  );
}

function HomeTab({
  data,
  editable,
  onSave,
}: {
  data: HomeContent;
  editable: boolean;
  onSave: (next: HomeContent) => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [headline, setHeadline] = useState(data.headline);
  const [body, setBody] = useState(data.body);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setHeadline(data.headline);
    setBody(data.body);
  }, [data]);

  if (editing) {
    return (
      <Card>
        <input value={headline} onChange={(e) => setHeadline(e.target.value)} style={inputStyle} />
        <textarea
          value={body}
          onChange={(e) => setBody(e.target.value)}
          rows={4}
          style={{ ...inputStyle, marginTop: 12, resize: "vertical" }}
        />
        {error && <p style={errorStyle}>{error}</p>}
        <div style={{ display: "flex", gap: 8, marginTop: 12 }}>
          <button
            disabled={saving}
            style={saveButtonStyle}
            onClick={async () => {
              setSaving(true);
              setError(null);
              try {
                await onSave({ headline, body });
                setEditing(false);
              } catch (e) {
                setError((e as Error).message);
              } finally {
                setSaving(false);
              }
            }}
          >
            {saving ? "Saving…" : "Save"}
          </button>
          <button
            style={cancelButtonStyle}
            onClick={() => {
              setHeadline(data.headline);
              setBody(data.body);
              setEditing(false);
              setError(null);
            }}
          >
            Cancel
          </button>
        </div>
      </Card>
    );
  }

  return (
    <Card corner={editable && <button style={editButtonStyle} onClick={() => setEditing(true)}>Edit</button>}>
      <h2 style={{ fontFamily: mono, fontWeight: 600, fontSize: 30, lineHeight: 1.25, margin: "0 0 12px 0", paddingRight: 48 }}>
        {data.headline}
      </h2>
      <p style={{ fontFamily: sans, fontSize: 15, lineHeight: 1.6, color: "var(--text-dim)", margin: 0 }}>
        {data.body}
      </p>
    </Card>
  );
}

function AboutTab({
  data,
  editable,
  onSave,
}: {
  data: AboutContent;
  editable: boolean;
  onSave: (next: AboutContent) => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [body, setBody] = useState(data.body);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setBody(data.body);
  }, [data]);

  if (editing) {
    return (
      <Card>
        <textarea value={body} onChange={(e) => setBody(e.target.value)} rows={5} style={{ ...inputStyle, resize: "vertical" }} />
        {error && <p style={errorStyle}>{error}</p>}
        <div style={{ display: "flex", gap: 8, marginTop: 12 }}>
          <button
            disabled={saving}
            style={saveButtonStyle}
            onClick={async () => {
              setSaving(true);
              setError(null);
              try {
                await onSave({ body });
                setEditing(false);
              } catch (e) {
                setError((e as Error).message);
              } finally {
                setSaving(false);
              }
            }}
          >
            {saving ? "Saving…" : "Save"}
          </button>
          <button
            style={cancelButtonStyle}
            onClick={() => {
              setBody(data.body);
              setEditing(false);
              setError(null);
            }}
          >
            Cancel
          </button>
        </div>
      </Card>
    );
  }

  return (
    <Card corner={editable && <button style={editButtonStyle} onClick={() => setEditing(true)}>Edit</button>}>
      <p style={{ fontFamily: sans, fontSize: 15, lineHeight: 1.6, margin: 0 }}>{data.body}</p>
    </Card>
  );
}

function ContactTab({
  data,
  editable,
  onSave,
}: {
  data: ContactContent;
  editable: boolean;
  onSave: (next: ContactContent) => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [body, setBody] = useState(data.body);
  const [email, setEmail] = useState(data.email);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setBody(data.body);
    setEmail(data.email);
  }, [data]);

  if (editing) {
    return (
      <Card>
        <input value={body} onChange={(e) => setBody(e.target.value)} style={inputStyle} placeholder="Intro line" />
        <input
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          style={{ ...inputStyle, marginTop: 12, fontFamily: mono }}
          placeholder="Email address"
        />
        {error && <p style={errorStyle}>{error}</p>}
        <div style={{ display: "flex", gap: 8, marginTop: 12 }}>
          <button
            disabled={saving}
            style={saveButtonStyle}
            onClick={async () => {
              setSaving(true);
              setError(null);
              try {
                await onSave({ body, email });
                setEditing(false);
              } catch (e) {
                setError((e as Error).message);
              } finally {
                setSaving(false);
              }
            }}
          >
            {saving ? "Saving…" : "Save"}
          </button>
          <button
            style={cancelButtonStyle}
            onClick={() => {
              setBody(data.body);
              setEmail(data.email);
              setEditing(false);
              setError(null);
            }}
          >
            Cancel
          </button>
        </div>
      </Card>
    );
  }

  return (
    <Card corner={editable && <button style={editButtonStyle} onClick={() => setEditing(true)}>Edit</button>}>
      <p style={{ fontFamily: sans, fontSize: 15, lineHeight: 1.6, margin: "0 0 12px 0" }}>{data.body}</p>
      <a href={`mailto:${data.email}`} style={{ fontFamily: mono, fontSize: 15 }}>
        {data.email}
      </a>
    </Card>
  );
}

const editableTabKeys = ["home", "projects", "graffiti", "workorders", "lawn", "otherjobs", "snow", "sidewalks", "food", "poker", "about", "contact"] as const;
// What the Admin tab can switch on per user: every tab, plus "invoice" (the invoice + prices for the job tabs that person has).
const permissionKeys = [...editableTabKeys, "invoice", "snowStorm", "snowManage"] as const;
const permissionLabel: Record<(typeof permissionKeys)[number], string> = {
  home: "home",
  projects: "projects",
  graffiti: "graffiti",
  workorders: "work orders",
  lawn: "lawn care",
  otherjobs: "other jobs",
  snow: "snow removal",
  sidewalks: "delinquent sidewalks",
  food: "food",
  poker: "poker night",
  about: "about",
  contact: "contact",
  invoice: "invoice (prices)",
  snowStorm: "set storm type (snow)",
  snowManage: "assign & manage snow spots",
};

// Merge accounts: one person who signed in with several emails ends up as several accounts. The owner picks the
// main account and the extra ones, previews what moves, and merges. Every sign-in keeps working and counts as the
// main account; the extra accounts' tags, snow work and other records move to the main account; access is the
// combined (strongest) set. Each merge can be undone. See app/api/admin/merge/route.ts.
function AccountMerger({ users, onChanged }: { users: AdminUser[]; onChanged: () => Promise<void> }) {
  const [primaryId, setPrimaryId] = useState("");
  const [picked, setPicked] = useState<string[]>([]);
  const [preview, setPreview] = useState<Record<string, MergeCounts> | null>(null);
  const [merges, setMerges] = useState<MergeRecord[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const byId = new Map(users.map((u) => [u.id, u]));
  const label = (id: string) => {
    const u = byId.get(id);
    if (!u) return "a deleted account";
    const name = [u.firstName, u.lastName].filter(Boolean).join(" ");
    return name ? `${name} (${u.email})` : u.email;
  };
  const personKey = (u: AdminUser) => [u.firstName, u.lastName].filter(Boolean).join(" ").trim().toLowerCase();

  async function loadMerges() {
    try {
      const res = await fetch("/api/admin/merge");
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d.error || "Couldn't load past merges.");
      setMerges(d.merges ?? []);
    } catch (e) {
      setMerges([]);
      setErr((e as Error).message);
    }
  }
  useEffect(() => {
    loadMerges();
  }, []);

  const mains = users.filter((u) => !u.linkedTo);
  const others = users.filter(
    (u) => u.id !== primaryId && !u.owner && !u.linkedTo && !(u.linkedAccounts && u.linkedAccounts.length > 0)
  );

  // Accounts that share a first + last name and aren't merged yet: likely the same person.
  const suggestions = (() => {
    const groups = new Map<string, AdminUser[]>();
    for (const u of users) {
      if (u.linkedTo) continue;
      const k = personKey(u);
      if (!k) continue;
      groups.set(k, [...(groups.get(k) ?? []), u]);
    }
    const canFold = (u: AdminUser) => !u.owner && !(u.linkedAccounts && u.linkedAccounts.length > 0);
    return Array.from(groups.values()).filter((g) => g.length >= 2 && g.some(canFold));
  })();

  function start(group: AdminUser[]) {
    // The owner, else an account that's already a main account, else the one used most recently.
    const main =
      group.find((u) => u.owner) ??
      group.find((u) => u.linkedAccounts && u.linkedAccounts.length > 0) ??
      [...group].sort((a, b) => (b.lastActiveAt ?? 0) - (a.lastActiveAt ?? 0))[0];
    setPrimaryId(main.id);
    setPicked(group.filter((u) => u.id !== main.id && !u.owner && !(u.linkedAccounts && u.linkedAccounts.length > 0)).map((u) => u.id));
    setPreview(null);
    setMsg(null);
    setErr(null);
  }

  async function loadPreview() {
    if (!primaryId || picked.length === 0) return;
    setBusy(true);
    setErr(null);
    setMsg(null);
    try {
      const res = await fetch(`/api/admin/merge?ids=${encodeURIComponent([primaryId, ...picked].join(","))}`);
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d.error || "Couldn't preview the merge.");
      setPreview(d.counts ?? {});
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function runMerge() {
    if (!primaryId || picked.length === 0) return;
    if (
      !window.confirm(
        `Merge ${picked.length === 1 ? "this account" : `these ${picked.length} accounts`} into ${label(primaryId)}?\n\n` +
          `${picked.map(label).join("\n")}\n\nTheir records move to the main account, every sign-in gets the combined access, and any of these emails then signs in as the same person. You can undo it later.`
      )
    )
      return;
    setBusy(true);
    setErr(null);
    setMsg(null);
    try {
      const res = await fetch("/api/admin/merge", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "merge", primaryId, secondaryIds: picked }),
      });
      const d = await res.json().catch(() => ({}));
      const done = ((d.results ?? []) as { secondaryId: string; counts?: MergeCounts; error?: string }[]).filter((r) => !r.error);
      if (done.length > 0) {
        setMsg(`Merged into ${label(primaryId)}: ${done.map((r) => `${label(r.secondaryId)} (moved ${describeCounts(r.counts)})`).join("; ")}.`);
      }
      if (!res.ok) throw new Error(d.error || "The merge didn't finish.");
      setPrimaryId("");
      setPicked([]);
      setPreview(null);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      await Promise.all([onChanged().catch(() => undefined), loadMerges()]);
      setBusy(false);
    }
  }

  async function undo(m: MergeRecord) {
    if (
      !window.confirm(
        `Undo merging ${label(m.secondaryId)} into ${label(m.primaryId)}?\n\nThe records that moved go back (${describeCounts(m.counts)}), and that account gets back the access it had before. Anything saved after the merge stays with ${label(m.primaryId)}.`
      )
    )
      return;
    setBusy(true);
    setErr(null);
    setMsg(null);
    try {
      const res = await fetch("/api/admin/merge", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "undo", mergeId: m.id }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d.error || "Couldn't undo the merge.");
      setMsg(`Undone: ${label(m.secondaryId)} is its own account again (put back ${describeCounts(d.counts)}).`);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      await Promise.all([onChanged().catch(() => undefined), loadMerges()]);
      setBusy(false);
    }
  }

  // Accounts combined the older way (Clerk only, no records moved): offer a plain Unlink for those.
  async function unlinkOld(id: string) {
    if (!window.confirm(`Unlink ${label(id)}? It goes back to being its own account.`)) return;
    setBusy(true);
    setErr(null);
    try {
      const res = await fetch("/api/admin/link", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "unlink", accountId: id }),
      });
      if (!res.ok) {
        const e = await res.json().catch(() => ({}));
        throw new Error(e.error || "Failed to unlink the account.");
      }
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      await onChanged().catch(() => undefined);
      setBusy(false);
    }
  }

  const active = (merges ?? []).filter((m) => !m.undoneAt && byId.get(m.secondaryId)?.linkedTo === m.primaryId);
  const activeIds = new Set(active.map((m) => m.secondaryId));
  const oldLinks = users.filter((u) => u.linkedTo && !activeIds.has(u.id));

  const combinedAccess = (() => {
    const ids = [primaryId, ...picked];
    const on = new Set<string>();
    let owner = false;
    for (const id of ids) {
      const u = byId.get(id);
      if (!u) continue;
      if (u.owner) owner = true;
      for (const [k, v] of Object.entries(u.tabAdmin ?? {})) if (v === true) on.add(k);
    }
    if (owner) return "owner (full access)";
    const names = permissionKeys.filter((k) => on.has(k)).map((k) => permissionLabel[k]);
    return names.length > 0 ? names.join(", ") : "no tabs yet";
  })();

  const small: React.CSSProperties = { fontFamily: sans, fontSize: 12, color: "var(--text-dim)", margin: 0 };

  return (
    <div style={{ borderTop: "1px solid var(--surface-border)", paddingTop: 16, marginBottom: 20 }}>
      <p style={{ fontFamily: mono, fontSize: 11, color: "var(--accent)", textTransform: "uppercase", letterSpacing: "0.06em", margin: "0 0 6px 0" }}>
        Merge accounts
      </p>
      <p style={{ ...small, margin: "0 0 12px 0", maxWidth: 560 }}>
        For one person who signed in with more than one email. Pick their main account and the extra ones. Their tags, snow work and other
        records move to the main account, they get the combined access, and whichever email they sign in with, the site treats them as the same
        person. You can undo a merge.
      </p>

      {suggestions.length > 0 && (
        <div style={{ display: "flex", flexDirection: "column", gap: 6, marginBottom: 12 }}>
          {suggestions.map((g) => (
            <div key={g.map((u) => u.id).join()} style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
              <span style={{ fontFamily: sans, fontSize: 13 }}>
                Looks like the same person: {[g[0].firstName, g[0].lastName].filter(Boolean).join(" ")} ({g.length} accounts)
              </span>
              <button onClick={() => start(g)} disabled={busy} style={{ ...editButtonStyle }}>
                Set up merge
              </button>
            </div>
          ))}
        </div>
      )}

      <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        <select
          aria-label="Main account"
          value={primaryId}
          onChange={(e) => {
            setPrimaryId(e.target.value);
            setPicked((p) => p.filter((id) => id !== e.target.value));
            setPreview(null);
          }}
          style={{ ...inputStyle, width: "auto", minWidth: 260, maxWidth: "100%" }}
        >
          <option value="">Main account (the one to keep)…</option>
          {mains.map((u) => (
            <option key={u.id} value={u.id}>
              {label(u.id)}
              {u.owner ? " — owner" : ""}
            </option>
          ))}
        </select>
        {primaryId && (
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            <p style={small}>Fold these into it:</p>
            {others.length === 0 && <p style={small}>No other accounts can be merged.</p>}
            {others.map((u) => (
              <label key={u.id} style={{ display: "flex", alignItems: "center", gap: 8, fontFamily: sans, fontSize: 13 }}>
                <input
                  type="checkbox"
                  checked={picked.includes(u.id)}
                  onChange={(e) => {
                    setPicked((p) => (e.target.checked ? [...p, u.id] : p.filter((x) => x !== u.id)));
                    setPreview(null);
                  }}
                />
                {label(u.id)}
              </label>
            ))}
          </div>
        )}
        {primaryId && picked.length > 0 && (
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button onClick={loadPreview} disabled={busy} style={cancelButtonStyle}>
              Preview
            </button>
            <button onClick={runMerge} disabled={busy || !preview} style={{ ...cancelButtonStyle, color: "var(--accent)" }}>
              Merge {picked.length === 1 ? "1 account" : `${picked.length} accounts`}
            </button>
          </div>
        )}
        {preview && (
          <div style={{ display: "flex", flexDirection: "column", gap: 4, fontFamily: sans, fontSize: 13 }}>
            <span>Main account {label(primaryId)} has now: {describeCounts(preview[primaryId])}.</span>
            {picked.map((id) => (
              <span key={id}>
                Moves over from {label(id)}: {describeCounts(preview[id])}.
              </span>
            ))}
            <span>Access after the merge, on every sign-in: {combinedAccess}.</span>
          </div>
        )}
      </div>

      {msg && <p style={{ ...small, color: "var(--accent)", marginTop: 10 }}>{msg}</p>}
      {err && <p style={errorStyle}>{err}</p>}

      {(active.length > 0 || oldLinks.length > 0) && (
        <div style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 14 }}>
          <p style={small}>Merged accounts:</p>
          {active.map((m) => (
            <div key={m.id} style={{ display: "flex", gap: 10, alignItems: "baseline", flexWrap: "wrap", fontFamily: sans, fontSize: 13 }}>
              <span>
                {label(m.secondaryId)} → {label(m.primaryId)}
              </span>
              <span style={{ fontFamily: mono, fontSize: 11, color: "var(--text-dim)" }}>
                {new Date(m.mergedAt).toLocaleDateString()} · moved {describeCounts(m.counts)}
              </span>
              <button onClick={() => undo(m)} disabled={busy} style={{ ...editButtonStyle, color: "var(--text-dim)" }}>
                Undo
              </button>
            </div>
          ))}
          {oldLinks.map((u) => (
            <div key={u.id} style={{ display: "flex", gap: 10, alignItems: "baseline", flexWrap: "wrap", fontFamily: sans, fontSize: 13 }}>
              <span>
                {label(u.id)} → {u.linkedTo ? label(u.linkedTo) : ""}
              </span>
              <span style={{ fontFamily: mono, fontSize: 11, color: "var(--text-dim)" }}>combined access only, no records moved</span>
              <button onClick={() => unlinkOld(u.id)} disabled={busy} style={{ ...editButtonStyle, color: "var(--text-dim)" }}>
                Unlink
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function AdminTab({
  preview,
  onPreview,
}: {
  preview: PreviewTarget | null;
  onPreview: (target: PreviewTarget | null) => void;
}) {
  const [users, setUsers] = useState<AdminUser[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);

  useEffect(() => {
    fetch("/api/admin/users")
      .then(async (res) => {
        if (!res.ok) {
          const e = await res.json().catch(() => ({}));
          throw new Error(e.error || "Failed to load users.");
        }
        return res.json();
      })
      .then((d) => setUsers(d.users))
      .catch((e) => setError((e as Error).message));
  }, []);

  async function toggle(userId: string, tab: string, allowed: boolean) {
    const key = `${userId}:${tab}`;
    setPending(key);
    setError(null);
    try {
      const res = await fetch("/api/admin/permissions", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ targetUserId: userId, tab, allowed }),
      });
      if (!res.ok) {
        const e = await res.json().catch(() => ({}));
        throw new Error(e.error || "Failed to update permission.");
      }
      setUsers((prev) =>
        prev
          ? prev.map((u) => (u.id === userId ? { ...u, tabAdmin: { ...u.tabAdmin, [tab]: allowed } } : u))
          : prev
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setPending(null);
    }
  }

  async function setRole(userId: string, role: Role) {
    const key = `${userId}:role`;
    setPending(key);
    setError(null);
    try {
      const res = await fetch("/api/admin/role", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ targetUserId: userId, role }),
      });
      if (!res.ok) {
        const e = await res.json().catch(() => ({}));
        throw new Error(e.error || "Failed to update the role.");
      }
      setUsers((prev) => (prev ? prev.map((u) => (u.id === userId ? { ...u, tabAdmin: applyRole(u.tabAdmin, role) } : u)) : prev));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setPending(null);
    }
  }

  async function reloadUsers() {
    const res = await fetch("/api/admin/users");
    if (!res.ok) throw new Error("Failed to reload users.");
    const d = await res.json();
    setUsers(d.users);
  }

  async function removeAll(u: AdminUser) {
    const name = u.firstName || u.email;
    if (!window.confirm(`Remove all access for ${name}? They can still sign in, but they won't see any tabs until you give them a role again.`)) return;
    const key = `${u.id}:role`;
    setPending(key);
    setError(null);
    try {
      const res = await fetch("/api/admin/role", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ targetUserId: u.id, clearAll: true }),
      });
      if (!res.ok) {
        const e = await res.json().catch(() => ({}));
        throw new Error(e.error || "Failed to remove access.");
      }
      setUsers((prev) => (prev ? prev.map((x) => (x.id === u.id ? { ...x, tabAdmin: {} } : x)) : prev));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setPending(null);
    }
  }

  // Presets cover cases with no real user to point at yet: what a brand-new
  // sign-up gets automatically, and the floor for someone granted nothing.
  const presets: PreviewTarget[] = [
    {
      id: "__default__",
      label: "a new sign-up (default access)",
      metadata: { owner: false, tabAdmin: DEFAULT_NEW_USER_TAB_ADMIN },
    },
    {
      id: "__none__",
      label: "a user with no tabs granted",
      metadata: { owner: false, tabAdmin: {} },
    },
  ];

  function handleSelect(id: string) {
    if (id === "__self__") {
      onPreview(null);
      return;
    }
    const preset = presets.find((p) => p.id === id);
    if (preset) {
      onPreview(preset);
      return;
    }
    const target = users?.find((u) => u.id === id);
    if (target) {
      onPreview({
        id: target.id,
        label: target.firstName || target.email,
        metadata: { owner: target.owner, tabAdmin: target.tabAdmin },
      });
    }
  }

  if (error) {
    return (
      <Card>
        <p style={errorStyle}>{error}</p>
      </Card>
    );
  }

  if (!users) {
    return (
      <Card>
        <p style={{ fontFamily: sans, fontSize: 14, color: "var(--text-dim)", margin: 0 }}>Loading users…</p>
      </Card>
    );
  }

  return (
    <Card>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-end", flexWrap: "wrap", gap: 12, marginBottom: 20 }}>
        <div>
          <p style={{ fontFamily: mono, fontSize: 11, color: "var(--text-dim)", textTransform: "uppercase", letterSpacing: "0.06em", margin: "0 0 6px 0" }}>
            View as
          </p>
          <select
            value={preview?.id ?? "__self__"}
            onChange={(e) => handleSelect(e.target.value)}
            style={{ ...inputStyle, width: "auto", minWidth: 240 }}
          >
            <option value="__self__">Yourself (Owner)</option>
            <option value="__default__">New sign-up (default access)</option>
            <option value="__none__">No tabs granted</option>
            {users
              .filter((u) => !u.owner)
              .map((u) => (
                <option key={u.id} value={u.id}>
                  {u.firstName || u.email}
                </option>
              ))}
          </select>
          <p style={{ fontFamily: sans, fontSize: 12, color: "var(--text-dim)", margin: "6px 0 0 0", maxWidth: 420 }}>
            Swaps the tabs and edit buttons you see across the whole site for that role's, so you can check what they actually get. It doesn't touch anyone's real permissions.
          </p>
        </div>
        {preview && (
          <button onClick={() => onPreview(null)} style={cancelButtonStyle}>
            Exit preview
          </button>
        )}
      </div>

      {(() => {
        const waiting = users.filter((u) => !u.owner && isWaitingForAccess(u.tabAdmin));
        if (waiting.length === 0) return null;
        return (
          <div style={{ borderTop: "1px solid var(--surface-border)", paddingTop: 16, marginBottom: 20 }}>
            <p style={{ fontFamily: mono, fontSize: 11, color: "var(--accent)", textTransform: "uppercase", letterSpacing: "0.06em", margin: "0 0 6px 0" }}>
              New sign-ups waiting ({waiting.length})
            </p>
            <p style={{ fontFamily: sans, fontSize: 12, color: "var(--text-dim)", margin: "0 0 12px 0", maxWidth: 480 }}>
              These accounts can sign in but see nothing yet. Tap a role to let one in. Leave anyone you don&apos;t recognize alone.
            </p>
            <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              {waiting.map((u) => (
                <div key={u.id} style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", flexWrap: "wrap", gap: 4 }}>
                    <span style={{ fontFamily: sans, fontSize: 14 }}>{u.firstName || u.email}</span>
                    <span style={{ fontFamily: mono, fontSize: 11, color: "var(--text-dim)" }}>
                      {u.email}
                      {u.createdAt ? ` · joined ${new Date(u.createdAt).toLocaleDateString()}` : ""}
                    </span>
                  </div>
                  <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                    {APPROVE_ROLES.map((r) => (
                      <button
                        key={r}
                        onClick={() => setRole(u.id, r)}
                        disabled={pending === `${u.id}:role`}
                        style={{ ...cancelButtonStyle, color: "var(--accent)" }}
                      >
                        {ROLE_LABEL[r].replace(/ \(.*\)$/, "")}
                      </button>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </div>
        );
      })()}

      <div style={{ borderTop: "1px solid var(--surface-border)", paddingTop: 16, marginBottom: 20 }}>
        <CrewAlert />
      </div>

      <AccountMerger users={users} onChanged={reloadUsers} />

      <p style={{ fontFamily: sans, fontSize: 13, color: "var(--text-dim)", margin: "0 0 16px 0", borderTop: "1px solid var(--surface-border)", paddingTop: 16 }}>
        Pick a role to set a person&apos;s job access in one step, or tick individual tabs to fine-tune. A role only changes Graffiti, Work orders, Lawn care, Other jobs, Snow, Sidewalks and Invoice; their other tabs stay as they are.
      </p>
      <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
        {users.map((u) => (
          <div key={u.id} style={{ borderTop: "1px solid var(--surface-border)", paddingTop: 12 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", marginBottom: 8, flexWrap: "wrap", gap: 4 }}>
              <span style={{ fontFamily: sans, fontSize: 14 }}>{u.firstName || u.email}</span>
              <span style={{ fontFamily: mono, fontSize: 11, color: "var(--text-dim)" }}>
                {u.email}
                {u.linkedTo ? ` · combined into ${users.find((x) => x.id === u.linkedTo)?.email ?? "main account"}` : ""}
                {u.linkedAccounts && u.linkedAccounts.length > 0 ? ` · main account (${u.linkedAccounts.length} combined)` : ""}
              </span>
            </div>
            {u.owner ? (
              <p style={{ fontFamily: mono, fontSize: 11, color: "var(--accent)", margin: 0 }}>Owner — full access</p>
            ) : (
              <>
              <label style={{ display: "flex", alignItems: "center", gap: 8, fontFamily: sans, fontSize: 13, color: "var(--text-dim)", marginBottom: 10, flexWrap: "wrap" }}>
                Role
                <select
                  aria-label={`Role for ${u.firstName || u.email}`}
                  value={roleOf(u.tabAdmin)}
                  disabled={pending === `${u.id}:role`}
                  onChange={(e) => {
                    if (isRole(e.target.value)) setRole(u.id, e.target.value);
                  }}
                  style={{ ...inputStyle, width: "auto", minWidth: 240 }}
                >
                  {ROLES.map((r) => (
                    <option key={r} value={r}>
                      {ROLE_LABEL[r]}
                    </option>
                  ))}
                  {roleOf(u.tabAdmin) === "custom" && (
                    <option value="custom" disabled>
                      Custom (set by the tab boxes)
                    </option>
                  )}
                </select>
              </label>
              <div style={{ display: "flex", gap: 16, flexWrap: "wrap" }}>
                {permissionKeys.map((tab) => {
                  const key = `${u.id}:${tab}`;
                  const checked = u.tabAdmin?.[tab] === true;
                  return (
                    <label
                      key={tab}
                      style={{ display: "flex", alignItems: "center", gap: 6, fontFamily: sans, fontSize: 13, color: "var(--text-dim)" }}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={pending === key}
                        onChange={(e) => toggle(u.id, tab, e.target.checked)}
                      />
                      {permissionLabel[tab]}
                    </label>
                  );
                })}
              </div>
              {Object.values(u.tabAdmin ?? {}).some((v) => v === true) ? (
                <button
                  onClick={() => removeAll(u)}
                  disabled={pending === `${u.id}:role`}
                  style={{ ...editButtonStyle, color: "var(--text-dim)", marginTop: 10 }}
                >
                  Remove all access
                </button>
              ) : null}
              </>
            )}
          </div>
        ))}
      </div>
    </Card>
  );
}

// ---------- Nav icons (inline so there's nothing extra to load) ----------

function Icon({ name }: { name: Tab | "Work" | "Personal" }) {
  const common = {
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.8,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true,
  };
  switch (name) {
    case "Home":
      return (
        <svg {...common}>
          <path d="M3 11.5 12 4l9 7.5" />
          <path d="M5.5 10v9.5h13V10" />
          <path d="M10 19.5v-5h4v5" />
        </svg>
      );
    case "Projects":
      return (
        <svg {...common}>
          <rect x="3.5" y="3.5" width="7" height="7" rx="1.5" />
          <rect x="13.5" y="3.5" width="7" height="7" rx="1.5" />
          <rect x="3.5" y="13.5" width="7" height="7" rx="1.5" />
          <rect x="13.5" y="13.5" width="7" height="7" rx="1.5" />
        </svg>
      );
    case "Graffiti":
      return (
        <svg {...common}>
          <rect x="6" y="10" width="8" height="11" rx="1.8" />
          <path d="M8 10V7.5h4V10" />
          <path d="M9 7.5V5.5h2v2" />
          <path d="M17 6.5h.01M19.5 4.5h.01M19.5 8.5h.01M17 10.5h.01M19.5 12.5h.01" strokeWidth={2.4} />
        </svg>
      );
    case "Work orders":
      return (
        <svg {...common}>
          <rect x="5" y="4.5" width="14" height="16" rx="2" />
          <path d="M9 4.5V3h6v1.5" />
          <path d="M8.5 10h7M8.5 13.5h7M8.5 17h4" />
        </svg>
      );
    case "Lawn care":
      return (
        <svg {...common}>
          <path d="M3 20.5h18" />
          <path d="M6 20.5c0-4 .5-7 2-10 .5 3 1.5 5 1.5 10" />
          <path d="M11 20.5c0-5 .8-9 3-13 .6 4.5 1.8 8 1.8 13" />
          <path d="M16.5 20.5c0-3 .5-5.5 2-8 .4 2.5.5 5 .5 8" />
        </svg>
      );
    case "Other jobs":
      return (
        <svg {...common}>
          <path d="M14.5 6.5a4 4 0 0 0-5 5L4 17l3 3 5.5-5.5a4 4 0 0 0 5-5l-2.5 2.5-2-.5-.5-2z" />
        </svg>
      );
    case "Snow removal":
      return (
        <svg {...common}>
          <path d="M12 3v18M4.2 7.5l15.6 9M4.2 16.5l15.6-9" />
          <path d="M9.5 4.5 12 7l2.5-2.5M9.5 19.5 12 17l2.5 2.5" />
        </svg>
      );
    case "Sidewalks":
      return (
        <svg {...common}>
          <path d="M3 18h18M5 18l2-12M19 18 17 6M7 6h10" />
          <path d="M11 9.5v2M13 9.5v2M10.5 14.5v1.5M13.5 14.5v1.5" />
        </svg>
      );
    case "Food":
      return (
        <svg {...common}>
          <path d="M7 3v8a2 2 0 0 0 2 2v8" />
          <path d="M5 3v5.5M9 3v5.5" />
          <path d="M16.5 21V3c-2.2 1.3-3.5 4-3.5 7.5 0 1.9 1 3 3.5 3" />
        </svg>
      );
    case "Poker":
      return (
        <svg {...common}>
          <circle cx="12" cy="12" r="8.5" />
          <circle cx="12" cy="12" r="4.5" />
          <path d="M12 3.5v3M12 17.5v3M3.5 12h3M17.5 12h3M6 6l2.1 2.1M15.9 15.9 18 18M18 6l-2.1 2.1M8.1 15.9 6 18" />
        </svg>
      );
    case "About":
      return (
        <svg {...common}>
          <circle cx="12" cy="8" r="4" />
          <path d="M4.5 20.5c1.4-3.6 4.2-5.5 7.5-5.5s6.1 1.9 7.5 5.5" />
        </svg>
      );
    case "Contact":
      return (
        <svg {...common}>
          <rect x="3" y="5.5" width="18" height="13" rx="2" />
          <path d="m3.5 7 8.5 6 8.5-6" />
        </svg>
      );
    case "Admin":
      return (
        <svg {...common}>
          <path d="M12 3 4.5 6v5.5c0 4.5 3.2 8.2 7.5 9.5 4.3-1.3 7.5-5 7.5-9.5V6L12 3Z" />
          <path d="m9 12 2 2 4-4" />
        </svg>
      );
    case "Work":
      return (
        <svg {...common}>
          <rect x="3" y="7" width="18" height="13" rx="2" />
          <path d="M9 7V5.5A1.5 1.5 0 0 1 10.5 4h3A1.5 1.5 0 0 1 15 5.5V7" />
          <path d="M3 12.5h18" />
        </svg>
      );
    case "Personal":
      return (
        <svg {...common}>
          <path d="M12 20s-7-4.4-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.6-7 10-7 10Z" />
        </svg>
      );
  }
}

// ---------- Home: today's meals at a glance ----------

const DAY_KEYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function TodayCard({ food, onOpenFood }: { food: FoodContent; onOpenFood: () => void }) {
  const [today, setToday] = useState<Date | null>(null);
  useEffect(() => setToday(new Date()), []);
  if (!today) return <Card>{null}</Card>;

  const plan = food.plan ?? DEFAULT_PLAN;
  const key = DAY_KEYS[today.getDay()];
  const lunch = plan.lunch.find((m) => m.day === key);
  const dinner = plan.dinner.find((m) => m.day === key);
  const prepDay = key === "Sun" ? "Mon–Wed" : key === "Wed" ? "Thu–Sun" : null;
  const openTodos = food.todos.filter((t) => !t.done).length;

  return (
    <Card>
      <p style={{ fontFamily: mono, fontSize: 12, color: "var(--accent)", textTransform: "uppercase", letterSpacing: "0.06em", margin: "0 0 4px 0" }}>
        Today · {today.toLocaleDateString(undefined, { weekday: "long" })}
      </p>
      {prepDay && (
        <p style={{ fontFamily: sans, fontSize: 13, color: "#8fbf7f", margin: "0 0 8px 0" }}>Prep day: cook for {prepDay}.</p>
      )}
      {[
        ["Lunch", lunch],
        ["Dinner", dinner],
      ].map(([label, meal]) => (
        <div key={label as string} className="today-meal">
          <p style={{ fontFamily: mono, fontSize: 11, color: "var(--text-dim)", textTransform: "uppercase", margin: "0 0 3px 0" }}>
            {label as string}
          </p>
          <p style={{ fontFamily: sans, fontSize: 16, fontWeight: 600, margin: 0 }}>
            {meal && typeof meal === "object" ? meal.name : "Nothing planned"}
          </p>
        </div>
      ))}
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: 14, gap: 12, flexWrap: "wrap" }}>
        <span style={{ fontFamily: sans, fontSize: 13, color: "var(--text-dim)" }}>
          {openTodos > 0 ? `${openTodos} food to-do${openTodos === 1 ? "" : "s"} open` : "To-do list is clear"}
        </span>
        <button style={{ ...editButtonStyle, fontSize: 13 }} onClick={onOpenFood}>
          Open Food →
        </button>
      </div>
    </Card>
  );
}

function weatherText(w: WeatherInfo | null): string {
  if (!w) return "";
  const parts: string[] = [];
  if (w.place) parts.push(w.place);
  if (w.temp !== null) parts.push(`${w.temp}°F`);
  let text = parts.join(" · ");
  if (w.kind === "snow") text += " · snowing";
  if (w.kind === "rain") text += " · raining";
  if (w.kind === "clear") text += " · clear";
  if (w.kind === "thunder") text += " · storming";
  return text;
}

function greetingFor(hour: number) {
  if (hour < 5) return "Up late";
  if (hour < 12) return "Good morning";
  if (hour < 17) return "Good afternoon";
  return "Good evening";
}

export default function HomePage() {
  const { user, isLoaded } = useUser();
  const [active, setActive] = useState<Tab>("Home");
  const [openProject, setOpenProject] = useState<string | null>(null);
  const [preview, setPreview] = useState<PreviewTarget | null>(null);

  // The address bar is the source of truth for which tab/project is open,
  // so back/forward work and any view can be linked to. Read it after mount
  // (not during render) so server and browser HTML match.
  useEffect(() => {
    const sync = () => {
      const { tab, project } = readUrl();
      const match = ([...baseTabs, "Admin"] as Tab[]).find((t) => t.toLowerCase() === tab);
      setActive(match ?? "Home");
      setOpenProject(match === "Projects" ? project : null);
    };
    sync();
    window.addEventListener("popstate", sync);
    return () => window.removeEventListener("popstate", sync);
  }, []);

  function navigate(tab: Tab, project: string | null = null, mode: "push" | "replace" = "push") {
    setActive(tab);
    setOpenProject(tab === "Projects" ? project : null);
    writeUrl({ tab, project }, mode);
  }

  // Each group remembers the last section you were in, so tapping "Work"
  // puts you back on (say) Snow removal instead of always on Graffiti.
  const [lastInGroup, setLastInGroup] = useState<Partial<Record<GroupId, Tab>>>({});
  useEffect(() => {
    try {
      const raw = JSON.parse(window.localStorage.getItem(LAST_IN_GROUP_KEY) ?? "{}") as Record<string, unknown>;
      const clean: Partial<Record<GroupId, Tab>> = {};
      for (const g of tabGroups) {
        const t = raw[g.id];
        if (typeof t === "string" && (g.tabs as readonly string[]).includes(t)) clean[g.id] = t as Tab;
      }
      setLastInGroup(clean);
    } catch {
      /* storage blocked or bad JSON: start fresh */
    }
  }, []);
  useEffect(() => {
    const g = groupOf(active);
    if (!g) return;
    setLastInGroup((prev) => {
      if (prev[g.id] === active) return prev;
      const next = { ...prev, [g.id]: active };
      try {
        window.localStorage.setItem(LAST_IN_GROUP_KEY, JSON.stringify(next));
      } catch {
        /* private mode: remember for this visit only */
      }
      return next;
    });
  }, [active]);

  // On a phone the sub-row scrolls sideways: keep the open section in view
  // (e.g. a link straight to Snow removal, the last pill in the row). Jump
  // there instantly when the row first appears; glide when you tap within it.
  const subRowPlaced = useRef(false);
  useEffect(() => {
    const pill = document.querySelector<HTMLElement>("nav.subtabs .subtab.active");
    const row = pill?.parentElement;
    if (!pill || !row) {
      subRowPlaced.current = false; // left the group: next time the row appears, place it instantly
      return;
    }
    if (row.scrollWidth > row.clientWidth) {
      const left = pill.offsetLeft - (row.clientWidth - pill.offsetWidth) / 2;
      row.scrollTo({ left, behavior: subRowPlaced.current ? "smooth" : "auto" });
    }
    subRowPlaced.current = true;
  }, [active]);
  const [season, setSeason] = useState<string>("");
  const [weather, setWeather] = useState<WeatherInfo | null>(null);
  const [content, setContent] = useState<TabContentData | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [now, setNow] = useState<Date | null>(null);

  useEffect(() => {
    const s = document.documentElement.getAttribute("data-season");
    if (s) setSeason(s);
    setNow(new Date());
    const t = window.setInterval(() => setNow(new Date()), 20_000);
    return () => window.clearInterval(t);
  }, []);

  useEffect(() => {
    fetch("/api/content")
      .then(async (res) => {
        if (!res.ok) throw new Error("Failed to load content.");
        return res.json();
      })
      .then((data) => setContent(data))
      .catch((e) => setLoadError((e as Error).message));
  }, []);

  const metadata = (user?.publicMetadata ?? {}) as PublicMetadata;

  // realIsOwner is the actual signed-in user's own permission — it never
  // changes while previewing, so the owner can always get back to the
  // Admin tab (via the "Exit preview" banner) no matter which role they're
  // currently looking at. Everything else below — isOwner, canEdit, the
  // visible tab list — uses the *effective* metadata, which is the preview
  // target's metadata when previewing, or the owner's own otherwise. That's
  // what makes the rest of the page render exactly as that role would see it.
  const realIsOwner = metadata.owner === true;
  const effectiveMetadata = preview ? preview.metadata : metadata;
  const isOwner = effectiveMetadata.owner === true;
  const canEdit = (tab: EditableTab) => isOwner || effectiveMetadata.tabAdmin?.[tab] === true;

  // A non-owner (real or previewed) only gets the tabs they can actually
  // edit — a tab with no grant doesn't just lose its Edit button, it
  // disappears from nav entirely, matching what that account truly sees.
  const visibleBaseTabs: Tab[] = isOwner
    ? [...baseTabs]
    : editableTabKeys.filter((key) => canEdit(key)).map((key) => tabLabelForKey[key]);
  const tabs: Tab[] = isOwner ? [...visibleBaseTabs, "Admin"] : visibleBaseTabs;

  // What the top bar shows. A group only appears if this account can see at
  // least one of its tabs; a group with just one visible tab shows that tab
  // directly (no point in a sub-row of one).
  const navItems: NavItem[] = [];
  const placed = new Set<Tab>();
  for (const entry of navOrder) {
    const group = tabGroups.find((g) => g.id === entry);
    if (group) {
      const visible = group.tabs.filter((t) => tabs.includes(t));
      visible.forEach((t) => placed.add(t));
      if (visible.length === 1) navItems.push({ kind: "tab", tab: visible[0] });
      else if (visible.length > 1) navItems.push({ kind: "group", group, visible });
    } else if (tabs.includes(entry as Tab)) {
      navItems.push({ kind: "tab", tab: entry as Tab });
      placed.add(entry as Tab);
    }
  }
  // Safety net: a future tab not yet placed in a group still shows up.
  for (const t of tabs) if (!placed.has(t)) navItems.push({ kind: "tab", tab: t });
  // Which way the content slides in: from the right when moving to a later tab, from the left when going back.
  const tabOrder = navItems.flatMap((i) => (i.kind === "group" ? i.visible : [i.tab]));
  const [slide, setSlide] = useState<{ tab: Tab; dir: "next" | "prev" | undefined }>({ tab: active, dir: undefined });
  if (slide.tab !== active) setSlide({ tab: active, dir: tabOrder.indexOf(active) > tabOrder.indexOf(slide.tab) ? "next" : "prev" });

  const activeGroup = navItems.find((i): i is Extract<NavItem, { kind: "group" }> => i.kind === "group" && i.visible.includes(active)) ?? null;

  // Crew accounts never see the hub. Someone who has the graffiti (or snow removal, or sidewalks) tab but none of the real
  // hub tabs (home/projects/food; About and Contact are just the new-account defaults) goes
  // straight to /crew. Also: /crew leaves a one-time flag when it shows its sign-in, so if the
  // sign-in lands here instead of back on /crew, we send the person back there.
  const realMeta = metadata;
  const crewOnly =
    !preview &&
    realMeta.owner !== true &&
    (realMeta.tabAdmin?.graffiti === true || realMeta.tabAdmin?.snow === true || realMeta.tabAdmin?.sidewalks === true) &&
    // the job tabs live on the main site for now: anyone who has one is not sent to /crew
    !realMeta.tabAdmin?.workorders &&
    !realMeta.tabAdmin?.lawn &&
    !realMeta.tabAdmin?.otherjobs &&
    !realMeta.tabAdmin?.home &&
    !realMeta.tabAdmin?.projects &&
    !realMeta.tabAdmin?.food &&
    !realMeta.tabAdmin?.poker;
  const [crewRedirect, setCrewRedirect] = useState(false);
  const [inApp, setInApp] = useState(false); // the installed app opens on /crew and has no browser Back button
  useEffect(() => setInApp(isNativeApp()), []);
  useEffect(() => {
    if (!isLoaded || !user) return;
    let flagged = false;
    try {
      flagged = window.sessionStorage.getItem("crewLogin") === "1";
      if (flagged) window.sessionStorage.removeItem("crewLogin");
    } catch {
      /* private mode: skip the flag */
    }
    if (crewOnly || flagged) {
      setCrewRedirect(true);
      window.location.replace("/crew");
    }
  }, [isLoaded, user, crewOnly]);
  const usesContent = active !== "Admin" && active !== "Graffiti" && active !== "Work orders" && active !== "Lawn care" && active !== "Other jobs" && active !== "Snow removal" && active !== "Sidewalks";

  // Keep the active tab in sync with what's actually visible: a shared
  // ?tab=admin link does nothing for non-owners (send them Home), and
  // nobody can stay on a tab they've lost access to — whether from a role
  // change, entering/exiting preview, or a stale link. Gated on realIsOwner
  // for the Admin case (not the preview) so this never fires just because
  // the owner is previewing a non-owner role while still on the Admin tab.
  useEffect(() => {
    if (!isLoaded) return;
    if (active === "Admin") {
      if (!realIsOwner) navigate("Home", null, "replace");
      return;
    }
    if (!visibleBaseTabs.includes(active) && visibleBaseTabs.length > 0) {
      navigate(visibleBaseTabs[0], null, "replace");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isLoaded, active, realIsOwner, visibleBaseTabs.join("|")]);

  // Browser tab title follows what's open ("Gmail cleanup · Isaac Borland").
  useEffect(() => {
    const projectName =
      active === "Projects" && openProject ? normalizeProjects(content?.projects).find((p) => p.id === openProject)?.name : null;
    document.title = projectName ? `${projectName} · Isaac Borland` : active === "Home" ? "Isaac Borland" : `${active} · Isaac Borland`;
  }, [active, openProject, content]);
  const food: FoodContent = { ...emptyFood, ...(content?.food ?? {}) };

  async function saveTab<K extends keyof TabContentData>(tab: K, next: TabContentData[K]) {
    const res = await fetch(`/api/content/${tab}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(next),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || "Failed to save.");
    }
    setContent((prev) => (prev ? { ...prev, [tab]: next } : prev));
  }

  const firstName = user?.firstName?.trim();

  if (crewRedirect || crewOnly) {
    return (
      <>
        <AliveBackground />
        <main className="shell">
          <p style={{ fontFamily: sans, fontSize: 14, color: "var(--text-dim)" }}>Taking you to the crew page…</p>
        </main>
      </>
    );
  }

  return (
    <>
      <AliveBackground />
      <WeatherEffects onWeatherChange={setWeather} />
      <PointerEffects />

      <main className="shell">
        {preview && (
          <div
            style={{
              position: "sticky",
              top: 0,
              zIndex: 40,
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 12,
              flexWrap: "wrap",
              background: "var(--accent)",
              color: "#1a0f08",
              padding: "10px 16px",
              borderRadius: 6,
              marginBottom: 16,
              fontFamily: sans,
              fontSize: 13,
            }}
          >
            <span>
              <strong>Previewing as {preview.label}.</strong> Tabs and edit buttons now match exactly what they'd see. Anything you actually save while previewing still saves for real, under your own account.
            </span>
            <button
              onClick={() => setPreview(null)}
              style={{
                ...buttonBase,
                background: "#1a0f08",
                color: "var(--accent)",
                border: "none",
                fontWeight: 600,
                flexShrink: 0,
              }}
            >
              Exit preview
            </button>
          </div>
        )}

        <header className="topbar">
          <div style={{ minWidth: 0 }}>
            <div className="brand">
              <UserButton
                appearance={{
                  variables: {
                    colorPrimary: "#5ec6ff",
                    colorTextOnPrimaryBackground: "#06182b",
                    colorBackground: "var(--surface)",
                    colorText: "var(--text)",
                    colorTextSecondary: "var(--text-dim)",
                    colorInputBackground: "var(--bg)",
                    colorInputText: "var(--text)",
                    fontFamily: sans,
                  },
                  elements: {
                    avatarBox: { width: 30, height: 30 },
                    userButtonPopoverCard: {
                      border: "1px solid var(--surface-border)",
                      boxShadow: "none",
                    },
                  },
                }}
              />
              <p className="site-name">isaacborland.com</p>
            </div>
            {inApp && (
              <a href="/crew" style={{ display: "inline-block", padding: "10px 0", fontFamily: mono, fontSize: 14, color: "var(--accent)" }}>
                ← Back to Crew
              </a>
            )}
            <h1 className="greeting">
              {now ? greetingFor(now.getHours()) : "Welcome"}
              {firstName ? (
                <>
                  , <span className="accent">{firstName}</span>.
                </>
              ) : (
                "."
              )}
            </h1>
            <p className="subline">Your projects, your plans, your place.</p>
            {realIsOwner && (
              // Clerk keeps one sign-in per browser, so this signs you out here and opens the crew login,
              // where you can sign in as a crew account (e.g. to see what crew see). Sign back in at /sign-in.
              <SignOutButton redirectUrl="/crew">
                <button
                  type="button"
                  data-testid="crew-switch"
                  title="Signs you out of this account and opens the crew login"
                  style={{
                    fontFamily: mono,
                    fontSize: 13,
                    fontWeight: 600,
                    marginTop: 10,
                    padding: "9px 14px",
                    borderRadius: 8,
                    cursor: "pointer",
                    border: "1px solid var(--surface-border)",
                    background: "var(--surface)",
                    color: "var(--accent)",
                  }}
                >
                  Open crew page as another account →
                </button>
              </SignOutButton>
            )}
          </div>

          <div className="status">
            <div className="clock">{now ? now.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : " "}</div>
            {now && <span className="status-line">{now.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" })}</span>}
            {weather && <span className="status-line">{weatherText(weather)}</span>}
            {seasonLabels[season] && <span className="chip">{seasonLabels[season]}</span>}
          </div>
        </header>

        <nav className="tabs" aria-label="Sections">
          {navItems.map((item) => {
            if (item.kind === "tab") {
              const tab = item.tab;
              return (
                <button
                  key={tab}
                  className={tab === active ? "tab active" : "tab"}
                  aria-current={tab === active ? "page" : undefined}
                  onClick={() => {
                    navigate(tab);
                    window.scrollTo({ top: 0, behavior: "smooth" });
                  }}
                >
                  <Icon name={tab} />
                  <span>{tab}</span>
                </button>
              );
            }
            const { group, visible } = item;
            const isActive = visible.includes(active);
            const remembered = lastInGroup[group.id];
            const target = remembered && visible.includes(remembered) ? remembered : visible[0];
            return (
              <button
                key={group.id}
                className={isActive ? "tab active" : "tab"}
                aria-current={isActive ? "page" : undefined}
                data-group={group.id}
                onClick={() => {
                  if (!isActive) navigate(target);
                  window.scrollTo({ top: 0, behavior: "smooth" });
                }}
              >
                <Icon name={group.label} />
                <span>{group.label}</span>
              </button>
            );
          })}
          {/* The room dashboard is its own full-screen page, not a tab. Only people with Home can use it. */}
          {canEdit("home") && (
            <a href="/dashboard" className="tab" style={{ textDecoration: "none" }}>
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth={1.8}
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <rect x="3" y="4" width="18" height="13" rx="2" />
                <path d="M8 21h8M12 17v4" />
              </svg>
              <span>Dashboard</span>
            </a>
          )}
          <TabInk on={activeGroup ? activeGroup.group.id : active} />
        </nav>

        {activeGroup && (
          <nav className="subtabs" aria-label={`${activeGroup.group.label} sections`}>
            {activeGroup.visible.map((tab) => (
              <button
                key={tab}
                className={tab === active ? "subtab active" : "subtab"}
                aria-current={tab === active ? "page" : undefined}
                onClick={() => navigate(tab)}
              >
                <Icon name={tab} />
                <span>{tab}</span>
              </button>
            ))}
            <TabInk on={active} />
          </nav>
        )}

        <div className="tab-content" key={active} data-slide={slide.dir}>
          {usesContent && !content && !loadError && (
            <Card>
              <p style={{ fontFamily: sans, fontSize: 14, color: "var(--text-dim)", margin: 0 }}>Loading…</p>
            </Card>
          )}
          {usesContent && loadError && (
            <Card>
              <p style={errorStyle}>{loadError}</p>
            </Card>
          )}

          {usesContent && content && visibleBaseTabs.length === 0 && (
            <Card>
              <p style={{ fontFamily: sans, fontSize: 14, color: "var(--text-dim)", margin: 0 }}>
                Your account is set up. Isaac will turn on the parts you need; check back once he has.
              </p>
            </Card>
          )}

          {content && active === "Home" && canEdit("home") && (
            <div className="home-grid">
              <HomeTab data={content.home} editable={canEdit("home")} onSave={(d) => saveTab("home", d)} />
              <TodayCard food={food} onOpenFood={() => navigate("Food")} />
            </div>
          )}
          {content && active === "Projects" && canEdit("projects") && (
            <ProjectsTab
              projects={normalizeProjects(content.projects)}
              editable={canEdit("projects")}
              openId={openProject}
              onOpen={(id, mode) => navigate("Projects", id, mode)}
              onSave={(d) => saveTab("projects", d)}
              onReplaced={(raw) => setContent((prev) => (prev ? { ...prev, projects: normalizeProjects(raw) } : prev))}
            />
          )}
          {active === "Graffiti" && canEdit("graffiti") && <GraffitiTab isOwner={isOwner} canInvoice={isOwner || effectiveMetadata.tabAdmin?.invoice === true} />}
          {active === "Work orders" && canEdit("workorders") && <JobsTab key="workorders" jtype="workorders" isOwner={isOwner} />}
          {active === "Lawn care" && canEdit("lawn") && <JobsTab key="lawn" jtype="lawn" isOwner={isOwner} />}
          {active === "Other jobs" && canEdit("otherjobs") && <JobsTab key="otherjobs" jtype="otherjobs" isOwner={isOwner} />}
          {active === "Snow removal" && canEdit("snow") && <SnowTab isOwner={isOwner} />}
          {active === "Sidewalks" && canEdit("sidewalks") && <SidewalksTab isOwner={isOwner} />}
          {content && active === "Food" && canEdit("food") && (
            <FoodTab data={food} editable={canEdit("food")} onSave={(d) => saveTab("food", d)} />
          )}
          {content && active === "Poker" && canEdit("poker") && (
            <PokerTab data={normalizePoker(content.poker)} onSave={(d) => saveTab("poker", d)} />
          )}
          {content && active === "About" && canEdit("about") && (
            <AboutTab data={content.about} editable={canEdit("about")} onSave={(d) => saveTab("about", d)} />
          )}
          {content && active === "Contact" && canEdit("contact") && (
            <ContactTab data={content.contact} editable={canEdit("contact")} onSave={(d) => saveTab("contact", d)} />
          )}
          {active === "Admin" && realIsOwner && <AdminTab preview={preview} onPreview={setPreview} />}
        </div>
      </main>
    </>
  );
}
