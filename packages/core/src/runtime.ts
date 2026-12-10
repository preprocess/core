import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
  createRegistry,
  defineExtension,
  defineSignal,
  defineTool,
  Harness,
  LiveDoc,
  ROOT_CONVERSATION_ID,
  wrapTool,
  type Conversation,
  type EntryRecord,
  type Extension,
  type Storage,
  type ToolExecutionApi,
  type ToolExecutionResult,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { CodingTools, createBashTool, createEditTool, createReadTool, createWriteTool } from "@earendil-works/pi-durable/tools";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import { bool, obj, str } from "@earendil-works/pi-schema";
import { normalize, type Agent, type AgentDefinition, type Approver, type ToolContext } from "./agent.ts";
import { EventEntry, type CaseEvent, type Json, type RecordedEvent, type WaitReason } from "./events.ts";
import { ALWAYS_CONTINUE, type CaseFile, type Person, type Plugs, type Recipient, type Sandbox } from "./plugs.ts";
import { declarations, fieldsOf, jsonSchema, nodeAt, patternOf, schema, type Node } from "./schema.ts";
import { getAt, label, setAt, Validator, type Pass, type Status } from "./validation.ts";
import { openIndex, queryCases, queryMemories, upsertCase, type CaseQuery, type CaseRow, type IndexTables, dueWakes, type Memory, type TeamMessage, type WaitingOn } from "./index-db.ts";
import type { Kysely } from "kysely";
import { fingerprint } from "./version.ts";

const ctx: Context = BACKGROUND_CONTEXT;
const ApprovalSignal = defineSignal({ name: "preprocess.approval", version: 1, schema: obj({ approve: bool(), by: str() }) });
const ANSWERS_FILE = "answers.json";
const MEMORIES_FILE = "case/memories.md";
const DEFAULT_TURN_LIMIT = 50;
const PROVIDER_RETRY_BASE_MS = 30_000;
const PROVIDER_RETRY_MAX_MS = 10 * 60_000;

/** Whether a model error is worth trying again: rate limits, overloads, server errors, timeouts, dropped connections. */
function retryable(detail: string | undefined): boolean {
  const d = (detail ?? "").toLowerCase();
  if (/\b(400|401|402|403|404)\b|unauthori[sz]ed|user not found|invalid (api )?key|forbidden|not found|bad request/.test(d)) return false;
  return true;
}

export interface CoreOptions {
  readonly agents: readonly AgentDefinition<any, any>[];
  readonly plugs: Plugs;
  /**
   * Model errors: pi-durable retries a request `requestRetries` times (default 5) from `requestRetryDelayMs` (default
   * 2000); after that a case waits `waitMs` (default 30 s, doubling up to `maxWaitMs`, default 10 min) and tries again.
   */
  readonly retry?: { readonly requestRetries?: number; readonly requestRetryDelayMs?: number; readonly waitMs?: number; readonly maxWaitMs?: number };
}

export interface StartCaseRequest {
  readonly agent: string;
  readonly metadata?: Record<string, unknown>;
  readonly files?: readonly CaseFile[];
  readonly by: Person;
  /** The finished case this one runs again. */
  readonly rerunOf?: string;
}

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

interface LiveCase {
  readonly id: string;
  readonly agent: Agent;
  readonly root: Node;
  readonly metadata: Record<string, unknown>;
  readonly harness: Harness;
  readonly conversation: Conversation;
  readonly sandbox: Sandbox | undefined;
  readonly validator: Validator;
  /** Lookup results by field pattern, then by key. */
  readonly lookups: Map<string, Map<string, unknown>>;
  readonly produced: Map<string, unknown[]>;
  /** Answers a person set, by path. */
  readonly edited: Map<string, { value: unknown; by: string }>;
  /** Open override requests, by path. */
  readonly held: Map<string, string>;
  lookupCount: number;
  answersVersion: number;
  lastChecked?: string;
  lastPass?: Extract<Pass, { kind: "checked" }>;
  lastEntry: number;
  turns: number;
  stopping: boolean;
  /** A wake-up the agent set in this run. */
  wakeAt?: { at: number; reason: string };
  driving?: Promise<void>;
  pumping?: Promise<void>;
  stoppedBy?: Person;
  providerRetries?: number;
  stopWatch?: () => Promise<unknown>;
}

export class Core {
  private readonly agents = new Map<string, Agent>();
  private readonly plugs: Plugs;
  private readonly retry: NonNullable<CoreOptions["retry"]>;
  private readonly open = new Map<string, LiveCase>();
  private readonly listeners = new Map<string, Set<(event: CaseEvent) => void>>();

  constructor(options: CoreOptions) {
    this.plugs = options.plugs;
    this.retry = options.retry ?? {};
    for (const definition of options.agents) {
      const agent = normalize(definition);
      if (this.agents.has(agent.name)) throw new Error(`Two agents are named "${agent.name}"`);
      if (agent.memories && !this.plugs.sql) throw new Error(`Agent "${agent.name}" has memories, which need the sql plug`);
      this.agents.set(agent.name, agent);
    }
  }

  /** Starts a case. Returns once the case is recorded and its first run has started. */
  async startCase(request: StartCaseRequest): Promise<{ id: string }> {
    const agent = this.agents.get(request.agent);
    if (!agent) throw new Error(`No agent named "${request.agent}"`);
    if (this.plugs.people && !(await this.plugs.people.canWork(request.by, agent.name))) throw new Error(`${request.by.id} can't work ${agent.name}'s cases`);
    const metadata = request.metadata ?? {};
    const metaCheck = await new Validator(schema.group(agent.metadata), stubOptions(metadata)).pass(JSON.stringify(metadata), { final: true });
    if (metaCheck.kind !== "checked" || !metaCheck.complete) {
      const problems = metaCheck.kind === "checked" ? Object.entries(metaCheck.statuses).map(([p, s]) => `${p} ${label(s)}`) : [metaCheck.error];
      throw new Error(`Metadata doesn't match the agent's shape: ${problems.join("; ")}`);
    }
    for (const f of request.files ?? []) {
      if (!/^[^/\\]+$/.test(f.name) || f.name === "." || f.name === "..") throw new Error(`File name "${f.name}" must be a plain name`);
    }

    const caseId = newCaseId();
    await this.startAttempt(`${caseId}.1`, agent, metadata, request.files ?? [], request.by, request.rerunOf);
    return { id: caseId };
  }

  /** Starts one attempt of a case: its files, sandbox and record, then its first run. */
  private async startAttempt(id: string, agent: Agent, metadata: Record<string, unknown>, files: readonly CaseFile[], by: Person, rerunOf?: string): Promise<void> {
    const root = resolveSchema(agent, metadata);
    const prepared = agent.prepare ? await this.runPrepare(caseOf(id), agent, metadata) : {};
    for (const f of files) await this.plugs.files.put(id, `input/${f.name}`, f.data);
    for (const [name, data] of Object.entries(prepared)) await this.plugs.files.put(id, `case/data/${name}`, data);
    const memories = agent.memories ? await this.listMemories({ agent: agent.name, status: "approved" }) : [];
    if (memories.length > 0) await this.plugs.files.put(id, MEMORIES_FILE, new TextEncoder().encode(memories.map((m) => `- ${m.text}\n`).join("")));
    const allowed = await (this.plugs.mayContinue ?? ALWAYS_CONTINUE).check(caseOf(id), agent.name);
    const storage = await this.plugs.storage.open(id);
    const sandbox = allowed.ok ? await this.openSandbox(id, agent, files) : undefined;
    if (sandbox) await this.prepareFolder(sandbox, root, metadata, true, agent, id);

    const started: RecordedEvent = {
      type: "case.started",
      agent: agent.name,
      version: fingerprint(agent),
      metadata: metadata as Record<string, Json>,
      files: files.map((f) => f.name),
      prepared: Object.keys(prepared),
      memories: memories.map((m) => m.id),
      by: personJson(by),
      ...(rerunOf ? { rerunOf } : {}),
    };
    const live = await this.openCase(id, agent, root, metadata, storage, sandbox, started);
    if (!allowed.ok) {
      await this.record(live, { type: "case.waiting", reason: "not_allowed", detail: allowed.reason });
      await this.release(live);
      return;
    }
    await live.conversation.submit({ type: "input", content: kickoff(metadata, files) }, ctx);
    this.run(live);
  }

  /** The current attempt of a case, or the attempt itself when given one. */
  private async current(id: string): Promise<string> {
    if (id.includes(".")) return id;
    const attempts = (await this.plugs.storage.list()).filter((s) => s.startsWith(`${id}.`));
    if (attempts.length === 0) throw new Error(`No case ${id}`);
    return attempts.reduce((a, b) => (attemptNumber(b) > attemptNumber(a) ? b : a));
  }

  /**
   * Runs a case again. An unfinished case keeps its ID: its attempt is cancelled (run, sandbox, pending approvals) and
   * kept as history, and a fresh attempt starts from the same files and metadata on the agent code loaded now. A
   * finished case can't change, so it makes a new case that records which case it runs again.
   */
  async runAgain(id: string, request: { by: Person }): Promise<{ id: string; attempt?: string }> {
    await this.mustWork(request.by, id);
    const view = await this.getCase(id);
    const agent = this.agents.get(view.agent);
    if (!agent) throw new Error(`Agent "${view.agent}" isn't loaded`);
    if (view.status === "replaced") throw new Error(`${view.attempt} was already replaced; run the case ${view.id} again instead`);
    const started = view.events.find((e) => e.type === "case.started") as Extract<CaseEvent, { type: "case.started" }>;
    const files: CaseFile[] = [];
    for (const name of started.files) files.push({ name, data: (await this.plugs.files.get(view.attempt, `input/${name}`)) ?? new Uint8Array() });
    if (view.status === "finished") return this.startCase({ agent: agent.name, metadata: started.metadata, files, by: request.by, rerunOf: view.id });

    const next = `${view.id}.${attemptNumber(view.attempt) + 1}`;
    const live = this.open.get(view.attempt);
    if (live) {
      live.stopping = true;
      await live.conversation.abort(ctx).catch(() => {});
      await live.driving?.catch(() => {});
      this.open.delete(view.attempt);
      await live.harness.close(ctx).catch(() => {});
    }
    const stand = normalize({ name: view.agent, model: "none/none", instructions: "" });
    const record = await this.openCase(view.attempt, stand, schema.group({}), started.metadata, await this.plugs.storage.open(view.attempt), undefined, undefined);
    await this.record(record, { type: "attempt.replaced", by: personJson(request.by), next });
    await this.release(record);
    const sandbox = live?.sandbox ?? (await this.openSandbox(view.attempt, agent, []).catch(() => undefined));
    await sandbox?.destroy().catch(() => {});
    await this.startAttempt(next, agent, started.metadata, files, request.by);
    return { id: view.id, attempt: next };
  }

