import type { Approver } from "./agent.ts";
import type { CaseEvent, WaitReason } from "./events.ts";
import type { Status } from "./validation.ts";

/** `replaced`: an attempt that a fresh attempt of the same case took over from. */
export type CaseStatus = "running" | "waiting" | "finished" | "failed" | "replaced";

export interface CaseView {
  readonly id: string;
  /** The attempt this view shows: `<case id>.<n>`. Running a case again makes a new attempt. */
  readonly attempt: string;
  readonly agent: string;
  readonly status: CaseStatus;
  /** `until`: when a case waiting on time wakes, in ms. */
  readonly waiting?: { readonly reason: WaitReason; readonly detail?: string; readonly until?: number };
  readonly failure?: { readonly reason: string; readonly detail?: string };
  readonly answers: Record<string, unknown>;
  readonly answersVersion: number;
  readonly problems: Record<string, Status>;
  readonly outputs: readonly string[];
  /** Tool calls waiting for approval. */
  readonly approvals: readonly { readonly id: string; readonly tool: string; readonly arguments: unknown; readonly approver: Approver }[];
  /** Answers a person set, by path. The agent can't change them; it can ask to override one. */
  readonly edited: Readonly<Record<string, { readonly by: string }>>;
  /** The agent's requests to override a person's value, not answered yet. */
  readonly overrides: readonly { readonly id: string; readonly path: string; readonly value: unknown; readonly reason: string }[];
  readonly events: readonly CaseEvent[];
}

/**
 * A case attempt's state, folded from its events in order. The server and a browser compute the same view from the
 * same events.
 */
export function viewOf(id: string, events: readonly CaseEvent[]): CaseView {
  const started = events.find((e) => e.type === "case.started") as Extract<CaseEvent, { type: "case.started" }> | undefined;
  if (!started) throw new Error(`No case ${id}`);
  let status: CaseStatus = "running";
  let waiting: CaseView["waiting"];
  let failure: CaseView["failure"];
  let answers: Record<string, unknown> = {};
  let answersVersion = 0;
  let problems: Record<string, Status> = {};
  let outputs: string[] = [];
  const pending = new Map<string, CaseView["approvals"][number]>();
  const edited: Record<string, { by: string }> = {};
  const overrides = new Map<string, CaseView["overrides"][number]>();
  for (const e of events) {
    if (e.type === "approval.requested") pending.set(e.id, { id: e.id, tool: e.tool, arguments: e.arguments, approver: e.approver });
    if (e.type === "approval.answered") pending.delete(e.id);
    if (e.type === "answers.edited") for (const path of Object.keys(e.values)) edited[path] = { by: e.by.id };
    if (e.type === "override.requested") overrides.set(e.id, { id: e.id, path: e.path, value: e.value, reason: e.reason });
    if (e.type === "override.answered") {
      const o = overrides.get(e.id);
      overrides.delete(e.id);
      if (o && e.accept) delete edited[o.path];
    }
    if (e.type === "case.waiting") (status = "waiting"), (waiting = { reason: e.reason, ...(e.detail ? { detail: e.detail } : {}), ...(e.until ? { until: e.until } : {}) });
    if (e.type === "case.woken") (status = "running"), (waiting = undefined);
    if (e.type === "case.resumed" || e.type === "case.continued") (status = "running"), (waiting = undefined);
    if (e.type === "person.message" && waiting?.reason !== "turn_limit" && status === "waiting") (status = "running"), (waiting = undefined);
    if (e.type === "signoff.requested") (status = "waiting"), (waiting = { reason: "signoff", detail: `needs ${describeApprover(e.approver)} on answers version ${e.version}` });
    if (e.type === "attempt.replaced") (status = "replaced"), (waiting = undefined);
    if (e.type === "case.failed") (status = "failed"), (failure = e.detail ? { reason: e.reason, detail: e.detail } : { reason: e.reason });
    if (e.type === "case.finished") (status = "finished"), (waiting = undefined), (outputs = e.outputs), (answers = e.answers);
    if (e.type === "answers.validated") (answers = e.answers), (answersVersion = e.version), (problems = e.statuses);
  }
  const approvals = [...pending.values()];
  if (status === "replaced") approvals.length = 0;
  if (status === "running" && approvals.length > 0) {
    status = "waiting";
    waiting = { reason: "approval", detail: approvals.map((a) => `${a.tool} needs ${describeApprover(a.approver)}`).join("; ") };
  }
  return { id: caseOf(id), attempt: id, agent: started.agent, status, ...(waiting ? { waiting } : {}), ...(failure ? { failure } : {}), answers, answersVersion, problems, outputs, approvals, edited, overrides: [...overrides.values()], events };
}

export function describeApprover(a: Approver): string {
  return a.kind === "anyone" ? "approval from anyone who works the case" : a.kind === "manager" ? "a Manager's approval" : `approval from ${a.name}`;
}

export function caseOf(attempt: string): string {
  return attempt.split(".")[0]!;
}

export function attemptNumber(attempt: string): number {
  return Number(attempt.split(".")[1] ?? 1);
}
