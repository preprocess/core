import type { Models } from "@earendil-works/pi-ai/models";
import type { Storage } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { Network, SandboxSize } from "./agent.ts";

/** The person acting. The host has already signed them in; the core never does. */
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
}

/**
 * A case's machine. `root` is the case folder as the agent sees it:
 * `input/` (read-only), `case/` (read-only, written by the core), `answers.json`, and `output/`.
 */
export interface Sandbox {
  readonly root: string;
  /** How tools touch the machine: pi-durable's environment interface. */
  readonly env: ExecutionEnv;
  /** Write a file under `case/`, which the agent can read but not change. */
  writeCaseFile(name: string, content: string): Promise<void>;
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

/** Whether a case may run now. The platform plugs in credits and limits. */
export interface ContinuePlug {
  check(caseId: string, agent: string): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }>;
}

export interface Plugs {
  readonly storage: StoragePlug;
  readonly files: FilesPlug;
  readonly secrets: SecretsPlug;
  readonly sandbox: SandboxPlug;
  /** pi-ai's model catalog with its providers set up. */
  readonly models: Models;
  readonly mayContinue?: ContinuePlug;
}

export const ALWAYS_CONTINUE: ContinuePlug = { check: async () => ({ ok: true }) };