  /** Picks a case up again after the process that ran it stopped. Does nothing for a case that isn't running. */
  async resume(id: string): Promise<CaseView> {
    id = await this.current(id);
    if (this.open.has(id)) return this.getCase(id);
    const view = await this.getCase(id);
    if (view.waiting?.reason === "time") {
      if (view.waiting.until! <= Date.now()) await this.wake(id);
      else this.arm(id, view.waiting.until!);
      return this.getCase(id);
    }
    if (view.status !== "running" && view.waiting?.reason !== "approval" && view.waiting?.reason !== "provider") return view;
    const live = await this.revive(id);
    if (!live) return this.getCase(id);
    await this.record(live, { type: "case.resumed" });
    if (view.waiting?.reason === "provider") await live.conversation.submit({ type: "continue" }, ctx);
    this.run(live);
    return this.getCase(id);
  }

  /** Stops the current run. The case then waits for a person. */
  async stop(id: string, request: { by: Person }): Promise<void> {
    id = await this.current(id);
    await this.mustWork(request.by, id);
    const live = this.open.get(id);
    if (!live?.driving) throw new Error(`Case ${id} isn't running`);
    live.stoppedBy = request.by;
    await live.conversation.abort(ctx);
    await live.driving;
  }

  /**
   * Writes to the agent. A stopped or waiting case picks up again; at the turn limit the message waits for a continue.
   * `mentions` are told through the notify plug.
   */
  async message(id: string, request: { by: Person; text: string; mentions?: readonly Recipient[] }): Promise<void> {
    id = await this.current(id);
    await this.mustWork(request.by, id);
    const view = await this.getCase(id);
    if (view.status === "finished" || view.status === "failed") throw new Error(`Case ${id} is ${view.status}`);
    const live = await this.revive(id);
    if (!live) throw new Error(`Case ${id} can't run: ${(await this.getCase(id)).waiting?.detail ?? ""}`);
    await this.record(live, { type: "person.message", by: personJson(request.by), text: request.text });
    for (const to of request.mentions ?? []) await this.plugs.notify?.notify({ caseId: caseOf(id), agent: view.agent, to, message: request.text, by: request.by, chat: "agent" });
    if (view.waiting?.reason === "turn_limit") {
      if (!live.driving) await this.release(live, { keepSandbox: true });
      return;
    }
    await live.conversation.configure({ maxTurns: live.agent.turnLimit?.turns ?? DEFAULT_TURN_LIMIT }, ctx);
    await live.conversation.submit({ type: "input", content: `${request.by.name ?? request.by.id}: ${request.text}` }, ctx);
    this.run(live);
  }

  /** Lets a run that reached the turn limit go on, when the agent's code allows it. */
  async continue(id: string, request: { by: Person }): Promise<void> {
    id = await this.current(id);
    await this.mustWork(request.by, id);
    const view = await this.getCase(id);
    if (view.waiting?.reason !== "turn_limit") throw new Error(`Case ${id} isn't waiting at the turn limit`);
    const live = await this.revive(id);
    if (!live) throw new Error(`Case ${id} can't run`);
    const adds = live.agent.turnLimit?.continue?.adds;
    if (!adds) throw new Error(`${live.agent.name} doesn't allow continuing past the turn limit`);
    const since = view.events.findLastIndex((e) => e.type === "case.waiting");
    const messages = view.events.slice(since).filter((e) => e.type === "person.message") as Extract<CaseEvent, { type: "person.message" }>[];
    await this.record(live, { type: "case.continued", by: personJson(request.by) });
    await live.conversation.configure({ maxTurns: adds }, ctx);
    await live.conversation.submit(
      { type: "input", content: [`${request.by.name ?? request.by.id} let you continue for ${adds} more turns.`, ...messages.map((m) => `${m.by.name ?? m.by.id}: ${m.text}`)].join("\n") },
      ctx,
    );
    this.run(live);
  }

  /** Signs the case off on the answers version the person looked at. Refused if the answers changed since. */
  async signOff(id: string, request: { by: Person; answersVersion: number }): Promise<void> {
    id = await this.current(id);
    const view = await this.getCase(id);
    const requested = view.events.findLast((e) => e.type === "signoff.requested") as Extract<CaseEvent, { type: "signoff.requested" }> | undefined;
    if (view.waiting?.reason !== "signoff" || !requested) throw new Error(`Case ${id} isn't waiting for sign-off`);
    if (request.answersVersion !== view.answersVersion || requested.version !== view.answersVersion) {
      throw new Error(`The answers changed: the current version is ${view.answersVersion}, not ${request.answersVersion}`);
    }
    if (!(await this.mayApprove(request.by, view.agent, requested.approver))) {
      throw new Error(`${request.by.id} can't sign this case off; it needs ${describeApprover(requested.approver)}`);
    }
    const live = await this.revive(id);
    if (!live) throw new Error(`Case ${id} can't be opened`);
    await this.record(live, { type: "signoff", version: view.answersVersion, by: personJson(request.by) });
    await this.finish(live, view.answers);
  }

  private async mustWork(person: Person, id: string): Promise<void> {
    if (!this.plugs.people) return;
    const view = await this.getCase(id);
    if (!(await this.plugs.people.canWork(person, view.agent))) throw new Error(`${person.id} can't work ${view.agent}'s cases`);
  }

  /** Starts driving an open case if nothing drives it. */
  private run(live: LiveCase): void {
    if (live.driving) return;
    live.harness.resume();
    live.driving = this.drive(live).finally(() => (live.driving = undefined));
  }

  /** Opens a case that isn't open: its sandbox and its record. Undefined when it can't run. */
  private async revive(id: string): Promise<LiveCase | undefined> {
    const open = this.open.get(id);
    if (open) return open;
    const view = await this.getCase(id);
    const agent = this.agents.get(view.agent);
    const started = view.events.find((e) => e.type === "case.started") as Extract<CaseEvent, { type: "case.started" }>;
    const storage = await this.plugs.storage.open(id);
    if (!agent || fingerprint(agent) !== started.version) {
      const stand = agent ?? normalize({ name: view.agent, model: "none/none", instructions: "" });
      const live = await this.openCase(id, stand, schema.group({}), started.metadata, storage, undefined, undefined);
      await this.record(live, {
        type: "case.waiting",
        reason: "version_changed",
        detail: agent
          ? `Started on version ${started.version}; the code is now ${fingerprint(agent)}. Run it again.`
          : `Agent "${view.agent}" is no longer loaded. Run it again.`,
      });
      await this.release(live);
      return undefined;
    }
    const root = resolveSchema(agent, started.metadata);
    const allowed = await (this.plugs.mayContinue ?? ALWAYS_CONTINUE).check(id, agent.name);
    const files: CaseFile[] = [];
    for (const name of started.files) files.push({ name, data: (await this.plugs.files.get(id, `input/${name}`)) ?? new Uint8Array() });
    const sandbox = allowed.ok ? await this.openSandbox(id, agent, files) : undefined;
    if (sandbox) await this.prepareFolder(sandbox, root, started.metadata, false, agent, id);
    const live = await this.openCase(id, agent, root, started.metadata, storage, sandbox, undefined);
    if (!allowed.ok) {
      await this.record(live, { type: "case.waiting", reason: "not_allowed", detail: allowed.reason });
      await this.release(live);
      return undefined;
    }
    return live;
  }

  /** Approves or refuses a tool call that waits for approval. The person must be one the call's approver names. */
  async answerApproval(approvalId: string, answer: { by: Person; approve: boolean }): Promise<void> {
    const [caseId, taskId] = approvalId.split("/");
    if (!caseId || !taskId) throw new Error(`Bad approval id "${approvalId}"`);
    if (!this.open.has(caseId)) {
      const revived = await this.revive(caseId);
      if (revived) this.run(revived);
    }
    const live = this.open.get(caseId);
    const view = await this.getCase(caseId);
    const pending = view.approvals.find((a) => a.id === approvalId);
    if (!live || !pending) throw new Error(`No approval ${approvalId} is waiting`);
    if (!(await this.mayApprove(answer.by, live.agent.name, pending.approver))) {
      throw new Error(`${answer.by.id} can't answer this approval; it needs ${describeApprover(pending.approver)}`);
    }
    let stop = () => {};
    const answered = new Promise<void>((resolve) => {
      stop = this.events(caseId, (e) => {
        if (e.type === "approval.answered" && e.id === approvalId) resolve();
      });
    });
    const result = await live.harness.signal(taskId as never, ApprovalSignal, "decision", { approve: answer.approve, by: answer.by.id }, ctx);
    if (result !== "delivered" && result !== "duplicate") {
      stop();
      throw new Error(`The approval couldn't be delivered: ${result}`);
    }
    await answered;
    stop();
  }

  /** Whether a person may answer an approval for this approver. */
  async mayApprove(person: Person, agent: string, approver: Approver): Promise<boolean> {
    const people = this.plugs.people;
    if (!people) return true;
    if (approver.kind === "anyone") return people.canWork(person, agent);
    if (approver.kind === "manager") return people.isManager(person, agent);
    return people.isMember(approver.name, person, agent);
  }

  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();

  /** Wakes the attempt at `at` while this process runs. A host that can stop calls `wakeDue` on its own schedule. */
  private arm(attempt: string, at: number): void {
    clearTimeout(this.timers.get(attempt));
    const timer = setTimeout(() => {
      this.timers.delete(attempt);
      void this.wake(attempt).catch(() => {});
    }, Math.min(Math.max(0, at - Date.now()), 2 ** 31 - 1));
    (timer as { unref?: () => void }).unref?.();
    this.timers.set(attempt, timer);
  }

  /** Wakes every case whose wake-up is due, from the case index. Returns their IDs. */
  async wakeDue(): Promise<string[]> {
    const db = await this.index();
    if (!db) throw new Error("wakeDue needs the sql plug");
    const ids = await dueWakes(db, Date.now());
    for (const id of ids) await this.wake(await this.current(id));
    return ids;
  }

