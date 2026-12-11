import type { CaseRow, CaseView, WaitingOn } from "@preprocess/core";

export const short = (v: unknown, n = 140) => {
  const t = typeof v === "string" ? v : JSON.stringify(v);
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

export function timeAgo(ms: number): string {
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return new Date(ms).toLocaleDateString();
}

const REASONS: Record<string, string> = {
  approval: "Approval",
  signoff: "Sign-off",
  reply: "Reply",
  unfinished: "Unfinished",
  stopped: "Stopped",
  error: "Error",
  turn_limit: "Turn limit",
  provider: "Model retry",
  override: "Override request",
  time: "Wake-up",
  version_changed: "Agent changed",
  not_allowed: "Not allowed",
};

export function reasonLabel(reason: string | undefined): string {
  return reason ? (REASONS[reason] ?? reason) : "Update";
}

/** A case's name in lists: its agent and its metadata values. */
export function caseTitle(c: { agent: string; metadata?: Record<string, unknown> }): string {
  const values = Object.values(c.metadata ?? {}).filter((v) => v !== null && v !== "").map((v) => (typeof v === "object" ? JSON.stringify(v) : String(v)));
  return values.length ? `${c.agent} · ${values.join(" · ")}` : c.agent;
}

export function statusLabel(c: Pick<CaseView | CaseRow, "status" | "waiting">): string {
  if (c.status === "waiting" && c.waiting) return `Waiting · ${REASONS[c.waiting.reason] ?? c.waiting.reason}`;
  return { running: "Running", finished: "Finished", failed: "Failed", replaced: "Replaced", waiting: "Waiting" }[c.status] ?? c.status;
}

export function statusColor(c: Pick<CaseView | CaseRow, "status">): "accent" | "amber" | "gray" | "red" | "blue" {
  return ({ running: "blue", waiting: "amber", finished: "accent", failed: "red" } as const)[c.status as "running"] ?? "gray";
}

export function describeWaitingOn(w: WaitingOn): string {
  if (w.kind === "person") return w.id;
  if (w.kind === "group") return w.name;
  if (w.kind === "manager") return "Managers";
  return "Anyone";
}
