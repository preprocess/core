import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
  createRegistry,
  defineExtension,
  defineTool,
  Harness,
  LiveDoc,
  type Conversation,
  type EntryRecord,
  type Extension,
  type Storage,
} from "@earendil-works/pi-durable";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { compile, obj, type Schema } from "@earendil-works/pi-schema";
import { normalize, type Agent, type AgentDefinition, type ToolContext } from "./agent.ts";
import { ANSWERS_FILE, checkAnswers, formatProblems, initialAnswers, joinPath, schemaFile, type CheckResult } from "./answers.ts";
import { AnswersDoc, EventEntry, type CaseEvent, type Json, type RecordedEvent, type WaitReason } from "./events.ts";
import { describeFields } from "./fields.ts";
import { ALWAYS_CONTINUE, type CaseFile, type Person, type Plugs, type Sandbox } from "./plugs.ts";
import { fingerprint } from "./version.ts";

const ctx: Context = BACKGROUND_CONTEXT;

export interface CoreOptions {
  readonly agents: readonly AgentDefinition<any, any>[];
  readonly plugs: Plugs;
}

export interface StartCaseRequest {
  readonly agent: string;
  readonly metadata?: Record<string, unknown>;
  readonly files?: readonly CaseFile[];
  readonly by: Person;
}

export type CaseStatus = "running" | "waiting" | "finished" | "failed";

export interface CaseView {
  readonly id: string;
  readonly agent: string;
  readonly status: CaseStatus;
  readonly waiting?: { readonly reason: WaitReason; readonly detail?: string };
  readonly failure?: { readonly reason: string; readonly detail?: string };
  readonly answers: Record<string, unknown>;
  readonly answersVersion: number;
  readonly outputs: readonly string[];
  readonly events: readonly CaseEvent[];
}

interface LiveCase {
  readonly id: string;
  readonly agent: Agent;
  readonly metadata: Record<string, unknown>;
  readonly harness: Harness;
  readonly conversation: Conversation;
  readonly sandbox: Sandbox | undefined;
  lastEntry: number;
  turns: number;
  stopping: boolean;
  driving?: Promise<void>;
  stopWatch?: () => Promise<unknown>;
}

const DEFAULT_TURN_LIMIT = 50;

export class Core {
  private readonly agents = new Map<string, Agent>();
  private readonly plugs: Plugs;
  private readonly open = new Map<string, LiveCase>();
  private readonly listeners = new Map<string, Set<(event: CaseEvent) => void>>();

  constructor(options: CoreOptions) {
    this.plugs = options.plugs;
    for (const definition of options.agents) {
      const agent = normalize(definition);
      if (this.agents.has(agent.name)) throw new Error(`Two agents are named "${agent.name}"`);
      this.agents.set(agent.name, agent);
    }
  }

  /** Start a case. Returns once the case is recorded and its first run has started. */
  async startCase(request: StartCaseRequest): Promise<{ id: string }> {
    const agent = this.agents.get(request.agent);
    if (!agent) throw new Error(`No agent named "${request.agent}"`);
    const metadata = request.metadata ?? {};
    const metaErrors = compile(obj(Object.fromEntries(Object.entries(agent.metadata).map(([k, f]) => [k, f.schema])) as Record<string, Schema>, { additionalProperties: false } as never)).errors(metadata);
    if (metaErrors.length > 0) throw new Error(`Metadata doesn't match the agent's shape: ${metaErrors.map((e) => `${e.path || "/"} ${e.message}`).join("; ")}`);
    for (const f of request.files ?? []) {
      if (!/^[^/\\]+$/.test(f.name) || f.name === "." || f.name === "..") throw new Error(`File name "${f.name}" must be a plain name`);
    }

    const id = newCaseId();
    for (const f of request.files ?? []) await this.plugs.files.put(id, `input/${f.name}`, f.data);
    const allowed = await (this.plugs.mayContinue ?? ALWAYS_CONTINUE).check(id, agent.name);

    const storage = await this.plugs.storage.open(id);
    const sandbox = allowed.ok ? await this.openSandbox(id, agent, request.files ?? []) : undefined;
    if (sandbox) await this.prepareFolder(sandbox, agent, metadata, true);

    const started: RecordedEvent = {
      type: "case.started",
      agent: agent.name,
      version: fingerprint(agent),
      metadata: metadata as Record<string, Json>,
      files: (request.files ?? []).map((f) => f.name),
      by: request.by.name ? { id: request.by.id, name: request.by.name } : { id: request.by.id },
    };
    const live = await this.openHarness(id, agent, metadata, storage, sandbox, started);

    if (!allowed.ok) {
      await this.record(live, { type: "case.waiting", reason: "not_allowed", detail: allowed.reason });
      await this.release(live);
      return { id };
    }
    await live.conversation.submit({ type: "input", content: kickoff(agent, metadata, request.files ?? []) }, ctx);
    live.driving = this.drive(live);
    return { id };
  }

