import { defineEntry } from "@earendil-works/pi-durable";
import type { Approver } from "./agent.ts";
import type { Status } from "./validation.ts";

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

/** Events the core writes into a case's record, next to pi-durable's own transcript entries. */
export type RecordedEvent =
  | { type: "case.started"; agent: string; version: string; metadata: Record<string, Json>; files: string[]; prepared: string[]; memories: string[]; by: { id: string; name?: string }; rerunOf?: string }
  | { type: "answers.validated"; version: number; answers: Record<string, Json>; statuses: Record<string, Status>; found: Record<string, Json> }
  | { type: "lookup"; field: string; input: Record<string, Json>; file: string; count: number; ref: string }
  | { type: "tool.produced"; tool: string; value: Json }
  | { type: "approval.requested"; id: string; tool: string; arguments: Json; approver: Approver & Json }
  | { type: "approval.answered"; id: string; approve: boolean; by: { id: string; name?: string } }
  | { type: "signoff.requested"; version: number; approver: Approver & Json }
  | { type: "signoff"; version: number; by: { id: string; name?: string } }
  | { type: "person.called"; to: Json; message: string }
  | { type: "memory.proposed"; id: string; text: string }
  | { type: "answers.edited"; by: { id: string; name?: string }; values: Record<string, Json> }
  | { type: "override.requested"; id: string; path: string; value: Json; reason: string }
  | { type: "override.answered"; id: string; accept: boolean; by: { id: string; name?: string } }
  | { type: "person.message"; by: { id: string; name?: string }; text: string }
  | { type: "case.continued"; by: { id: string; name?: string } }
  | { type: "run.stopped"; by: { id: string; name?: string } }
  | { type: "case.waiting"; reason: WaitReason; detail?: string; until?: number }
  | { type: "wake.set"; at: number; reason: string }
  | { type: "case.woken"; reason: string }
  | { type: "case.poked"; text: string }
  | { type: "case.resumed" }
  | { type: "attempt.replaced"; by: { id: string; name?: string }; next: string }
  | { type: "case.nudged" }
  | { type: "case.finished"; answers: Record<string, Json>; outputs: string[] }
  | { type: "case.failed"; reason: string; detail?: string };

export type WaitReason = "turn_limit" | "unfinished" | "version_changed" | "error" | "not_allowed" | "approval" | "signoff" | "stopped" | "reply" | "provider" | "override" | "time";

/** Every event a host sees: the recorded ones, plus turns and tool calls read from the transcript. */
export type CaseEvent = (
  | RecordedEvent
  | { type: "turn"; turn: number; text: string; toolCalls: { name: string; arguments: unknown }[] }
  | { type: "tool.result"; name: string; isError: boolean; text: string }
) & { readonly entry: number };

export const EventEntry = defineEntry<RecordedEvent & Json>("preprocess.event");

export type { Json };
