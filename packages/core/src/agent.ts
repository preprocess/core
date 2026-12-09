import type { Extension } from "@earendil-works/pi-durable";
import { DEFAULT_ANSWERS, type Field, type Fields, type ValuesOf } from "./fields.ts";

/** A problem a check found, pointed at a field. */
export type Problem = {
  field?: string;
  problem: string;
};

/** What tool code gets besides its input. */
export interface ToolContext {
  readonly caseId: string;
  readonly metadata: Readonly<Record<string, unknown>>;
  /** A secret the agent names in `secrets`. Throws for any other name, or one with no value. */
  secret(name: string): string;
  readonly signal: AbortSignal;
}

export interface ToolDefinition<I extends Fields = Fields, O = unknown> {
  readonly description: string;
  readonly input: I;
  readonly run: (input: ValuesOf<I>, ctx: ToolContext) => O | Promise<O>;
}

/** A tool the agent can call. Its code runs in the host, outside the sandbox. */
export function tool<I extends Fields, O>(definition: ToolDefinition<I, O>): ToolDefinition<I, O> {
  return definition;
}

/** How a case finishes. Slice 1 has `automatic()` only; sign-off comes with slice 3. */
export type Completion = { readonly kind: "automatic" };
export const automatic = (): Completion => ({ kind: "automatic" });

/** Sandbox sizes, from Decisions: Tiny (1 CPU, 1 GB), Small (2, 2 GB, the default), Medium (4, 4 GB), Large (8, 8 GB). */
export type SandboxSize = "tiny" | "small" | "medium" | "large";
export const SANDBOX_SIZES: Record<SandboxSize, { cpus: number; memoryGb: number }> = {
  tiny: { cpus: 1, memoryGb: 1 },
  small: { cpus: 2, memoryGb: 2 },
  medium: { cpus: 4, memoryGb: 4 },
  large: { cpus: 8, memoryGb: 8 },
};

/** "default" is the sanity list of common safe hosts. */
export type Network = "default" | "open" | "closed" | { readonly allow: readonly string[] };

export interface CompactionSettings {
  readonly reserveTokens?: number;
  readonly keepRecentTokens?: number;
  readonly backgroundTokens?: number;
}

export interface AgentDefinition<A extends Fields = Fields, M extends Fields = Fields> {
  readonly name: string;
  /** The build of this agent's code, such as a commit. Without it, the core fingerprints the definition. */
  readonly version?: string;
  /** `provider/model`, for example `anthropic/claude-sonnet-5-5` or `openrouter/anthropic/claude-sonnet-5-5`. */
  readonly model: string;
  readonly instructions: string;
  readonly metadata?: M;
  readonly answers?: A;
  readonly checks?: (input: { answers: ValuesOf<A>; metadata: ValuesOf<M> }) => readonly Problem[] | Promise<readonly Problem[]>;
  readonly tools?: Record<string, ToolDefinition<any, any>>;
  readonly completion?: (input: { answers: ValuesOf<A>; metadata: ValuesOf<M> }) => Completion;
  /** Turns one run may take. Default 50. */
  readonly turnLimit?: { readonly turns: number };
  readonly sandbox?: { readonly size?: SandboxSize; readonly network?: Network };
  readonly secrets?: readonly string[];
  readonly compaction?: CompactionSettings;
  /** The agent's own pi-durable extensions. */
  readonly extensions?: readonly Extension[];
}

export type Agent = AgentDefinition<Fields, Fields> & { readonly answers: Fields; readonly metadata: Fields };

export function defineAgent<A extends Fields = typeof DEFAULT_ANSWERS, M extends Fields = {}>(definition: AgentDefinition<A, M>): AgentDefinition<A, M> {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(definition.name)) throw new Error(`Agent name "${definition.name}" must be lowercase letters, digits and dashes`);
  if (!definition.model.includes("/")) throw new Error(`Agent model "${definition.model}" must be provider/model`);
  for (const name of Object.keys(definition.tools ?? {})) {
    if (!/^[a-zA-Z][a-zA-Z0-9_]*$/.test(name)) throw new Error(`Tool name "${name}" must be letters, digits and underscores`);
    if (RESERVED_TOOLS.has(name)) throw new Error(`Tool name "${name}" is taken by a built-in tool`);
  }
  return definition;
}

export const RESERVED_TOOLS = new Set(["read", "write", "edit", "bash", "validate"]);

/** The agent with defaults filled in. */
export function normalize(definition: AgentDefinition<any, any>): Agent {
  return { ...definition, answers: definition.answers ?? DEFAULT_ANSWERS, metadata: definition.metadata ?? {} };
}

export type { Field, Fields };