  /** Pick a case up again after the process that ran it stopped. Does nothing for a case that isn't running. */
  async resume(id: string): Promise<CaseView> {
    if (this.open.has(id)) return this.getCase(id);
    const view = await this.getCase(id);
    if (view.status !== "running") return view;
    const agent = this.agents.get(view.agent);
    const started = view.events.find((e) => e.type === "case.started") as Extract<CaseEvent, { type: "case.started" }>;
    const storage = await this.plugs.storage.open(id);
    if (!agent || fingerprint(agent) !== started.version) {
      const live = await this.openHarness(id, agent ?? normalize({ name: view.agent, model: "none/none", instructions: "" }), started.metadata, storage, undefined, undefined);
      await this.record(live, {
        type: "case.waiting",
        reason: "version_changed",
        detail: agent
          ? `Started on version ${started.version}; the code is now ${fingerprint(agent)}. Run it again.`
          : `Agent "${view.agent}" is no longer loaded. Run it again.`,
      });
      await this.release(live);
      return this.getCase(id);
    }
    const allowed = await (this.plugs.mayContinue ?? ALWAYS_CONTINUE).check(id, agent.name);
    const files: CaseFile[] = [];
    for (const name of started.files) files.push({ name, data: (await this.plugs.files.get(id, `input/${name}`)) ?? new Uint8Array() });
    const sandbox = allowed.ok ? await this.openSandbox(id, agent, files) : undefined;
    if (sandbox) await this.prepareFolder(sandbox, agent, started.metadata, false);
    const live = await this.openHarness(id, agent, started.metadata, storage, sandbox, undefined);
    if (!allowed.ok) {
      await this.record(live, { type: "case.waiting", reason: "not_allowed", detail: allowed.reason });
      await this.release(live);
      return this.getCase(id);
    }
    await this.record(live, { type: "case.resumed" });
    live.harness.resume();
    live.driving = this.drive(live);
    return this.getCase(id);
  }

  /** Follow a case's events as they are written. Returns a function that stops following. */
  events(id: string, listener: (event: CaseEvent) => void): () => void {
    let set = this.listeners.get(id);
    if (!set) this.listeners.set(id, (set = new Set()));
    set.add(listener);
    return () => set!.delete(listener);
  }

  /** Resolve once the case is no longer running: finished, failed, or waiting for a person. */
  async settled(id: string): Promise<CaseView> {
    const live = this.open.get(id);
    if (live?.driving) await live.driving;
    return this.getCase(id);
  }

  async getCase(id: string): Promise<CaseView> {
    const live = this.open.get(id);
    let storage: Storage | undefined;
    let harness = live?.harness;
    let conversation = live?.conversation;
    if (!harness) {
      storage = await this.plugs.storage.open(id);
      harness = await Harness.open(storage, { models: this.plugs.models, registry: createRegistry(), readOnly: true } as never, ctx);
      conversation = await harness.root(ctx);
    }
    try {
      const entries = await allEntries(conversation!);
      return buildView(id, entries);
    } finally {
      if (!live) await harness.close(ctx);
    }
  }

  /** Stop every open case's process work. Their records stay; `resume` picks them up. */
  async close(): Promise<void> {
    for (const live of [...this.open.values()]) {
      live.stopping = true;
      await this.release(live, { keepSandbox: true });
    }
  }

  // ---------------------------------------------------------------------------------------------

  private async openSandbox(id: string, agent: Agent, files: readonly CaseFile[]): Promise<Sandbox> {
    return this.plugs.sandbox.open({
      caseId: id,
      size: agent.sandbox?.size ?? "small",
      network: agent.sandbox?.network ?? "default",
      input: files,
    });
  }