  private async wake(attempt: string): Promise<void> {
    const view = await this.getCase(attempt);
    if (view.waiting?.reason !== "time" || this.open.get(attempt)?.driving) return;
    if (view.waiting.until! > Date.now()) return this.arm(attempt, view.waiting.until!);
    const live = await this.revive(attempt);
    if (!live) return;
    const reason = (view.events.findLast((e) => e.type === "wake.set") as Extract<CaseEvent, { type: "wake.set" }> | undefined)?.reason ?? "";
    await this.record(live, { type: "case.woken", reason });
    await this.runOn(live, `It's ${new Date().toISOString()}. You set a wake-up: ${reason}`);
  }

  /**
   * Tells the agent something from an outside system, such as a webhook. A running agent gets it now; a case waiting on
   * time, a reply, a stop, an error or unfinished work runs again; otherwise it's recorded and the agent reads it
   * when it next runs. It doesn't reset the turn limit.
   */
  async nudge(id: string, request: { text: string }): Promise<void> {
    id = await this.current(id);
    const view = await this.getCase(id);
    if (view.status === "finished" || view.status === "failed" || view.status === "replaced") throw new Error(`Case ${id} is ${view.status}`);
    const live = await this.revive(id);
    if (!live) throw new Error(`Case ${id} can't be opened`);
    await this.record(live, { type: "case.poked", text: request.text });
    const note = `An outside system says: ${request.text}`;
    if (live.driving) return void (await live.conversation.submit({ type: "input", content: note }, ctx));
    if (["time", "reply", "stopped", "unfinished", "error"].includes(view.waiting?.reason ?? "")) {
      clearTimeout(this.timers.get(id));
      await this.record(live, { type: "case.resumed" });
      return this.runOn(live, note);
    }
    await this.release(live, { keepSandbox: true });
  }

  /** Runs the agent on `text` with what's left of the turn limit since a person last acted. */
  private async runOn(live: LiveCase, text: string): Promise<void> {
    const view = buildView(live.id, await allEntries(live.conversation));
    const resets = ["case.started", "person.message", "case.continued", "approval.answered", "answers.edited", "override.answered"];
    const since = view.events.findLastIndex((e) => resets.includes(e.type));
    const used = view.events.slice(since + 1).filter((e) => e.type === "turn").length;
    const limit = view.events[since]?.type === "case.continued" ? (live.agent.turnLimit?.continue?.adds ?? DEFAULT_TURN_LIMIT) : (live.agent.turnLimit?.turns ?? DEFAULT_TURN_LIMIT);
    if (used >= limit) {
      if (live.agent.turnLimit?.continue) await this.record(live, { type: "case.waiting", reason: "turn_limit", detail: "Reached the turn limit; a person can let it continue" });
      else await this.record(live, { type: "case.failed", reason: "turn_limit", detail: `Reached the turn limit of ${limit}` });
      return this.release(live, { keepSandbox: Boolean(live.agent.turnLimit?.continue) });
    }
    await live.conversation.configure({ maxTurns: limit - used }, ctx);
    await live.conversation.submit({ type: "input", content: text }, ctx);
    this.run(live);
  }

  /**
   * Posts to the case's team chat: for the people on the case, never shown to the agent. It spans attempts and stays
   * open on a finished case. `mentions` are told through the notify plug.
   */
  async postTeamMessage(id: string, request: { by: Person; text: string; mentions?: readonly Recipient[] }): Promise<TeamMessage> {
    id = await this.current(id);
    await this.mustWork(request.by, id);
    const db = await this.index();
    if (!db) throw new Error("The team chat needs the sql plug");
    if (!request.text.trim()) throw new Error("The message is empty");
    const view = await this.getCase(id);
    const message: TeamMessage = { id: crypto.randomUUID(), by: personJson(request.by), text: request.text, mentions: request.mentions ?? [], at: Date.now() };
    await db
      .insertInto("team_messages")
      .values({ id: message.id, case_id: view.id, by_id: request.by.id, by_name: request.by.name ?? null, text: message.text, mentions: JSON.stringify(message.mentions), at: message.at })
      .execute();
    for (const to of message.mentions) await this.plugs.notify?.notify({ caseId: view.id, agent: view.agent, to, message: message.text, by: request.by, chat: "team" });
    return message;
  }

  /** The case's team chat, oldest first. */
  async teamChat(id: string, request: { by: Person }): Promise<TeamMessage[]> {
    id = await this.current(id);
    await this.mustWork(request.by, id);
    const db = await this.index();
    if (!db) throw new Error("The team chat needs the sql plug");
    const rows = await db.selectFrom("team_messages").selectAll().where("case_id", "=", caseOf(id)).orderBy("at", "asc").execute();
    return rows.map((r) => ({ id: r.id, by: r.by_name ? { id: r.by_id, name: r.by_name } : { id: r.by_id }, text: r.text, mentions: JSON.parse(r.mentions) as Recipient[], at: Number(r.at) }));
  }

  /** Lists an agent's memories, oldest first. */
  async listMemories(query: { readonly agent: string; readonly status?: Memory["status"] }): Promise<Memory[]> {
    const db = await this.index();
    if (!db) throw new Error("Memories need the sql plug");
    return queryMemories(db, query.agent, query.status);
  }

  /** Approves or refuses a proposed memory. The person must be one the agent's memory approval names. */
  async decideMemory(id: string, decision: { by: Person; approve: boolean }): Promise<void> {
    const { db, memory, agent } = await this.memory(id);
    if (memory.status !== "proposed") throw new Error(`Memory ${id} is ${memory.status}`);
    if (!agent?.memories) throw new Error(`Agent "${memory.agent}" isn't loaded with memories`);
    const approval = agent.memories.approval;
    if (approval !== "automatic" && !(await this.mayApprove(decision.by, memory.agent, approval))) {
      throw new Error(`${decision.by.id} can't decide ${memory.agent}'s memories; that needs ${describeApprover(approval)}`);
    }
    await db
      .updateTable("memories")
      .set({ status: decision.approve ? "approved" : "refused", decided_by: decision.by.id, decided_at: Date.now() })
      .where("id", "=", id)
      .execute();
  }

  /** Removes an approved memory, so later cases don't read it. Managers only. */
  async removeMemory(id: string, request: { by: Person }): Promise<void> {
    const { db, memory } = await this.memory(id);
    if (memory.status !== "approved") throw new Error(`Memory ${id} is ${memory.status}`);
    if (this.plugs.people && !(await this.plugs.people.isManager(request.by, memory.agent))) throw new Error(`${request.by.id} isn't a manager of ${memory.agent}`);
    await db.updateTable("memories").set({ status: "removed", decided_by: request.by.id, decided_at: Date.now() }).where("id", "=", id).execute();
  }

  private async memory(id: string) {
    const db = await this.index();
    if (!db) throw new Error("Memories need the sql plug");
    const row = await db.selectFrom("memories").select(["agent", "status"]).where("id", "=", id).executeTakeFirst();
    if (!row) throw new Error(`No memory ${id}`);
    return { db, memory: row, agent: this.agents.get(row.agent) };
  }

  /** Follows a case's events as they are written. Returns a function that stops following. */
  events(id: string, listener: (event: CaseEvent) => void): () => void {
    id = caseOf(id);
    let set = this.listeners.get(id);
    if (!set) this.listeners.set(id, (set = new Set()));
    set.add(listener);
    return () => set!.delete(listener);
  }

  /** Resolves once the case is no longer running: finished, failed, or waiting for a person (an approval included). */
  async settled(id: string): Promise<CaseView> {
    id = await this.current(id);
    const live = this.open.get(id);
    if (!live?.driving) return this.getCase(id);
    let stop = () => {};
    const approval = new Promise<void>((resolve) => {
      stop = this.events(id, (e) => {
        if (e.type === "approval.requested") resolve();
      });
    });
    const view = await this.getCase(id);
    if (view.approvals.length === 0) await Promise.race([live.driving, approval]);
    stop();
    return this.getCase(id);
  }

  async getCase(id: string): Promise<CaseView> {
    id = await this.current(id);
    return buildView(id, await this.entries(id));
  }

  /** The case's whole record: pi-durable's transcript (prompts, messages, tool calls and results) and the core's events, in order. */
  async entries(id: string): Promise<EntryRecord[]> {
    id = await this.current(id);
    const live = this.open.get(id);
    let harness = live?.harness;
    let conversation = live?.conversation;
    if (!harness) {
      if (!(await this.plugs.storage.list()).includes(id)) throw new Error(`No case ${id}`);
      const storage = await this.plugs.storage.open(id);
      harness = await Harness.open(storage, { models: this.plugs.models, registry: createRegistry(), readOnly: true } as never, ctx);
      conversation = await harness.conversation(ROOT_CONVERSATION_ID, ctx);
      if (!conversation) {
        await harness.close(ctx);
        throw new Error(`No case ${id}`);
      }
    }
    try {
      return await allEntries(conversation!);
    } finally {
      if (!live) await harness.close(ctx);
    }
  }

  /** Stops every open case's process work. Their records stay; `resume` picks them up. */
  async close(): Promise<void> {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    for (const live of [...this.open.values()]) {
      live.stopping = true;
      await this.release(live, { keepSandbox: true });
    }
  }

  // ---------------------------------------------------------------------------------------------

  private async openSandbox(id: string, agent: Agent, files: readonly CaseFile[]): Promise<Sandbox> {
    return this.plugs.sandbox.open({ caseId: id, size: agent.sandbox?.size ?? "small", network: agent.sandbox?.network ?? "default", input: files, ...(agent.sandbox?.image ? { image: agent.sandbox.image } : {}) });
  }

