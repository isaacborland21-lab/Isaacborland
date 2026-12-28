import { propertyKey } from "@/lib/addressPins";
import { Fail, Ok } from "@/lib/graffiti";

// Pure logic for the Sidewalks to-do list: addresses the owner pastes in for the crew to check.
// todo -> (someone looks) -> clear, or not_clear -> (before photo) -> started, which makes a normal sidewalk job.
// To-dos live in their own table, so nothing here counts for billing until a before photo starts a job.

export type TodoStatus = "todo" | "not_clear" | "clear" | "started";

export type SidewalkTodo = {
  id: number;
  address: string;
  status: TodoStatus;
  created_at: string;
  added_by_name: string | null;
  /** When and by whom it was reported clear or not clear. */
  checked_at: string | null;
  checked_by_name: string | null;
  /** The sidewalk job its before photo started. */
  job_id: number | null;
};

export const TODO_ADDRESS_MAX = 200;
export const MAX_PASTE = 300;
export const MAX_OPEN = 900;

/** One pasted line -> an address, or "" when there is nothing on it. Handles bullets, numbering and spreadsheet rows. */
export function cleanLine(line: string): string {
  let cells = line
    .split("\t")
    .map((c) => c.trim().replace(/^"(.*)"$/, "$1").replace(/\s+/g, " ").trim())
    .filter(Boolean);
  if (cells.length > 1 && /^\d+$/.test(cells[0])) {
    // a row number before the address, or the house number in a column of its own
    cells = /^\d/.test(cells[1]) ? cells.slice(1) : [`${cells[0]} ${cells[1]}`, ...cells.slice(2)];
  }
  const s = cells
    .join(", ")
    .replace(/^(?:[-*\u2022\u25cf\u25aa\u2013\u2610]|\[\s?\])\s*/, "")
    .replace(/^\d{1,3}[.)]\s+/, "")
    .replace(/[\s,;]+$/, "")
    .trim();
  return /^(property )?address(es)?( of property)?(,.*)?:?$/i.test(s) ? "" : s; // a column heading
}

export type PastePlan = {
  /** New addresses, in the order pasted. */
  add: string[];
  /** Left out: twice in the paste, or already waiting on the list. */
  repeats: string[];
  /** Added as typed, but there's no house number at the front, so it may not be an address. */
  odd: string[];
};

/** What a pasted list (one address per line) would add to the list. `open` = the addresses still waiting on it. */
export function planPaste(text: string, open: string[]): PastePlan {
  const seen = new Set(open.map(propertyKey));
  const plan: PastePlan = { add: [], repeats: [], odd: [] };
  for (const line of text.split(/\r\n|\r|\n/)) {
    const address = cleanLine(line);
    if (!address) continue;
    const key = propertyKey(address);
    if (seen.has(key)) {
      plan.repeats.push(address);
      continue;
    }
    seen.add(key);
    plan.add.push(address);
    if (!/^\d/.test(address)) plan.odd.push(address);
  }
  return plan;
}

/** Why a paste can't be saved, or null when it's fine. */
export function pasteProblem(plan: PastePlan, openCount: number): string | null {
  if (plan.add.length === 0) return plan.repeats.length ? "Those addresses are already on the list." : "Paste at least one address, one per line.";
  if (plan.add.length > MAX_PASTE) return `At most ${MAX_PASTE} addresses at a time.`;
  if (plan.add.length + openCount > MAX_OPEN) return `The list holds ${MAX_OPEN} addresses. Finish or remove some first.`;
  const long = plan.add.find((a) => a.length > TODO_ADDRESS_MAX);
  if (long) return `This line is too long to be an address: ${long.slice(0, 40)}... Put one address on each line.`;
  return null;
}

/** Still needs someone: not checked yet, or checked and not clear. */
export const isOpen = (t: { status: TodoStatus }) => t.status === "todo" || t.status === "not_clear";

/** A to-do whose job was deleted goes back to "not clear", so the property isn't forgotten. */
export function liveStatus(status: TodoStatus, jobId: number | null): TodoStatus {
  return status === "started" && jobId === null ? "not_clear" : status;
}

export type TodoPatch = { status: TodoStatus; checked_at: string | null; checked_by_name: string | null; job_id: null };

/** act "clear" / "not_clear": report what the sidewalk looks like. act "reset": undo a mis-tap. */
export function computeTodoCheck(t: { status: TodoStatus }, act: string | undefined, who: string, nowMs: number): Ok<{ patch: TodoPatch }> | Fail {
  if (t.status === "started") return { ok: false, error: "Someone already started clearing this one." };
  if (act === "clear" || act === "not_clear") {
    return { ok: true, patch: { status: act, checked_at: new Date(nowMs).toISOString(), checked_by_name: who, job_id: null } };
  }
  if (act === "reset") return { ok: true, patch: { status: "todo", checked_at: null, checked_by_name: null, job_id: null } };
  return { ok: false, error: "Say whether the sidewalk is clear." };
}

/** Why a before photo can't start this one yet, or null when it can. */
export function startProblem(t: { status: TodoStatus } | null): string | null {
  if (!t) return "That address isn't on the to-do list any more.";
  if (t.status === "started") return "Someone already started clearing this one.";
  if (t.status === "clear") return "This one was reported clear. Undo that first if it needs clearing.";
  if (t.status === "todo") return "Report whether the sidewalk is clear before taking a photo.";
  return null;
}