  private async prepareFolder(sandbox: Sandbox, agent: Agent, metadata: Record<string, unknown>, fresh: boolean): Promise<void> {
    await sandbox.writeCaseFile("schema.json", schemaFile(agent));
    await sandbox.writeCaseFile("metadata.json", JSON.stringify(metadata, null, 2) + "\n");
    if (fresh) {
      await sandbox.writeCaseFile("status.json", JSON.stringify({ version: 0, problems: [] }, null, 2) + "\n");
      const w = await sandbox.env.writeFile(joinPath(sandbox.root, ANSWERS_FILE), initialAnswers(agent), ctx);
      if (!w.ok) throw w.error;
      const d = await sandbox.env.createDir(joinPath(sandbox.root, "output"), { recursive: true }, ctx);
      if (!d.ok) throw d.error;
    }
  }

  private async openHarness(
    id: string,
    agent: Agent,
    metadata: Record<string, unknown>,
    storage: Storage,
    sandbox: Sandbox | undefined,
    started: RecordedEvent | undefined,
  ): Promise<LiveCase> {
    const live = { id, agent, metadata, sandbox, lastEntry: 0, turns: 0, stopping: false } as LiveCase;
    const registry = createRegistry();
    registry.install(CodingTools);
    registry.install(await this.caseExtension(live));
    for (const ext of agent.extensions ?? []) registry.install(ext);
    const harness = await Harness.open(storage, { models: this.plugs.models, registry, env: () => sandbox?.env }, ctx);
    const [provider, ...rest] = agent.model.split("/");
    const conversation = await harness.root(ctx, {
      agent: {
        model: { provider: provider!, modelId: rest.join("/") },
        cwd: sandbox?.root,
        instructions: instructions(agent),
        maxTurns: agent.turnLimit?.turns ?? DEFAULT_TURN_LIMIT,
        ...(agent.compaction ? { compaction: agent.compaction } : {}),
      },
      init: started ? async (tx, conversationId) => void (await tx.appendEntry(EventEntry, conversationId, { data: started as RecordedEvent & Json })) : undefined,
    });
    Object.assign(live, { harness, conversation });
    this.open.set(id, live);
    const watch = await conversation.watch(ctx);
    let pumping = Promise.resolve();
    watch.start(async () => {
      pumping = pumping.then(() => this.pump(live)).catch(() => {});
      await pumping;
    });
    live.stopWatch = () => watch.stop();
    await this.pump(live);
    return live;
  }

  /** Read entries written since the last look and tell listeners. */
  private async pump(live: LiveCase): Promise<void> {
    const page = await live.conversation.entries({ minEntryId: (live.lastEntry + 1) as never, order: "ascending" }, 500, undefined, ctx);
    for (const entry of page.items) {
      live.lastEntry = Math.max(live.lastEntry, Number(entry.id));
      const event = toEvent(entry, () => ++live.turns);
      if (event) for (const l of this.listeners.get(live.id) ?? []) l(event);
    }
  }

  private async record(live: LiveCase, event: RecordedEvent): Promise<void> {
    await live.conversation.commit(async (tx) => void (await tx.appendEntry(EventEntry, live.conversation.id, { data: event as RecordedEvent & Json })), ctx);
    await this.pump(live);
  }