  /** Runs the agent's `prepare` and turns its result into files. */
  private async runPrepare(id: string, agent: Agent, metadata: Record<string, unknown>): Promise<Record<string, Uint8Array>> {
    const secrets = await this.secretsFor(agent);
    let result: Record<string, unknown>;
    try {
      result = await agent.prepare!({ metadata: metadata as never }, { caseId: id, metadata, signal: new AbortController().signal, secret: secrets });
    } catch (error) {
      throw new Error(`The agent's prepare failed, so the case didn't start: ${(error as Error)?.message ?? error}`);
    }
    const out: Record<string, Uint8Array> = {};
    for (const [name, value] of Object.entries(result ?? {})) {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) throw new Error(`prepare: file name "${name}" may only use letters, digits, dots, dashes and underscores`);
      out[name] =
        value instanceof Uint8Array ? value : new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value ?? null, null, 2) + "\n");
    }
    return out;
  }

  /** The agent's named secrets, as tools and `prepare` read them. */
  private async secretsFor(agent: Agent): Promise<(name: string) => string> {
    const values = new Map<string, string>();
    for (const name of agent.secrets ?? []) {
      const value = await this.plugs.secrets.get(agent.name, name);
      if (value !== undefined) values.set(name, value);
    }
    return (name: string) => {
      if (!(agent.secrets ?? []).includes(name)) throw new Error(`Secret "${name}" isn't named in the agent's secrets`);
      const value = values.get(name);
      if (value === undefined) throw new Error(`Secret "${name}" has no value`);
      return value;
    };
  }

  private async prepareFolder(sandbox: Sandbox, root: Node, metadata: Record<string, unknown>, fresh: boolean, agent?: Agent, caseId?: string): Promise<void> {
    if (caseId) {
      for (const path of await this.plugs.files.list(caseId)) {
        if (!path.startsWith("case/data/") && path !== MEMORIES_FILE) continue;
        const data = await this.plugs.files.get(caseId, path);
        if (data) await sandbox.writeProtected(path, data);
      }
    }
    for (const skill of agent?.skills ?? []) {
      for (const [path, content] of Object.entries(skill.files)) await sandbox.writeProtected(`skills/${skill.name}/${path}`, content);
    }
    await sandbox.writeProtected("case/answers.d.ts", declarations(root));
    await sandbox.writeProtected("case/metadata.json", JSON.stringify(metadata, null, 2) + "\n");
    if (fresh) {
      await sandbox.writeProtected("case/status.json", "{}\n");
      const empty = Object.fromEntries(Object.keys(root.fields ?? {}).map((k) => [k, null]));
      const w = await sandbox.env.writeFile(join(sandbox.root, ANSWERS_FILE), JSON.stringify(empty, null, 2) + "\n", ctx);
      if (!w.ok) throw w.error;
    }
  }

  private async openCase(
    id: string,
    agent: Agent,
    root: Node,
    metadata: Record<string, unknown>,
    storage: Storage,
    sandbox: Sandbox | undefined,
    started: RecordedEvent | undefined,
  ): Promise<LiveCase> {
    const secret = await this.secretsFor(agent);
    const live = {
      id, agent, root, metadata, sandbox,
      lookups: new Map(), produced: new Map(), edited: new Map(), held: new Map(), lookupCount: 0, answersVersion: 0,
      lastEntry: 0, turns: 0, stopping: false,
    } as unknown as LiveCase;
    Object.assign(live, {
      validator: new Validator(root, {
        metadata,
        secret,
        found: async (pattern, key) => live.lookups.get(pattern)?.get(String(key)),
        produced: (tool) => [...(live.produced.get(tool) ?? [])],
        fileExists: async (path) => {
          if (!sandbox) return false;
          const r = await sandbox.env.exists(join(sandbox.root, path), ctx);
          return r.ok && r.value;
        },
      }),
    });

    const registry = createRegistry();
    registry.install(CodingTools);
    registry.install(this.caseExtension(live, secret));
    if (this.plugs.codemode) registry.install(createCodemodeExtension({ sandbox: this.plugs.codemode, models: false }));
    for (const ext of agent.extensions ?? []) registry.install(ext);
    const harness = await Harness.open(storage, { models: this.plugs.models, registry, env: () => sandbox?.env, settings: { retry: { maxRetries: this.retry.requestRetries ?? 5, baseDelayMs: this.retry.requestRetryDelayMs ?? 2000 } } }, ctx);
    const [provider, ...rest] = agent.model.split("/");
    const conversation = await harness.root(ctx, {
      agent: {
        model: { provider: provider!, modelId: rest.join("/") },
        cwd: sandbox?.root,
        instructions: instructions(agent, root, (started as Extract<RecordedEvent, { type: "case.started" }> | undefined) ?? { prepared: [], memories: [] }, agent.memories !== undefined),
        maxTurns: agent.turnLimit?.turns ?? DEFAULT_TURN_LIMIT,
        ...(agent.compaction ? { compaction: agent.compaction } : {}),
      },
      init: started ? async (tx, conversationId) => void (await tx.appendEntry(EventEntry, conversationId, { data: started as RecordedEvent & Json })) : undefined,
    });
    Object.assign(live, { harness, conversation });
    this.open.set(id, live);
    if (sandbox) {
      const r = await sandbox.env.readTextFile(join(sandbox.root, ANSWERS_FILE), ctx);
      if (r.ok) live.lastChecked = r.value;
    }

    // Restore lookups and tool results from the record.
    for (const entry of await allEntries(conversation)) {
      if (!EventEntry.is(entry)) continue;
      const e = entry.data as RecordedEvent;
      if (e.type === "lookup") {
        live.lookupCount++;
        const items = JSON.parse(new TextDecoder().decode((await this.plugs.files.get(id, e.ref)) ?? new TextEncoder().encode("[]"))) as unknown[];
        this.remember(live, e.field, items);
      }
      if (e.type === "tool.produced") live.produced.set(e.tool, [...(live.produced.get(e.tool) ?? []), e.value]);
      if (e.type === "answers.validated") live.answersVersion = e.version;
      if (e.type === "answers.edited") for (const [path, value] of Object.entries(e.values)) live.edited.set(path, { value, by: e.by.id });
      if (e.type === "override.requested") live.held.set(e.path, e.id);
      if (e.type === "wake.set") live.wakeAt = { at: e.at, reason: e.reason };
      if (e.type === "case.waiting" || e.type === "case.woken") live.wakeAt = undefined;
      if (e.type === "override.answered") {
        const path = [...live.held].find(([, id]) => id === e.id)?.[0];
        if (path !== undefined) live.held.delete(path);
        if (path !== undefined && e.accept) live.edited.delete(path);
      }
    }

    const watch = await conversation.watch(ctx);
    watch.start(() => this.pump(live));
    live.stopWatch = () => watch.stop();
    await this.pump(live);
    return live;
  }

  private remember(live: LiveCase, field: string, items: unknown[]): void {
    const node = nodeAt(live.root, field);
    if (!node?.lookup) return;
    let map = live.lookups.get(field);
    if (!map) live.lookups.set(field, (map = new Map()));
    for (const item of items) map.set(String(node.lookup.key(item as never)), item);
  }

  /** Reads entries written since the last look and tells listeners, one read at a time. */
  private pump(live: LiveCase): Promise<void> {
    live.pumping = (live.pumping ?? Promise.resolve()).then(() => this.pumpOnce(live)).catch(() => {});
    return live.pumping;
  }

  private async pumpOnce(live: LiveCase): Promise<void> {
    const page = await live.conversation.entries({ minEntryId: (live.lastEntry + 1) as never, order: "ascending" }, 500, undefined, ctx);
    let recorded = false;
    for (const entry of page.items) {
      live.lastEntry = Math.max(live.lastEntry, Number(entry.id));
      if (EventEntry.is(entry)) recorded = true;
      const event = toEvent(entry, () => ++live.turns);
      if (event) for (const l of this.listeners.get(caseOf(live.id)) ?? []) l(event);
    }
    if (recorded) await this.indexCase(buildView(live.id, await allEntries(live.conversation)));
  }

  /** Writes the case's row in the case index, when there is one. */
  private async indexCase(view: CaseView): Promise<void> {
    const db = await this.index();
    if (!db || view.status === "replaced") return;
    const started = view.events.find((e) => e.type === "case.started") as Extract<CaseEvent, { type: "case.started" }>;
    const waitingOn: WaitingOn[] = [];
    if (view.waiting?.reason === "approval") for (const a of view.approvals) waitingOn.push(a.approver);
    if (view.waiting?.reason === "signoff") {
      const s = view.events.findLast((e) => e.type === "signoff.requested") as Extract<CaseEvent, { type: "signoff.requested" }> | undefined;
      if (s) waitingOn.push(s.approver);
    }
    if (view.waiting?.reason === "reply") {
      const last = view.events.findLastIndex((e) => e.type === "person.message");
      for (const c of view.events.slice(last + 1)) if (c.type === "person.called") waitingOn.push(c.to as Recipient);
    }
    if (["stopped", "unfinished", "turn_limit", "error", "override"].includes(view.waiting?.reason ?? "")) waitingOn.push({ kind: "anyone" });
    const now = Date.now();
    await upsertCase(db, {
      id: view.id,
      agent: view.agent,
      status: view.status,
      ...(view.waiting ? { waiting: view.waiting } : {}),
      waitingOn,
      startedBy: started.by.id,
      startedAt: now,
      updatedAt: now,
      metadata: started.metadata,
      answers: view.answers,
      answersVersion: view.answersVersion,
    });
  }

  private indexDb?: Promise<Kysely<IndexTables> | undefined>;
  private index(): Promise<Kysely<IndexTables> | undefined> {
    return (this.indexDb ??= this.plugs.sql ? openIndex(this.plugs.sql) : Promise.resolve(undefined));
  }

  /**
   * Lists cases from the case index, newest activity first. `waitingOn` keeps the cases waiting on that person: an
   * approval or sign-off they may give, or a call to them or a group they're in.
   */
  async listCases(query: CaseQuery & { readonly waitingOn?: Person } = {}): Promise<CaseRow[]> {
    const db = await this.index();
    if (!db) throw new Error("Listing cases needs the sql plug");
    const { waitingOn, ...q } = query;
    if (!waitingOn) return queryCases(db, q);
    const rows = await queryCases(db, { ...q, status: "waiting", limit: Math.max(q.limit ?? 50, 500) });
    const out: CaseRow[] = [];
    for (const row of rows) {
      for (const w of row.waitingOn) {
        const mine =
          w.kind === "person"
            ? w.id === waitingOn.id
            : await this.mayApprove(waitingOn, row.agent, w.kind === "group" ? { kind: "group", name: w.name } : w);
        if (mine) {
          out.push(row);
          break;
        }
      }
      if (out.length >= (q.limit ?? 50)) break;
    }
    return out;
  }

  /** Rebuilds the case index from every case's record. Records that can't be read are skipped and listed. */
  async reindex(): Promise<{ indexed: number; skipped: { id: string; error: string }[] }> {
    const skipped: { id: string; error: string }[] = [];
    let indexed = 0;
    const all = await this.plugs.storage.list();
    const latest = new Map<string, string>();
    for (const id of all) if (!latest.has(caseOf(id)) || attemptNumber(id) > attemptNumber(latest.get(caseOf(id))!)) latest.set(caseOf(id), id);
    for (const id of latest.values()) {
      try {
        await this.indexCase(await this.getCase(id));
        indexed++;
      } catch (error) {
        skipped.push({ id, error: (error as Error).message });
      }
    }
    return { indexed, skipped };
  }

  private async record(live: LiveCase, event: RecordedEvent, commit?: CommitFn): Promise<void> {
    const write = async (tx: import("@earendil-works/pi-durable").Tx) => void (await tx.appendEntry(EventEntry, live.conversation.id, { data: event as RecordedEvent & Json }));
    if (commit) await commit(write);
    else await live.conversation.commit(write, ctx);
    if (!commit) await this.pump(live);
  }

  /** Validates answers.json if it changed (or always, with `force`), saves a version and returns the pass. */
  private async check(live: LiveCase, options: { force?: boolean; final?: boolean; commit?: CommitFn }): Promise<Pass | undefined> {
    if (!live.sandbox) return undefined;
    const read = await live.sandbox.env.readTextFile(join(live.sandbox.root, ANSWERS_FILE), ctx);
    let text = read.ok ? read.value : "";
    if (!options.force && !options.final && text === live.lastChecked) return undefined;
    const kept = await this.keepEdits(live, text);
    if (kept) text = kept.text;
    live.lastChecked = text;
    const held = Object.fromEntries([...live.held.keys()].map((p) => [p, "waits for an answer to the agent's override request"]));
    let pass = await live.validator.pass(text, { final: options.final, fresh: options.final, held });
    if (pass.kind === "crashed") return pass;
    if (kept) pass = { ...pass, report: [...kept.report, ...pass.report] };
    const before = live.lastPass;
    live.lastPass = pass;
    await live.sandbox.writeProtected("case/status.json", JSON.stringify(Object.fromEntries(Object.entries(pass.statuses).map(([p, s]) => [p, label(s)])), null, 2) + "\n");
    if (before && JSON.stringify([before.answers, before.statuses]) === JSON.stringify([pass.answers, pass.statuses])) return pass;
    live.answersVersion += 1;
    await this.record(
      live,
      { type: "answers.validated", version: live.answersVersion, answers: pass.answers as Record<string, Json>, statuses: pass.statuses as never, found: pass.found as Record<string, Json> },
      options.commit,
    );
    return pass;
  }

  /** Puts back any answer a person set that the agent changed. Returns the corrected text, or undefined when nothing changed. */
  private async keepEdits(live: LiveCase, text: string): Promise<{ text: string; report: string[] } | undefined> {
    if (live.edited.size === 0 || !live.sandbox) return undefined;
    let answers: unknown;
    try {
      answers = JSON.parse(text);
    } catch {
      return undefined;
    }
    if (answers === null || typeof answers !== "object" || Array.isArray(answers)) return undefined;
    const report: string[] = [];
    for (const [path, { value, by }] of live.edited) {
      if (JSON.stringify(getAt(answers, path) ?? null) === JSON.stringify(value ?? null)) continue;
      setAt(answers, path, value);
      report.push(`${path}: ${by} set this to ${JSON.stringify(value)}, so it was put back. A person's value stands; if you think it's wrong, ask with the override tool.`);
    }
    if (report.length === 0) return undefined;
    const fixed = JSON.stringify(answers, null, 2) + "\n";
    const w = await live.sandbox.env.writeFile(join(live.sandbox.root, ANSWERS_FILE), fixed, ctx);
    if (!w.ok) throw w.error;
    live.lastChecked = fixed;
    return { text: fixed, report };
  }

  /**
   * A person sets answers, by path (such as `total` or `items[0].amount`). Their values stand: the agent can't change
   * them, only ask to override one. The rules run again. A running agent is told; a case waiting for a reply, a stop,
   * an error or unfinished work runs again; one waiting for sign-off asks the completion rule again.
   */
  async editAnswers(id: string, request: { by: Person; values: Record<string, unknown> }): Promise<void> {
    id = await this.current(id);
    await this.mustWork(request.by, id);
    const view = await this.getCase(id);
    if (view.status === "finished" || view.status === "failed") throw new Error(`Case ${id} is ${view.status}`);
    const live = await this.revive(id);
    if (!live?.sandbox) throw new Error(`Case ${id} can't be opened: ${(await this.getCase(id)).waiting?.detail ?? ""}`);
    for (const path of Object.keys(request.values)) {
      if (!nodeAt(live.root, patternOf(path))) throw new Error(`No answer field "${path}"`);
    }
    const values = JSON.parse(JSON.stringify(request.values)) as Record<string, Json>;
    for (const [path, value] of Object.entries(values)) live.edited.set(path, { value, by: request.by.id });
    await this.record(live, { type: "answers.edited", by: personJson(request.by), values });
    await this.applyEdits(live);
    const who = request.by.name ?? request.by.id;
    const note = `${who} set ${Object.entries(values).map(([p, v]) => `${p} to ${JSON.stringify(v)}`).join(", ")}. A person's value stands; if you think one is wrong, say why with the override tool.`;
    await this.afterPersonChange(live, view, note);
  }

  /** Accepts or declines the agent's request to override a person's value. Anyone who works the case may answer. */
  async answerOverride(overrideId: string, answer: { by: Person; accept: boolean }): Promise<void> {
    const caseId = overrideId.split("/")[0]!;
    await this.mustWork(answer.by, caseId);
    const view = await this.getCase(caseId);
    const asked = view.overrides.find((o) => o.id === overrideId);
    if (!asked) throw new Error(`No open override request ${overrideId}`);
    if (view.status === "finished" || view.status === "failed") throw new Error(`Case ${caseId} is ${view.status}`);
    const live = await this.revive(caseId);
    if (!live?.sandbox) throw new Error(`Case ${caseId} can't be opened`);
    await this.record(live, { type: "override.answered", id: overrideId, accept: answer.accept, by: personJson(answer.by) });
    live.held.delete(asked.path);
    const who = answer.by.name ?? answer.by.id;
    if (answer.accept) {
      live.edited.delete(asked.path);
      const r = await live.sandbox.env.readTextFile(join(live.sandbox.root, ANSWERS_FILE), ctx);
      const answers = r.ok ? (JSON.parse(r.value) as Record<string, unknown>) : {};
      setAt(answers, asked.path, asked.value);
      const w = await live.sandbox.env.writeFile(join(live.sandbox.root, ANSWERS_FILE), JSON.stringify(answers, null, 2) + "\n", ctx);
      if (!w.ok) throw w.error;
    }
    await this.check(live, { force: true });
    const note = answer.accept
      ? `${who} accepted your override: ${asked.path} is now ${JSON.stringify(asked.value)}, and you can change it again.`
      : `${who} declined your override of ${asked.path}; their value stands.`;
    await this.afterPersonChange(live, view, note);
  }

  /** Writes the person-set values into answers.json and validates. */
  private async applyEdits(live: LiveCase): Promise<void> {
    const r = await live.sandbox!.env.readTextFile(join(live.sandbox!.root, ANSWERS_FILE), ctx);
    let answers: Record<string, unknown> = {};
    try {
      const parsed = r.ok ? JSON.parse(r.value) : {};
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) answers = parsed;
    } catch {}
    for (const [path, { value }] of live.edited) setAt(answers, path, value);
    const w = await live.sandbox!.env.writeFile(join(live.sandbox!.root, ANSWERS_FILE), JSON.stringify(answers, null, 2) + "\n", ctx);
    if (!w.ok) throw w.error;
    await this.check(live, { force: true });
  }

  /** What a case does after a person changes its answers: tell a running agent, run a waiting one, or ask the completion rule again. */
  private async afterPersonChange(live: LiveCase, before: CaseView, note: string): Promise<void> {
    if (before.status === "running" && live.driving) {
      await live.conversation.submit({ type: "input", content: note }, ctx);
      return;
    }
    const reason = before.waiting?.reason;
    if (reason === "signoff") {
      const pass = await this.check(live, { final: true });
      if (pass?.kind === "checked" && !pass.complete) {
        const problems = Object.entries(pass.statuses).map(([p, s]) => `- ${p}: ${label(s)}`);
        await this.record(live, { type: "case.waiting", reason: "unfinished", detail: problems.join("\n") });
      } else if (pass?.kind === "checked") {
        const completion = live.agent.completion ? live.agent.completion({ answers: substitute(pass.answers, pass.found) as never, metadata: live.metadata as never }) : { kind: "signoff" as const, approver: { kind: "anyone" as const } };
        const approver: Approver = completion.kind === "automatic" ? { kind: "anyone" } : completion.approver;
        await this.record(live, { type: "signoff.requested", version: live.answersVersion, approver: approver as Approver & Json });
      }
      return await this.release(live, { keepSandbox: true });
    }
    if (reason === "reply" || reason === "stopped" || reason === "unfinished" || reason === "error" || reason === "override") {
      await this.record(live, { type: "case.resumed" });
      await live.conversation.configure({ maxTurns: live.agent.turnLimit?.turns ?? DEFAULT_TURN_LIMIT }, ctx);
      await live.conversation.submit({ type: "input", content: note }, ctx);
      this.run(live);
      return;
    }
    // Waiting for an approval, the turn limit or the provider: saved; the agent stays paused.
    if (!live.driving) await this.release(live, { keepSandbox: true });
  }

  private caseExtension(live: LiveCase, secret: (name: string) => string): Extension {
    const agent = live.agent;
    const toolCtx = (context: Context): ToolContext => ({ caseId: caseOf(live.id), metadata: live.metadata, signal: context.abortSignal ?? new AbortController().signal, secret });
    const commitOf = (api: ToolExecutionApi): CommitFn => (change) => api.commit(change, ctx);

    const tools: ToolRegistration[] = [];
    for (const [name, def] of Object.entries(agent.tools ?? {})) {
      tools.push(
        defineTool({
          name,
          description: def.description,
          parameters: jsonSchema(schema.group(def.input)) as never,
          // Safe to replay so a call waiting for approval survives a restart; the run itself is guarded below.
          replay: "safe",
          // A call that can need approval is made by the model directly, never from a script.
          ...(def.approval ? { callers: ["model" as const] } : {}),
          structuredOutputSchema: def.output ? jsonSchema(isNode(def.output) ? def.output : schema.group(def.output)) : {},
          execute: async (args: unknown, api, context) => {
            const approver =
              typeof def.approval === "function"
                ? def.approval(args as never, { answers: live.lastPass ? substitute(live.lastPass.answers, live.lastPass.found) : {}, metadata: live.metadata })
                : def.approval;
            if (approver) {
              const approvalId = `${live.id}/${api.taskId}`;
              const decision = await api.readSignal(ApprovalSignal, "decision", context);
              if (decision === undefined) {
                if (!(await api.memo<boolean>("approval.requested", context))) {
                  await this.record(live, { type: "approval.requested", id: approvalId, tool: name, arguments: args as Json, approver: approver as Approver & Json }, commitOf(api));
                  await api.memo("approval.requested", true, context);
                }
                return { kind: "sleep" as const, signals: [ApprovalSignal.key("decision")] };
              }
              if (decision.kind !== "value") throw new Error("The approval expired");
              await this.record(live, { type: "approval.answered", id: approvalId, approve: decision.value.approve, by: { id: decision.value.by } }, commitOf(api));
              if (!decision.value.approve) return { output: [{ type: "text" as const, text: `Refused by ${decision.value.by}. The call didn't run.` }], isError: true };
            }
            if (await api.memo<boolean>("run.started", context)) {
              throw new Error(`${name} was interrupted and may have partially run`);
            }
            await api.memo("run.started", true, context);
            const result = await def.run(args as never, toolCtx(context));
            const value = JSON.parse(JSON.stringify(result ?? null)) as Json;
            live.produced.set(name, [...(live.produced.get(name) ?? []), value]);
            await this.record(live, { type: "tool.produced", tool: name, value }, commitOf(api));
            return { output: [{ type: "text" as const, text: typeof result === "string" ? result : JSON.stringify(result ?? null, null, 2) }], structuredOutput: value };
          },
        }),
      );
    }

    const lookupFields = fieldsOf(live.root).filter((f) => f.node.lookup);
    if (lookupFields.length > 0) {
      const lines = lookupFields.map(({ pattern, node }) => {
        const inputs = Object.entries(node.lookup!.input as Record<string, Node>).map(([k, n]) => `${k}${n.isOptional ? "?" : ""}: ${n.kind}`);
        return `- ${pattern}: { ${inputs.join(", ")} }`;
      });
      tools.push(
        defineTool({
          name: "lookup",
          callers: ["model" as const],
          // Lookups only read, so one interrupted by a restart runs again.
          replay: "safe",
          description: `Search for candidate values for a field. Pass the field and its inputs; the results are written to a file under results/ and you get its path. A lookup doesn't set the answer: read the file, then write the chosen value into answers.json. Lookups and their inputs:\n${lines.join("\n")}`,
          parameters: { type: "object", properties: { field: { type: "string", enum: lookupFields.map((f) => f.pattern) } }, required: ["field"], additionalProperties: true } as never,
          execute: async (args: unknown, api, context) => {
            const { field, ...input } = args as { field: string } & Record<string, unknown>;
            // Taken before any await: the model can run several lookups at once.
            const n = await api.memo("lookup.n", ++live.lookupCount, context);
            const node = nodeAt(live.root, field);
            if (!node?.lookup) throw new Error(`failed: ${field} has no lookup`);
            const inputCheck = await new Validator(schema.group(node.lookup.input), stubOptions(live.metadata)).pass(JSON.stringify(input), { final: true });
            if (inputCheck.kind !== "checked" || !inputCheck.complete) {
              const problems = inputCheck.kind === "checked" ? Object.entries(inputCheck.statuses).map(([p, s]) => `${p} ${label(s)}`) : [];
              throw new Error(`failed: ${problems.join("; ")}`);
            }
            const pass = (await this.check(live, { force: true, commit: commitOf(api) })) ?? live.lastPass;
            const view = pass && pass.kind === "checked" ? pass : undefined;
            const reads = new Map<string, true>();
            const answers = view ? readTracker(substitute(view.answers, view.found), "", reads) : {};
            const invalidRead = () => [...reads.keys()].find((r) => view && Object.keys(view.statuses).some((p) => r === p || r.startsWith(`${p}.`) || r.startsWith(`${p}[`)));
            const emptyRead = () => [...reads.keys()].find((r) => getAt(view?.answers, r) == null && nodeAt(live.root, patternOf(r))?.isOptional === false);
            let items: unknown[];
            try {
              items = await node.lookup.run(input as never, { ...toolCtx(context), answers });
            } catch (error) {
              const bad = invalidRead();
              const empty = emptyRead();
              throw new Error(bad ? `failed: needs a valid ${bad} first` : empty ? `failed: needs ${empty} first` : `failed: ${(error as Error).message}`);
            }
            const bad = invalidRead();
            if (bad) throw new Error(`failed: needs a valid ${bad} first`);
            const empty = emptyRead();
            if (empty) throw new Error(`failed: needs ${empty} first`);
            if (!Array.isArray(items)) throw new Error("failed: the lookup didn't return a list");
            const base = node.lookup.file ? node.lookup.file(input as never) : `${field.replace(/[^A-Za-z0-9]+/g, "-")}-${n}`;
            const name = base.includes(".") ? base : `${base}${node.lookup.format ? ".txt" : ".jsonl"}`;
            if (!/^[A-Za-z0-9._-]+$/.test(name)) throw new Error(`failed: results file name "${name}" may only use letters, digits, dots, dashes and underscores`);
            const content = node.lookup.format ? node.lookup.format(items) : items.map((i) => JSON.stringify(i)).join("\n") + (items.length ? "\n" : "");
            await live.sandbox!.writeProtected(`results/${name}`, content);
            const ref = `.preprocess/lookups/${n}.json`;
            await this.plugs.files.put(live.id, ref, new TextEncoder().encode(JSON.stringify(items)));
            this.remember(live, field, items);
            await this.record(live, { type: "lookup", field, input: input as Record<string, Json>, file: `results/${name}`, count: items.length, ref }, commitOf(api));
            const hint = typeof node.lookup.hint === "function" ? node.lookup.hint(input as never, items) : node.lookup.hint;
            return { output: [{ type: "text" as const, text: `ok: ${items.length} result${items.length === 1 ? "" : "s"} in results/${name}.${hint ? ` ${hint}` : ""}` }] };
          },
        }),
      );
    }

    tools.push(
      defineTool({
        name: "call",
        callers: ["model" as const],
        description:
          'Call a person or group for help; they are notified and can answer with a message. `to` is "manager", "anyone" (anyone who works the case), "group:<name>", "starter" (who started the case), or "person:<id>" for someone who works this agent\'s cases.',
        parameters: { type: "object", properties: { to: { type: "string" }, message: { type: "string" } }, required: ["to", "message"], additionalProperties: false } as never,
        execute: async (args: unknown, api) => {
          const { to, message } = args as { to: string; message: string };
          const view = buildView(live.id, await allEntries(live.conversation));
          const started = view.events.find((e) => e.type === "case.started") as Extract<CaseEvent, { type: "case.started" }>;
          const writers = new Set(view.events.filter((e) => e.type === "person.message").map((e) => (e as Extract<CaseEvent, { type: "person.message" }>).by.id));
          let recipient: Recipient;
          if (to === "manager" || to === "anyone") recipient = { kind: to };
          else if (to === "starter") recipient = { kind: "person", id: started.by.id };
          else if (to.startsWith("group:") && to.length > 6) recipient = { kind: "group", name: to.slice(6) };
          else if (
            to.startsWith("person:") &&
            to.length > 7 &&
            (writers.has(to.slice(7)) || to.slice(7) === started.by.id || !this.plugs.people || (await this.plugs.people.canWork({ id: to.slice(7) }, live.agent.name)))
          )
            recipient = { kind: "person", id: to.slice(7) };
          else throw new Error(`Can't call "${to}". Call "manager", "anyone", "group:<name>", "starter", or "person:<id>" for someone who works this agent's cases.`);
          await this.record(live, { type: "person.called", to: recipient as Json, message }, commitOf(api));
          await this.plugs.notify?.notify({ caseId: caseOf(live.id), agent: live.agent.name, to: recipient, message });
          return { output: [{ type: "text" as const, text: `Called ${describeRecipient(recipient)}. They've been notified. If you need their answer to go on, end your turn: the case waits for their reply, which comes as a message.` }] };
        },
      }),
    );
    tools.push(
      defineTool({
        name: "wake",
        callers: ["model" as const],
        description:
          "Set a wake-up: end your turn after this and the case waits, then you're woken with your reason. Give `minutes` from now, or `at` (an ISO 8601 time, such as 2026-12-11T09:00:00Z). Use it to wait for something that takes time. A message from a person wakes you sooner.",
        parameters: { type: "object", properties: { minutes: { type: "number" }, at: { type: "string" }, reason: { type: "string" } }, required: ["reason"], additionalProperties: false } as never,
        execute: async (args: unknown, api) => {
          const { at, minutes, reason } = args as { at?: string; minutes?: number; reason: string };
          if ((at === undefined) === (minutes === undefined)) throw new Error("Give either minutes or at");
          const time = minutes !== undefined ? Date.now() + minutes * 60_000 : Date.parse(at!);
          if (Number.isNaN(time)) throw new Error(`"${at}" isn't an ISO 8601 time`);
          if (time <= Date.now()) throw new Error(`${at ?? `${minutes} minutes`} has passed; it's ${new Date().toISOString()} now`);
          live.wakeAt = { at: time, reason };
          await this.record(live, { type: "wake.set", at: time, reason }, commitOf(api));
          return { output: [{ type: "text" as const, text: `Wake-up set for ${new Date(time).toISOString()}. End your turn now; the case waits until then.` }] };
        },
      }),
    );
    tools.push(
      defineTool({
        name: "override",
        callers: ["model" as const],
        description: `Ask to change an answer a person set. You can't change it yourself; anyone who works the case accepts or declines. Give the path (as in ${ANSWERS_FILE}, such as total or items[0].amount), the value you propose, and why. Until it's answered, that field and every rule that reads it are blocked, and the case can't finish.`,
        parameters: { type: "object", properties: { path: { type: "string" }, value: {}, reason: { type: "string" } }, required: ["path", "value", "reason"], additionalProperties: false } as never,
        execute: async (args: unknown, api) => {
          const { path, value, reason } = args as { path: string; value: unknown; reason: string };
          const set = live.edited.get(path);
          if (!set) throw new Error(`No person set ${path}; change it in ${ANSWERS_FILE} yourself.`);
          const node = nodeAt(live.root, patternOf(path));
          const problem = node && value !== null && value !== undefined ? await live.validator.shapeProblem(node, value) : undefined;
          if (problem) throw new Error(`value ${problem}`);
          if (live.held.has(path)) throw new Error(`There's already an open request to override ${path}`);
          const id = `${live.id}/${api.taskId}`;
          await this.record(live, { type: "override.requested", id, path, value: JSON.parse(JSON.stringify(value ?? null)) as Json, reason }, commitOf(api));
          live.held.set(path, id);
          await this.plugs.notify?.notify({ caseId: caseOf(live.id), agent: agent.name, to: { kind: "anyone" }, message: `The agent asks to change ${path} from ${JSON.stringify(set.value)} to ${JSON.stringify(value)}: ${reason}` });
          await this.check(live, { force: true, commit: commitOf(api) });
          return {
            output: [
              {
                type: "text" as const,
                text: `Asked to change ${path}. Until someone answers, ${path} and every rule that reads it are blocked and the case can't finish: don't build on ${path}. Work on what doesn't depend on it, then end your turn: the case waits for the answer, and you'll be told it. Don't call anyone about it; they're told already.`,
              },
            ],
          };
        },
      }),
    );
    if (agent.memories) {
      tools.push(
        defineTool({
          name: "remember",
          callers: ["model" as const],
          description:
            "Propose a memory: something you learned on this case that later cases of this agent should know, such as a rule or a correction a person gave. Later cases read approved memories. Keep it to one short, general statement. Never put case-specific data or personal details in it.",
          parameters: { type: "object", properties: { text: { type: "string" }, why: { type: "string" } }, required: ["text", "why"], additionalProperties: false } as never,
          execute: async (args: unknown, api) => {
            const { text, why } = args as { text: string; why: string };
            if (!text.trim()) throw new Error("text is empty");
            const db = (await this.index())!;
            const id = `${live.id}/${api.taskId}`;
            const auto = agent.memories!.approval === "automatic";
            await db
              .insertInto("memories")
              .values({ id, agent: agent.name, text: text.trim(), why: why.trim(), status: auto ? "approved" : "proposed", case_id: caseOf(live.id), proposed_at: Date.now(), decided_by: auto ? "automatic" : null, decided_at: auto ? Date.now() : null })
              .onConflict((c) => c.column("id").doNothing())
              .execute();
            await this.record(live, { type: "memory.proposed", id, text: text.trim() }, commitOf(api));
            return { output: [{ type: "text" as const, text: auto ? "Remembered. Later cases will read it." : "Proposed. Later cases will read it once it's approved; carry on with this case." }] };
          },
        }),
      );
    }
    tools.push(
      defineTool({
        name: "validate",
        callers: ["model" as const],
        description: `Check ${ANSWERS_FILE} now and list every problem. Writes to ${ANSWERS_FILE} are checked automatically; use this to see the whole picture.`,
        parameters: { type: "object", properties: {}, additionalProperties: false } as never,
        execute: async (_args, api) => {
          const pass = await this.check(live, { force: true, commit: commitOf(api) });
          if (!pass) throw new Error("No sandbox");
          if (pass.kind === "crashed") throw new Error(`The agent's validation code crashed at ${pass.path}. This is a bug in the agent's code, not in your answers.`);
          const lines = Object.entries(pass.statuses).map(([p, s]) => `${p}: ${label(s)}`);
          return { output: [{ type: "text" as const, text: lines.length ? lines.join("\n") : "No problems so far." }] };
        },
      }),
    );

    const afterWrite = (tool: ToolRegistration): ToolRegistration => ({
      ...tool,
      execute: async (args: never, api: ToolExecutionApi, context: Context) => {
        const result = (await tool.execute(args, api, context)) as ToolExecutionResult;
        const pass = await this.check(live, { commit: commitOf(api) });
        if (!pass) return result;
        const text =
          pass.kind === "crashed"
            ? `${ANSWERS_FILE} checked: the agent's validation code crashed at ${pass.path}. This is a bug in the agent's code, not in your answers.`
            : pass.report.length
              ? `${ANSWERS_FILE} checked:\n${pass.report.map((l) => `  ${l}`).join("\n")}`
              : `${ANSWERS_FILE} checked: no new problems.`;
        const base = result.output ?? [{ type: "text" as const, text: api.retainedOutput().text }];
        return { ...result, output: [...base, { type: "text" as const, text: `\n${text}` }] };
      },
    });

    const binaryHint = (tool: ToolRegistration): ToolRegistration => ({
      ...tool,
      execute: async (args: never, api: ToolExecutionApi, context: Context) => {
        const path = String((args as { path?: unknown }).path ?? "");
        if (api.env && !/\.(png|jpe?g|gif|webp)$/i.test(path)) {
          const data = await api.env.readBinaryFile(join(api.env.cwd, path.replace(/^\/+/, "")), context).catch(() => undefined);
          const head = data?.ok ? data.value.subarray(0, 8000) : undefined;
          if (head && new TextDecoder().decode(head.subarray(0, 5)) === "%PDF-") {
            return { output: [{ type: "text" as const, text: `${path} is a PDF; read only handles text files and images.` }], isError: true };
          }
          if (head?.includes(0)) {
            return { output: [{ type: "text" as const, text: `${path} is a binary file; read only handles text files and images.` }], isError: true };
          }
        }
        return tool.execute(args, api, context);
      },
    });

    return defineExtension({
      name: "preprocess",
      tools,
      wraps: [
        wrapTool(createWriteTool(), afterWrite as never),
        wrapTool(createEditTool(), afterWrite as never),
        wrapTool(createBashTool(), afterWrite as never),
        wrapTool(createReadTool(), binaryHint as never),
      ],
    });
  }

  /** After each run: waits for the agent to stop, then decides what the case does next. */
  private async drive(live: LiveCase): Promise<void> {
    try {
      for (;;) {
        await live.conversation.waitForIdle(ctx);
        if (live.stopping) return;
        const state = await live.harness.snapshot(LiveDoc, live.conversation.id, ctx);
        const failure = state?.runFailure;
        if (failure) {
          if (live.stoppedBy) {
            await this.record(live, { type: "run.stopped", by: personJson(live.stoppedBy) });
            await this.record(live, { type: "case.waiting", reason: "stopped", detail: `Stopped by ${live.stoppedBy.id}` });
            live.stoppedBy = undefined;
          } else if (failure.reason === "turn_limit" && !live.agent.turnLimit?.continue) {
            await this.record(live, { type: "case.failed", reason: "turn_limit", detail: `Reached the turn limit of ${live.agent.turnLimit?.turns ?? DEFAULT_TURN_LIMIT}` });
            return await this.release(live);
          } else if (failure.reason === "turn_limit") {
            await this.record(live, { type: "case.waiting", reason: "turn_limit", detail: `Reached the turn limit; a person can let it continue` });
          } else if (failure.reason === "model_error" && retryable(failure.detail)) {
            const attempt = (live.providerRetries = (live.providerRetries ?? 0) + 1);
            const delay = Math.min((this.retry.waitMs ?? PROVIDER_RETRY_BASE_MS) * 2 ** (attempt - 1), this.retry.maxWaitMs ?? PROVIDER_RETRY_MAX_MS);
            await this.record(live, { type: "case.waiting", reason: "provider", detail: `The model provider failed (${failure.detail ?? "no detail"}); trying again in ${Math.max(1, Math.round(delay / 1000))} s` });
            await new Promise((r) => setTimeout(r, delay));
            if (live.stopping || !this.open.has(live.id)) return;
            await this.record(live, { type: "case.resumed" });
            await live.conversation.submit({ type: "continue" }, ctx);
            continue;
          } else if (failure.reason === "model_error") {
            await this.record(live, { type: "case.waiting", reason: "error", detail: `The model provider refused the request, and trying again won't help: ${failure.detail ?? ""}. Fix the model or its key, then message the case.` });
          } else {
            await this.record(live, { type: "case.waiting", reason: "error", detail: `${failure.reason}${failure.detail ? `: ${failure.detail}` : ""}` });
          }
          return await this.release(live, { keepSandbox: true });
        }
        live.providerRetries = 0;
        if (!live.sandbox) return;
        if (live.wakeAt) {
          const { at, reason } = live.wakeAt;
          await this.record(live, { type: "case.waiting", reason: "time", detail: `Wakes at ${new Date(at).toISOString()}: ${reason}`, until: at });
          this.arm(live.id, at);
          return await this.release(live, { keepSandbox: true });
        }
        const events = buildView(live.id, await allEntries(live.conversation)).events;
        const lastMessage = events.findLastIndex((e) => e.type === "person.message" || e.type === "override.answered" || e.type === "answers.edited" || e.type === "case.poked");
        const openCalls = events.slice(lastMessage + 1).filter((e) => e.type === "person.called") as Extract<CaseEvent, { type: "person.called" }>[];
        if (openCalls.length > 0) {
          await this.record(live, { type: "case.waiting", reason: "reply", detail: `Waiting for a reply from ${openCalls.map((c) => describeRecipient(c.to as Recipient)).join(", ")}` });
          return await this.release(live, { keepSandbox: true });
        }
        const pass = await this.check(live, { final: true });
        if (!pass) return;
        if (pass.kind === "crashed") {
          await this.record(live, { type: "case.waiting", reason: "error", detail: `The agent's validation code crashed at ${pass.path}:\n${pass.error}` });
          return await this.release(live, { keepSandbox: true });
        }
        if (!pass.complete && live.held.size > 0) {
          await this.record(live, { type: "case.waiting", reason: "override", detail: `Waiting for an answer to the request to override ${[...live.held.keys()].join(", ")}` });
          return await this.release(live, { keepSandbox: true });
        }
        if (!pass.complete) {
          const problems = Object.entries(pass.statuses).map(([p, s]) => `- ${p}: ${label(s)}`);
          const nudged = (await this.getCase(live.id)).events.some((e) => e.type === "case.nudged");
          if (nudged) {
            await this.record(live, { type: "case.waiting", reason: "unfinished", detail: problems.join("\n") });
            return await this.release(live, { keepSandbox: true });
          }
          await this.record(live, { type: "case.nudged" });
          await live.conversation.submit({ type: "input", content: `The case isn't finished yet:\n${problems.join("\n")}\nFix ${ANSWERS_FILE}, then say you're done.` }, ctx);
          continue;
        }
        const ruleAnswers = substitute(pass.answers, pass.found);
        const completion = live.agent.completion ? live.agent.completion({ answers: ruleAnswers as never, metadata: live.metadata as never }) : { kind: "signoff" as const, approver: { kind: "anyone" as const } };
        if (completion.kind === "automatic") {
          await this.finish(live, pass.answers);
          return;
        }
        await this.record(live, { type: "signoff.requested", version: live.answersVersion, approver: completion.approver as Approver & Json });
        return await this.release(live, { keepSandbox: true });
      }
    } catch (error) {
      if (!live.stopping) {
        await this.record(live, { type: "case.waiting", reason: "error", detail: String((error as Error)?.stack ?? error) }).catch(() => {});
        await this.release(live, { keepSandbox: true });
      }
    }
  }

  private async finish(live: LiveCase, answers: Record<string, unknown>): Promise<void> {
    const sandbox = live.sandbox!;
    const outputs: string[] = [];
    const walkKeep = async (rel: string): Promise<void> => {
      const listed = await sandbox.env.listDir(join(sandbox.root, rel), ctx);
      if (!listed.ok) return;
      for (const info of listed.value) {
        const child = `${rel}/${info.name}`;
        if (info.kind === "directory") await walkKeep(child);
        else if (info.kind === "file") {
          const data = await sandbox.env.readBinaryFile(join(sandbox.root, child), ctx);
          if (data.ok) await this.plugs.files.put(live.id, child, data.value);
        }
      }
    };
    const walk = async (rel: string): Promise<void> => {
      const listed = await sandbox.env.listDir(join(sandbox.root, rel), ctx);
      if (!listed.ok) return;
      for (const info of listed.value) {
        const child = `${rel}/${info.name}`;
        if (info.kind === "directory") await walk(child);
        else if (info.kind === "file") {
          const data = await sandbox.env.readBinaryFile(join(sandbox.root, child), ctx);
          if (data.ok) {
            await this.plugs.files.put(live.id, child, data.value);
            outputs.push(child);
          }
        }
      }
    };
    await walk("output");
    for (const kept of ["case", "results"]) await walkKeep(kept);
    const answersFile = await sandbox.env.readBinaryFile(join(sandbox.root, ANSWERS_FILE), ctx);
    if (answersFile.ok) await this.plugs.files.put(live.id, ANSWERS_FILE, answersFile.value);
    await this.record(live, { type: "case.finished", answers: answers as Record<string, Json>, outputs });
    await this.release(live);
  }

  private async release(live: LiveCase, options: { keepSandbox?: boolean } = {}): Promise<void> {
    if (!this.open.has(live.id)) return;
    this.open.delete(live.id);
    live.stopping = true;
    await live.stopWatch?.().catch(() => {});
    await live.harness.close(ctx).catch(() => {});
    if (live.sandbox) {
      if (options.keepSandbox) await live.sandbox.sleep().catch(() => {});
      else await live.sandbox.destroy().catch(() => {});
    }
  }
}

