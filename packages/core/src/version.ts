import type { Agent } from "./agent.ts";

/**
 * A fingerprint of an agent's code, recorded when a case starts. A case resumes only on the same fingerprint.
 * It covers what the agent declares and the source of its functions; code those functions import is not covered,
 * so a host that knows its build (a commit, a deploy) passes it as `version` instead.
 */
export function fingerprint(agent: Agent): string {
  if (agent.version) return agent.version;
  const shape = {
    name: agent.name,
    model: agent.model,
    instructions: agent.instructions,
    answers: typeof agent.answers === "function" ? agent.answers.toString() : source(agent.answers),
    metadata: source(agent.metadata),
    completion: agent.completion?.toString() ?? null,
    tools: Object.fromEntries(Object.entries(agent.tools ?? {}).map(([n, t]) => [n, { d: t.description, i: source(t.input), r: t.run.toString() }])),
    turnLimit: agent.turnLimit ?? null,
    sandbox: agent.sandbox ? { ...agent.sandbox, image: agent.sandbox.image?.dockerfile ?? null } : null,
    secrets: agent.secrets ?? [],
    compaction: agent.compaction ?? null,
    extensions: (agent.extensions ?? []).map((e) => e.name),
  };
  return fnv1a(JSON.stringify(shape));
}

function fnv1a(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ c, 0x5bd1e995);
  }
  return `v${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

/** A JSON-safe copy of a value with functions replaced by their source. */
function source(value: unknown): unknown {
  if (typeof value === "function") return value.toString();
  if (Array.isArray(value)) return value.map(source);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, source(v)]));
  return value ?? null;
}
