#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { createCore, type AgentDefinition, type CaseEvent, type CaseView } from "@preprocess/core";
import { localPlugs } from "@preprocess/core/node";

const HELP = `preprocess: run agents on your machine

  preprocess dev <agent.ts> [--file <path>]... [--meta key=value]... [--as <person>]
      Start a case and follow it to the end.
  preprocess resume <agent.ts> <case-id> [--as <person>]
      Pick up a case whose process stopped.
  preprocess show <case-id>
      Print a case's record.

Options:
  --sandbox gondolin|bare   gondolin (default) runs tools in a micro-VM; bare runs them on this machine, unisolated
  --dir <path>              where cases are kept (default .preprocess)
`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    file: { type: "string", multiple: true },
    meta: { type: "string", multiple: true },
    as: { type: "string" },
    sandbox: { type: "string" },
    dir: { type: "string" },
    help: { type: "boolean", short: "h" },
  },
});

const [command, ...args] = positionals;
if (values.help || !command) {
  process.stdout.write(HELP);
  process.exit(command ? 0 : 1);
}

const sandbox = (values.sandbox ?? "gondolin") as "gondolin" | "bare";
if (sandbox !== "gondolin" && sandbox !== "bare") fail(`--sandbox must be gondolin or bare`);
const plugs = localPlugs({ dir: values.dir, sandbox });
const person = { id: values.as ?? process.env.USER ?? "me" };

async function loadAgent(path: string | undefined): Promise<AgentDefinition<any, any>> {
  if (!path) fail("Name the agent file, for example examples/invoice-check/agent.ts");
  const mod = await import(pathToFileURL(resolve(path)).href);
  const agent = mod.default ?? mod.agent;
  if (!agent?.name) fail(`${path} must export an agent made with defineAgent as its default export`);
  return agent;
}

function fail(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

function short(value: unknown, max = 120): string {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

function print(event: CaseEvent): void {
  switch (event.type) {
    case "case.started":
      return console.log(`▸ case ${caseId} started (${event.agent}, sandbox: ${sandbox}, by ${event.by.id})`);
    case "case.resumed":
      return console.log(`▸ case resumed`);
    case "turn": {
      const calls = event.toolCalls.map((c) => `${c.name} ${short(c.arguments, 100)}`);
      const head = `▸ turn ${String(event.turn).padEnd(3)}`;
      if (calls.length > 0) for (const c of calls) console.log(`${head} ${c}`);
      if (event.text.trim()) console.log(`${head} “${short(event.text, 200)}”`);
      return;
    }
    case "tool.result":
      if (event.isError) return console.log(`    ✗ ${event.name}: ${short(event.text, 160)}`);
      if (event.name === "validate" || event.name === "lookup") return;
      return console.log(`    → ${short(event.text.split("\nanswers.json checked")[0]!, 160)}`);
    case "answers.validated": {
      const problems = Object.entries(event.statuses);
      return console.log(
        problems.length === 0
          ? `    answers version ${event.version}: no problems`
          : `    answers version ${event.version}: ${problems.map(([p, s]) => `${p}: ${s.state === "invalid" ? "" : `${s.state}: `}${s.message}`).join("; ")}`,
      );
    }
    case "lookup":
      return console.log(`    lookup ${event.field}: ${event.count} results in ${event.file}`);
    case "tool.produced":
      return;
    case "case.nudged":
      return console.log(`▸ not finished yet; the agent is asked once to finish`);
    case "case.waiting":
      return console.log(`⏸ case waits: ${event.reason}${event.detail ? `\n  ${event.detail.split("\n").join("\n  ")}` : ""}`);
    case "case.finished":
      return console.log(`✔ case finished`);
    case "case.failed":
      return console.log(`✗ case failed: ${event.reason}${event.detail ? ` (${event.detail})` : ""}`);
  }
}

function summary(view: CaseView): void {
  console.log("");
  console.log(`Case ${view.id}: ${view.status}${view.waiting ? ` (${view.waiting.reason})` : ""}`);
  if (Object.keys(view.answers).length > 0) {
    console.log(`Answers (version ${view.answersVersion}):`);
    for (const [k, v] of Object.entries(view.answers)) console.log(`  ${k}: ${short(v, 300)}`);
  }
  if (view.outputs.length > 0) console.log(`Files: ${view.outputs.join(", ")} (in ${resolve(values.dir ?? ".preprocess", "files", view.id)})`);
  console.log(`Record: ${resolve(values.dir ?? ".preprocess", "cases", `${view.id}.sqlite`)}`);
}

let caseId = "";

async function follow(core: ReturnType<typeof createCore>, id: string): Promise<void> {
  process.once("SIGINT", async () => {
    console.log(`\nStopping. The case is kept; pick it up with: preprocess resume <agent.ts> ${id}`);
    await core.close();
    process.exit(130);
  });
  summary(await core.settled(id));
}

if (command === "dev") {
  const agent = await loadAgent(args[0]);
  const core = createCore({ agents: [agent], plugs });
  const metadata: Record<string, unknown> = {};
  for (const pair of values.meta ?? []) {
    const at = pair.indexOf("=");
    if (at < 1) fail(`--meta takes key=value, got "${pair}"`);
    const raw = pair.slice(at + 1);
    let value: unknown = raw;
    const field = (agent.metadata ?? {})[pair.slice(0, at)] as { kind?: string } | undefined;
    if (field?.kind === "number") value = Number(raw);
    else if (field?.kind === "boolean") value = raw === "true";
    else if (field?.kind === "structured" || field?.kind === "list" || field?.kind === "group") value = JSON.parse(raw);
    metadata[pair.slice(0, at)] = value;
  }
  const files = await Promise.all((values.file ?? []).map(async (p) => ({ name: basename(p), data: new Uint8Array(await readFile(p)) })));
  const { id } = await core.startCase({ agent: agent.name, metadata, files, by: person });
  caseId = id;
  const before = (await core.getCase(id)).events;
  for (const e of before) print(e);
  let last = before.at(-1)?.entry ?? 0;
  core.events(id, (e) => {
    if (e.entry <= last) return;
    last = e.entry;
    print(e);
  });
  await follow(core, id);
} else if (command === "resume") {
  const agent = await loadAgent(args[0]);
  const id = args[1] ?? fail("Name the case to resume");
  caseId = id;
  const core = createCore({ agents: [agent], plugs });
  let last = 0;
  for (const e of (await core.getCase(id)).events) last = e.entry;
  core.events(id, (e) => {
    if (e.entry <= last) return;
    last = e.entry;
    print(e);
  });
  await core.resume(id);
  await follow(core, id);
} else if (command === "show") {
  const id = args[0] ?? fail("Name the case");
  caseId = id;
  const core = createCore({ agents: [], plugs });
  const view = await core.getCase(id);
  for (const e of view.events) print(e);
  summary(view);
} else {
  fail(`Unknown command "${command}"\n\n${HELP}`);
}