type CommitFn = (change: (tx: import("@earendil-works/pi-durable").Tx) => Promise<void>) => Promise<void>;

export function createCore(options: CoreOptions): Core {
  return new Core(options);
}

function resolveSchema(agent: Agent, metadata: Record<string, unknown>): Node {
  const root = typeof agent.answers === "function" ? agent.answers({ metadata: metadata as never }) : agent.answers;
  if (root.kind !== "group") throw new Error(`Agent "${agent.name}": answers must be a schema.group`);
  return root;
}

function stubOptions(metadata: Record<string, unknown>) {
  return {
    metadata,
    found: async () => undefined,
    produced: () => [],
    secret: () => {
      throw new Error("no secrets here");
    },
    fileExists: async () => false,
  };
}

function join(root: string, rel: string): string {
  return root.endsWith("/") ? root + rel : `${root}/${rel}`;
}

function substitute(answers: Record<string, unknown>, found: Record<string, unknown>): Record<string, unknown> {
  const copy = structuredClone(answers);
  for (const [path, item] of Object.entries(found)) {
    const segs = path.replace(/\[(\d+)\]/g, ".$1").split(".");
    let cur = copy as Record<string, unknown>;
    for (const s of segs.slice(0, -1)) cur = cur[s] as Record<string, unknown>;
    cur[segs.at(-1)!] = item;
  }
  return copy;
}