  private async caseExtension(live: LiveCase): Promise<Extension> {
    const agent = live.agent;
    const secrets = new Map<string, string>();
    for (const name of agent.secrets ?? []) {
      const value = await this.plugs.secrets.get(agent.name, name);
      if (value !== undefined) secrets.set(name, value);
    }
    const tools = [];
    for (const [name, def] of Object.entries(agent.tools ?? {})) {
      const parameters = obj(Object.fromEntries(Object.entries(def.input as Record<string, { schema: Schema }>).map(([k, f]) => [k, f.schema])));
      tools.push(
        defineTool({
          name,
          description: def.description,
          parameters,
          execute: async (args: unknown, _api, context) => {
            const toolCtx: ToolContext = {
              caseId: live.id,
              metadata: live.metadata,
              signal: context.abortSignal ?? new AbortController().signal,
              secret: (secretName) => {
                if (!(agent.secrets ?? []).includes(secretName)) throw new Error(`Secret "${secretName}" isn't named in the agent's secrets`);
                const value = secrets.get(secretName);
                if (value === undefined) throw new Error(`Secret "${secretName}" has no value`);
                return value;
              },
            };
            const result = await def.run(args as never, toolCtx);
            const text = typeof result === "string" ? result : JSON.stringify(result ?? null, null, 2);
            return { output: [{ type: "text" as const, text }] };
          },
        }),
      );
    }
    const validate = defineTool({
      name: "validate",
      description: `Check ${ANSWERS_FILE} against the schema and the agent's checks, and save it as a new version. Call it after every change to the answers.`,
      parameters: obj({}),
      execute: async (_args, api, context) => {
        if (!live.sandbox || !api.env) throw new Error("No sandbox");
        const result = await checkAnswers(agent, live.metadata, api.env, live.sandbox.root, context);
        if (result.kind === "crashed") {
          throw new Error("The agent's checks crashed. This is a bug in the agent's code, not in your answers; a developer has to fix it.");
        }
        const version = await this.saveVersion(live, result, "agent", (tx) => api.commit(tx, context));
        const empty = Object.keys(agent.answers).filter((n) => result.answers[n] === null || result.answers[n] === undefined);
        const lines = [`Saved as version ${version}.`];
        if (result.problems.length > 0) lines.push(`Problems:\n${formatProblems(result.problems)}`);
        if (empty.length > 0) lines.push(`Still empty: ${empty.join(", ")}`);
        if (result.problems.length === 0 && empty.length === 0) lines.push("Every field is filled and every check passes.");
        return { output: [{ type: "text" as const, text: lines.join("\n") }] };
      },
    });
    return defineExtension({ name: "preprocess", tools: [...tools, validate] });
  }

  private async saveVersion(
    live: LiveCase,
    result: Extract<CheckResult, { kind: "checked" }>,
    by: "agent",
    commit: (change: (tx: import("@earendil-works/pi-durable").Tx) => Promise<number>) => Promise<number>,
  ): Promise<number> {
    const version = await commit(async (tx) => {
      const doc = await tx.doc(AnswersDoc, live.conversation.id);
      doc.version += 1;
      doc.answers = result.answers as Record<string, Json>;
      doc.problems = [...result.problems];
      await tx.appendEntry(EventEntry, live.conversation.id, {
        data: { type: "answers.validated", version: doc.version, answers: result.answers as Record<string, Json>, problems: [...result.problems], by } as RecordedEvent & Json,
      });
      return doc.version;
    });
    await live.sandbox?.writeCaseFile("status.json", JSON.stringify({ version, problems: result.problems }, null, 2) + "\n");
    return version;
  }

