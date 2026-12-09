import type { Context } from "@earendil-works/chord/context";
import { compile } from "@earendil-works/pi-schema";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { Agent, Problem } from "./agent.ts";
import { describeFields, draftSchema } from "./fields.ts";

export const ANSWERS_FILE = "answers.json";

export type CheckResult =
  | { readonly kind: "checked"; readonly answers: Record<string, unknown>; readonly problems: Problem[]; readonly complete: boolean }
  | { readonly kind: "crashed"; readonly error: string };

/** The answers file a case starts with: every field empty. */
export function initialAnswers(agent: Agent): string {
  const empty: Record<string, null> = {};
  for (const name of Object.keys(agent.answers)) empty[name] = null;
  return JSON.stringify(empty, null, 2) + "\n";
}

export function schemaFile(agent: Agent): string {
  return JSON.stringify({ fields: describeFields(agent.answers), jsonSchema: draftSchema(agent.answers) }, null, 2) + "\n";
}

/**
 * Read the answers file and run the agent's schema and checks on it. The same move for the agent and,
 * later, for a person: a failing check is an answer; checks that crash are a failure of the agent's code.
 */
export async function checkAnswers(agent: Agent, metadata: Record<string, unknown>, env: ExecutionEnv, root: string, context: Context): Promise<CheckResult> {
  const path = joinPath(root, ANSWERS_FILE);
  const read = await env.readTextFile(path, context);
  if (!read.ok) return { kind: "checked", answers: {}, problems: [{ problem: `Can't read ${ANSWERS_FILE}: ${read.error.message}` }], complete: false };
  let answers: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(read.value);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { kind: "checked", answers: {}, problems: [{ problem: `${ANSWERS_FILE} must hold one JSON object` }], complete: false };
    }
    answers = parsed as Record<string, unknown>;
  } catch (error) {
    return { kind: "checked", answers: {}, problems: [{ problem: `${ANSWERS_FILE} is not valid JSON: ${(error as Error).message}` }], complete: false };
  }

  const problems: Problem[] = [];
  for (const e of compile(draftSchema(agent.answers)).errors(answers)) {
    const field = e.path.split("/")[1] || undefined;
    problems.push(field ? { field, problem: e.message } : { problem: e.message });
  }
  if (problems.length > 0) return { kind: "checked", answers, problems, complete: false };

  for (const [name, f] of Object.entries(agent.answers)) {
    const value = answers[name];
    if (value === null || value === undefined) continue;
    const paths = f.kind === "file" ? [value] : f.kind === "list" && f.item?.kind === "file" ? (value as unknown[]) : [];
    for (const p of paths) {
      const rel = String(p);
      if (rel.startsWith("/") || rel.split("/").includes("..")) {
        problems.push({ field: name, problem: `"${rel}" must be a path inside the case folder, such as output/report.pdf` });
        continue;
      }
      const exists = await env.exists(joinPath(root, rel), context);
      if (!exists.ok || !exists.value) problems.push({ field: name, problem: `File "${rel}" doesn't exist` });
    }
  }
  if (problems.length > 0) return { kind: "checked", answers, problems, complete: false };

  if (agent.checks) {
    try {
      for (const p of await agent.checks({ answers: answers as never, metadata: metadata as never })) problems.push(p);
    } catch (error) {
      return { kind: "crashed", error: (error as Error)?.stack ?? String(error) };
    }
  }
  const empty = Object.keys(agent.answers).filter((name) => answers[name] === null || answers[name] === undefined);
  return { kind: "checked", answers, problems, complete: problems.length === 0 && empty.length === 0 };
}

export function joinPath(root: string, rel: string): string {
  return root.endsWith("/") ? root + rel : `${root}/${rel}`;
}

export function formatProblems(problems: readonly Problem[]): string {
  return problems.map((p) => (p.field ? `- ${p.field}: ${p.problem}` : `- ${p.problem}`)).join("\n");
}