function readTracker(value: unknown, path: string, reads: Map<string, true>): any {
  if (value === null || typeof value !== "object") return value;
  return new Proxy(value as object, {
    get(target, prop, receiver) {
      if (typeof prop === "symbol") return Reflect.get(target, prop, receiver);
      const v = Reflect.get(target, prop, receiver);
      if (Array.isArray(target) && !/^\d+$/.test(prop)) return v;
      const child = Array.isArray(target) ? `${path}[${prop}]` : path ? `${path}.${prop}` : prop;
      reads.set(child, true);
      return readTracker(v, child, reads);
    },
  });
}

function instructions(agent: Agent, root: Node, started: { prepared: readonly string[]; memories: readonly string[] }, propose: boolean): string {
  const prepared = started.prepared;
  const hasLookups = fieldsOf(root).some((f) => f.node.lookup);
  return [
    "You work on one case. Your working folder is the case folder:",
    "- input/ holds the case's files.",
    "- case/answers.d.ts describes the answers to fill in, as a TypeScript interface. case/metadata.json holds the case's metadata. case/status.json lists current problems.",
    `- ${ANSWERS_FILE} is where you write the answers, as JSON matching case/answers.d.ts.`,
    "- output/ is for files you make. A file field holds a path such as output/report.pdf.",
    ...(prepared.length > 0 ? [`- case/data/ holds data loaded for this case: ${prepared.join(", ")}.`] : []),
    ...(started.memories.length > 0 ? [`- ${MEMORIES_FILE} holds what was learned on earlier cases. Read it before you start.`] : []),
    ...(hasLookups ? ["- results/ holds the results of the lookup tool."] : []),
    ...((agent.skills ?? []).length > 0
      ? ["- skills/ holds skills: instructions and files for particular kinds of work. Read a skill's SKILL.md when the task calls for it:", ...(agent.skills ?? []).map((k) => `  - skills/${k.name}/SKILL.md: ${skillDescription(k)}`)]
      : []),
    "input/, case/, results/ and skills/ are read-only.",
    "If you're stuck, call a person or group with the call tool rather than guessing.",
    ...(propose ? ["When you learn something on this case that later cases of this agent should know, propose it with the remember tool."] : []),
    `Fill in fields as you're sure of them. Every write to ${ANSWERS_FILE} is checked and you're told about new problems; fix a field's problems before building on it. When everything is filled in and there are no problems, say you're done in one short message.`,
    "",
    agent.instructions,
  ].join("\n");
}