  /** After each run: wait for the agent to stop, then decide what the case does next. */
  private async drive(live: LiveCase): Promise<void> {
    try {
      for (;;) {
        await live.conversation.waitForIdle(ctx);
        if (live.stopping) return;
        const state = await live.harness.snapshot(LiveDoc, live.conversation.id, ctx);
        const failure = state?.runFailure;
        if (failure) {
          if (failure.reason === "turn_limit") {
            await this.record(live, { type: "case.waiting", reason: "turn_limit", detail: `Reached the turn limit of ${live.agent.turnLimit?.turns ?? DEFAULT_TURN_LIMIT}` });
          } else {
            await this.record(live, { type: "case.waiting", reason: "error", detail: `${failure.reason}${failure.detail ? `: ${failure.detail}` : ""}` });
          }
          return await this.release(live, { keepSandbox: true });
        }
        if (!live.sandbox) return;
        const result = await checkAnswers(live.agent, live.metadata, live.sandbox.env, live.sandbox.root, ctx);
        if (result.kind === "crashed") {
          await this.record(live, { type: "case.waiting", reason: "error", detail: `The agent's checks crashed:\n${result.error}` });
          return await this.release(live, { keepSandbox: true });
        }
        const current = await live.harness.snapshot(AnswersDoc, live.conversation.id, ctx);
        if (!current || JSON.stringify(current.answers) !== JSON.stringify(result.answers) || current.version === 0) {
          await this.saveVersion(live, result, "agent", (change) => live.conversation.commit(change, ctx));
        }
        if (!result.complete) {
          const nudged = (await this.getCase(live.id)).events.some((e) => e.type === "case.nudged");
          if (nudged) {
            await this.record(live, { type: "case.waiting", reason: "unfinished", detail: formatProblems(result.problems) || "Some fields are empty" });
            return await this.release(live, { keepSandbox: true });
          }
          const empty = Object.keys(live.agent.answers).filter((n) => result.answers[n] === null || result.answers[n] === undefined);
          const lines = [`${NUDGE_MARK} The case isn't finished yet.`];
          if (result.problems.length > 0) lines.push(`Problems:\n${formatProblems(result.problems)}`);
          if (empty.length > 0) lines.push(`Still empty: ${empty.join(", ")}`);
          lines.push(`Fix ${ANSWERS_FILE}, call validate, then say you're done.`);
          await this.record(live, { type: "case.nudged" });
          await live.conversation.submit({ type: "input", content: lines.join("\n") }, ctx);
          continue;
        }
        await this.finish(live, result.answers);
        return;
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
    const walk = async (rel: string): Promise<void> => {
      const listed = await sandbox.env.listDir(joinPath(sandbox.root, rel), ctx);
      if (!listed.ok) return;
      for (const info of listed.value) {
        const child = `${rel}/${info.name}`;
        if (info.kind === "directory") await walk(child);
        else if (info.kind === "file") {
          const data = await sandbox.env.readBinaryFile(joinPath(sandbox.root, child), ctx);
          if (data.ok) {
            await this.plugs.files.put(live.id, child, data.value);
            outputs.push(child);
          }
        }
      }
    };
    await walk("output");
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

export function createCore(options: CoreOptions): Core {
  return new Core(options);
}

const NUDGE_MARK = "[preprocess]";


function instructions(agent: Agent): string {
  const fields = describeFields(agent.answers);
  return [
    "You work on one case. Your working folder is the case folder:",
    "- input/ holds the case's files. They are read-only.",
    "- case/schema.json describes the answer fields; case/metadata.json holds the case's metadata; case/status.json shows the last validation. These are read-only.",
    `- ${ANSWERS_FILE} is where you write your answers, as one JSON object with exactly these fields: ${Object.entries(fields)
      .map(([n, f]) => `${n} (${f.kind}${f.item ? ` of ${f.item}` : ""}${f.description ? `: ${f.description}` : ""})`)
      .join("; ")}.`,
    "- output/ is for files you make. A file field holds a path such as output/report.pdf.",
    `After every change to ${ANSWERS_FILE}, call validate and fix what it reports. When every field is filled and validate passes, say you're done in one short message.`,
    "",
    agent.instructions,
  ].join("\n");
}

function kickoff(agent: Agent, metadata: Record<string, unknown>, files: readonly CaseFile[]): string {
  const lines = ["A new case."];
  lines.push(Object.keys(metadata).length > 0 ? `Metadata: ${JSON.stringify(metadata)}` : "No metadata.");
  lines.push(files.length > 0 ? `Files: ${files.map((f) => `input/${f.name}`).join(", ")}` : "No files.");
  lines.push(`Work through it and fill in ${ANSWERS_FILE}.`);
  void agent;
  return lines.join("\n");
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
  let outputs: string[] = [];
  for (const e of events) {
    if (e.type === "case.waiting") (status = "waiting"), (waiting = e.detail ? { reason: e.reason, detail: e.detail } : { reason: e.reason });
    if (e.type === "case.resumed") (status = "running"), (waiting = undefined);
    if (e.type === "case.failed") (status = "failed"), (failure = e.detail ? { reason: e.reason, detail: e.detail } : { reason: e.reason });
    if (e.type === "case.finished") (status = "finished"), (waiting = undefined), (outputs = e.outputs);
    if (e.type === "answers.validated") (answers = e.answers), (answersVersion = e.version);
  }
  return { id, agent: started.agent, status, ...(waiting ? { waiting } : {}), ...(failure ? { failure } : {}), answers, answersVersion, outputs, events };
}

function newCaseId(): string {
  const time = Date.now().toString(36).padStart(9, "0");
  const random = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => (b % 36).toString(36)).join("");
  return `c_${time}${random}`;
}
