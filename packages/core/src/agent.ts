import type { Extension } from "@earendil-works/pi-durable";
import { DEFAULT_ANSWERS, type Fields, type Node, type Values } from "./schema.ts";

/** What tool code gets besides its input. */
export interface ToolContext {
  readonly caseId: string;
  readonly metadata: Readonly<Record<string, unknown>>;
  /** A secret the agent names in `secrets`. Throws for any other name, or one with no value. */
  secret(name: string): string;
  readonly signal: AbortSignal;
}

/** Who may approve: anyone who can work the agent's cases, a Manager of the agent, or the members of a group. */
export type Approver = { readonly kind: "anyone" } | { readonly kind: "manager" } | { readonly kind: "group"; readonly name: string };
export const anyone = (): Approver => ({ kind: "anyone" });
export const manager = (): Approver => ({ kind: "manager" });
export const group = (name: string): Approver => ({ kind: "group", name });

export interface ToolDefinition<I extends Fields = Fields, O = unknown> {
  readonly description: string;
  readonly input: I;
  readonly run: (input: Values<I>, ctx: ToolContext) => O | Promise<O>;
  /** The shape of what `run` returns, as fields or one schema node. Code mode scripts see it as the call's type. */
  readonly output?: Fields | Node;
  /** Who must approve a call before it runs. A function decides per call; returning nothing means no approval. */
  readonly approval?: Approver | ((input: Values<I>, ctx: { answers: any; metadata: Readonly<Record<string, unknown>> }) => Approver | undefined | null);
}

/** A tool the agent can call. Its code runs in the host, outside the sandbox. */
export function tool<I extends Fields, O>(definition: ToolDefinition<I, O>): ToolDefinition<I, O> {
  return definition;
}

/** An Agent Skill: its folder's files by path, SKILL.md included. `@preprocess/core/node` reads one from disk with `skill()`. */
export interface Skill {
  readonly name: string;
  readonly files: Readonly<Record<string, string>>;
}

/** How a case finishes: on its own, or once someone the approver names signs off. */
export type Completion = { readonly kind: "automatic" } | { readonly kind: "signoff"; readonly approver: Approver };
export const automatic = (): Completion => ({ kind: "automatic" });
export const signOff = (approver: Approver): Completion => ({ kind: "signoff", approver });

/** A sandbox image: a Dockerfile's text, and the folder its COPY and ADD read from. */
export interface Image {
  readonly dockerfile: string;
  readonly context?: string;
}

/** CPUs and memory per sandbox size. The default size is small. */
export type SandboxSize = "tiny" | "small" | "medium" | "large";
export const SANDBOX_SIZES: Record<SandboxSize, { cpus: number; memoryGb: number }> = {
  tiny: { cpus: 1, memoryGb: 1 },
  small: { cpus: 2, memoryGb: 2 },
  medium: { cpus: 4, memoryGb: 4 },
  large: { cpus: 8, memoryGb: 8 },
};

/** "default" uses the sandbox plug's default host list. */
export type Network = "default" | "open" | "closed" | { readonly allow: readonly string[] };

export interface CompactionSettings {
  readonly reserveTokens?: number;
  readonly keepRecentTokens?: number;
  readonly backgroundTokens?: number;
}

type AnswersOf<M extends Fields> = Node<any, any> | ((input: { metadata: Values<M> }) => Node<any, any>);

export interface AgentDefinition<A extends AnswersOf<M> = AnswersOf<any>, M extends Fields = Fields> {
  readonly name: string;
  /** The build of this agent's code, such as a commit. Without it, the core fingerprints the definition. */
  readonly version?: string;
  /** `provider/model`, for example `anthropic/claude-sonnet-5-5` or `openrouter/meta/muse-ember`. */
  readonly model: string;
  readonly instructions: string;
  readonly metadata?: M;
  /** The answer's schema: a `schema.group`, or a function of the metadata that returns one. */
  readonly answers?: A;
  readonly tools?: Record<string, ToolDefinition<any, any>>;
  /**
   * Loads data every case needs before the agent's first turn. Each entry becomes a read-only file in case/data/: text
   * and bytes as they are, anything else as JSON. If it throws, the case doesn't start.
   */
  readonly prepare?: (input: { metadata: Values<M> }, ctx: ToolContext) => Record<string, unknown> | Promise<Record<string, unknown>>;
  /** Who finishes the case. Without one, anyone who can work the case signs off. */
  readonly completion?: (input: { answers: RuleOf<A>; metadata: Values<M> }) => Completion;
  /** Turns one run may take (default 50). With `continue`, a person can let a run go on by `adds` turns at a time; without it, a run that reaches the limit fails the case. */
  readonly turnLimit?: { readonly turns: number; readonly continue?: { readonly adds: number } };
  /** `image`: the sandbox's image, from a Dockerfile (read one with `dockerfile()` from `@preprocess/core/node`). */
  readonly sandbox?: { readonly size?: SandboxSize; readonly network?: Network; readonly image?: Image };
  readonly secrets?: readonly string[];
  readonly compaction?: CompactionSettings;
  /**
   * Memories: what the agent learns on one case and proposes keeping for later ones, through its `remember` tool. A
   * proposal waits for `approval` unless it is "automatic". Approved memories are in every case's `case/memories.md`.
   */
  readonly memories?: { readonly approval: "automatic" | Approver };
  /** Agent Skills (folders with a SKILL.md), placed read-only under skills/ in the sandbox. */
  readonly skills?: readonly Skill[];
  /** The agent's own pi-durable extensions. */
  readonly extensions?: readonly Extension[];
}

type RuleOf<A> = A extends Node<any, infer R> ? R : A extends (...args: any[]) => Node<any, infer R> ? R : unknown;

export type Agent = AgentDefinition<AnswersOf<Fields>, Fields> & { readonly answers: AnswersOf<Fields>; readonly metadata: Fields };

export function defineAgent<A extends AnswersOf<M> = typeof DEFAULT_ANSWERS, M extends Fields = {}>(definition: AgentDefinition<A, M>): AgentDefinition<A, M> {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(definition.name)) throw new Error(`Agent name "${definition.name}" must be lowercase letters, digits and dashes`);
  if (!definition.model.includes("/")) throw new Error(`Agent model "${definition.model}" must be provider/model`);
  for (const name of Object.keys(definition.tools ?? {})) {
    if (!/^[a-zA-Z][a-zA-Z0-9_]*$/.test(name)) throw new Error(`Tool name "${name}" must be letters, digits and underscores`);
    if (RESERVED_TOOLS.has(name)) throw new Error(`Tool name "${name}" is taken by a built-in tool`);
  }
  return definition;
}

export const RESERVED_TOOLS = new Set(["read", "write", "edit", "bash", "validate", "lookup", "call", "codemode", "remember", "override"]);

/** The agent with defaults filled in. */
export function normalize(definition: AgentDefinition<any, any>): Agent {
  return { ...definition, answers: definition.answers ?? DEFAULT_ANSWERS, metadata: definition.metadata ?? {} };
}

export type { Fields };