function skillDescription(skill: { name: string; files: Readonly<Record<string, string>> }): string {
  const md = skill.files["SKILL.md"] ?? "";
  const m = /^---\n([\s\S]*?)\n---/.exec(md);
  const d = m ? /^description:\s*(.+)$/m.exec(m[1]!) : null;
  return d ? d[1]!.trim().replace(/^["']|["']$/g, "") : skill.name;
}

function kickoff(metadata: Record<string, unknown>, files: readonly CaseFile[]): string {
  return [
    "A new case.",
    Object.keys(metadata).length > 0 ? `Metadata: ${JSON.stringify(metadata)}` : "No metadata.",
    files.length > 0 ? `Files: ${files.map((f) => `input/${f.name}`).join(", ")}` : "No files.",
    `Work through it and fill in ${ANSWERS_FILE}.`,
  ].join("\n");
}

async function allEntries(conversation: Conversation): Promise<EntryRecord[]> {
  const out: EntryRecord[] = [];
  let cursor: never | undefined;
  for (;;) {
    const page = await conversation.entries({ order: "ascending" }, 500, cursor, ctx);
    out.push(...page.items);
    if (!page.next) return out;
    cursor = page.next as never;
  }
}

function toEvent(entry: EntryRecord, nextTurn: () => number): CaseEvent | undefined {
  const id = Number(entry.id);
  if (EventEntry.is(entry)) return { ...(entry.data as RecordedEvent), entry: id };
  const message = entry.model?.[0] as { role?: string; content?: unknown; toolName?: string; isError?: boolean } | undefined;
  if (entry.kind === "pi.assistant" && message?.role === "assistant" && Array.isArray(message.content)) {
    const text = message.content.filter((c: { type: string }) => c.type === "text").map((c: { text: string }) => c.text).join("");
    const toolCalls = message.content.filter((c: { type: string }) => c.type === "toolCall").map((c: { name: string; arguments: unknown }) => ({ name: c.name, arguments: c.arguments }));
    return { type: "turn", turn: nextTurn(), text, toolCalls, entry: id };
  }
  if (entry.kind === "pi.tool-result" && message?.role === "toolResult") {
    const content = Array.isArray(message.content) ? message.content : [];
    const text = content.filter((c: { type: string }) => c.type === "text").map((c: { text: string }) => c.text).join("");
    return { type: "tool.result", name: message.toolName ?? "", isError: Boolean(message.isError), text: text.length > 2000 ? `${text.slice(0, 2000)}…` : text, entry: id };
  }
  return undefined;
}

function buildView(id: string, entries: EntryRecord[]): CaseView {
  let turn = 0;
  const events = entries.map((e) => toEvent(e, () => ++turn)).filter((e): e is CaseEvent => e !== undefined);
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

function describeRecipient(r: Recipient): string {
  return r.kind === "person" ? r.id : r.kind === "group" ? `group ${r.name}` : r.kind === "manager" ? "the Managers" : "everyone who works the case";
}

function personJson(p: Person): { id: string; name?: string } {
  return p.name ? { id: p.id, name: p.name } : { id: p.id };
}

export function describeApprover(a: Approver): string {
  return a.kind === "anyone" ? "approval from anyone who works the case" : a.kind === "manager" ? "a Manager's approval" : `approval from ${a.name}`;
}

function caseOf(attempt: string): string {
  return attempt.split(".")[0]!;
}

function attemptNumber(attempt: string): number {
  return Number(attempt.split(".")[1] ?? 1);
}

function isNode(value: unknown): value is Node {
  return typeof (value as { kind?: unknown }).kind === "string";
}

function newCaseId(): string {
  const time = Date.now().toString(36).padStart(9, "0");
  const random = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => (b % 36).toString(36)).join("");
  return `c_${time}${random}`;
}
