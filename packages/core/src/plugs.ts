import type { Models } from "@earendil-works/pi-ai/models";
import type { Storage } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { CodemodeSandboxBase } from "@earendil-works/pi-codemode/portable";
import type { Dialect } from "kysely";
import type { Image, Network, SandboxSize } from "./agent.ts";

/** The person acting, as identified by the host. The core does no sign-in. */
export interface Person {
  readonly id: string;
  readonly name?: string;
}

/** A case file: its name and bytes. */
export interface CaseFile {
  readonly name: string;
  readonly data: Uint8Array;
}

/** Where a case's record and run state are kept. One process may write a case at a time. */
export interface StoragePlug {
  open(caseId: string): Promise<Storage>;
  /** Case IDs that have a record, newest first. */
  list(): Promise<string[]>;
}

/** Where case files live, those that came in and those the agent made. */
export interface FilesPlug {
  put(caseId: string, path: string, data: Uint8Array): Promise<void>;
  get(caseId: string, path: string): Promise<Uint8Array | undefined>;
  list(caseId: string): Promise<string[]>;
}

/** Where a secret's value comes from. */
export interface SecretsPlug {
  get(agent: string, name: string): Promise<string | undefined>;
}

export interface SandboxSpec {
  readonly caseId: string;
  readonly size: SandboxSize;
  readonly network: Network;
  /** The case's files, placed read-only under `input/`. */
  readonly input: readonly CaseFile[];
  /** The agent's image. Without it, the plug's default. */
  readonly image?: Image;
}

/**
 * A case's machine. `root` is the case folder as the agent sees it: `input/`, `case/`, `results/` and `skills/`
 * (read-only to the agent), `answers.json`, and `output/`.
 */
export interface Sandbox {
  readonly root: string;
  /** How tools touch the machine: pi-durable's environment interface. */
  readonly env: ExecutionEnv;
  /** Write a file under `case/`, `results/` or `skills/`, which the agent can read but not change. */
  writeProtected(path: string, content: string | Uint8Array): Promise<void>;
  /** Stop the machine. Its files stay until `destroy`. */
  sleep(): Promise<void>;
  /** Delete the machine and its files. */
  destroy(): Promise<void>;
}

/** Makes sandboxes. `open` makes one, or comes back to the one a case already has after a restart. */
export interface SandboxPlug {
  readonly name: string;
  open(spec: SandboxSpec): Promise<Sandbox>;
}

/** Whether a case may run now. */
export interface ContinuePlug {
  check(caseId: string, agent: string): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }>;
}

/** Who can do what. The core asks; the host's own people and groups answer. */
export interface PeoplePlug {
  /** Whether the person can work this agent's cases (an Operator or above). */
  canWork(person: Person, agent: string): Promise<boolean>;
  isManager(person: Person, agent: string): Promise<boolean>;
  isMember(group: string, person: Person, agent: string): Promise<boolean>;
}

/** Who an agent can call. */
export type Recipient =
  | { readonly kind: "person"; readonly id: string }
  | { readonly kind: "group"; readonly name: string }
  | { readonly kind: "manager" }
  | { readonly kind: "anyone" };

/** Tells people the agent called them, or that a person tagged them in a chat (`by` and `chat` set). */
export interface NotifyPlug {
  notify(call: {
    readonly caseId: string;
    readonly agent: string;
    readonly to: Recipient;
    readonly message: string;
    readonly by?: Person;
    readonly chat?: "agent" | "team";
  }): Promise<void>;
}

export interface Plugs {
  readonly storage: StoragePlug;
  readonly files: FilesPlug;
  readonly secrets: SecretsPlug;
  readonly sandbox: SandboxPlug;
  /** pi-ai's model catalog with its providers set up. */
  readonly models: Models;
  readonly mayContinue?: ContinuePlug;
  /** Without it, every person may do everything. */
  readonly people?: PeoplePlug;
  /** Without it, calls are only recorded. */
  readonly notify?: NotifyPlug;
  /** Where code mode scripts run. Without it, there is no code mode. */
  readonly codemode?: CodemodeSandboxBase;
  /** The database for what spans cases and attempts (the case index, memories, team chats): a Kysely dialect for SQLite, Postgres or D1. */
  readonly sql?: Dialect;
}

export const ALWAYS_CONTINUE: ContinuePlug = { check: async () => ({ ok: true }) };

/** People and groups declared in code, as in preprocess.config.ts. */
export interface PeopleConfig {
  readonly agents?: Record<string, { readonly operators?: readonly string[]; readonly managers?: readonly string[] }>;
  readonly groups?: Record<string, readonly string[]>;
}

/** A people plug over a config. Managers can also work cases. */
export function configPeople(config: PeopleConfig): PeoplePlug {
  const managers = (agent: string) => config.agents?.[agent]?.managers ?? [];
  return {
    canWork: async (p, agent) => (config.agents?.[agent]?.operators ?? []).includes(p.id) || managers(agent).includes(p.id),
    isManager: async (p, agent) => managers(agent).includes(p.id),
    isMember: async (g, p) => (config.groups?.[g] ?? []).includes(p.id),
  };
}

export interface Config {
  readonly people?: PeopleConfig;
}

/** The shape of preprocess.config.ts. */
export function defineConfig(config: Config): Config {
  return config;
}
