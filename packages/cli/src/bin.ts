#!/usr/bin/env node
import { existsSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import { createRequire } from "node:module";
import { createInterface } from "node:readline/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { configPeople, createCore, describeApprover, type AgentDefinition, type CaseEvent, type CaseView, type Config, type Recipient } from "@preprocess/core";
import { localPlugs } from "@preprocess/core/node";
import { createServer } from "@preprocess/server";
import { serveFetch } from "./http.ts";

const HELP = `preprocess: run agents on your machine

  preprocess dev <agent.ts> [--file <path>]... [--meta key=value]... [--as <person>]
      Start a case and follow it to the end.
  preprocess resume <agent.ts> <case-id> [--as <person>]
      Pick up a case: one whose process stopped, or one waiting for an approval, a sign-off, a continue or a message.
  preprocess again <agent.ts> <case-id> [--as <person>]
      Run a case again: an unfinished one gets a fresh attempt (<case-id>.2, ...); a finished one makes a new case.
  preprocess serve <agent.ts>... [--port <port>]
      Serve the API and the web app for these agents (default port 4400). Open it with ?as=<person>.
  preprocess list [--agent <name>] [--status <status>] [--waiting-on <person>] [--text <words>] [--meta key=value]... [--json]
      List cases, newest activity first.
  preprocess reindex
      Rebuild the case list from every case's record.
  preprocess show <case-id> [--full | --json]
      Print a case's record. --full prints everything the agent saw: prompts, messages, tool calls and full results.
      --json prints the case (status, answers, events) as JSON.
  preprocess edit <agent.ts> <case-id> <path>=<value>... [--as <person>]
      Set answers as a person (values are JSON, else text). The agent can't change them, only ask to override.
  preprocess override accept|decline <agent.ts> <override-id> [--as <person>]
      Answer the agent's request to override a person's answer.
  preprocess nudge <agent.ts> <case-id> <text>
      Tell the agent something as an outside system would. Runs a case waiting on time, a reply, a stop, an error or unfinished work.
  preprocess team <case-id> [message...] [--as <person>]
      Read the case's team chat, or post to it. The agent never sees it. Tag with @person, @group:<name>, @manager or @anyone.
  preprocess memories <agent.ts> [--status proposed|approved|refused|removed]
      List the agent's memories.
  preprocess memory approve|refuse|remove <agent.ts> <memory-id> [--as <person>]
      Decide a proposed memory, or remove an approved one.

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
    full: { type: "boolean" },
    json: { type: "boolean" },
    port: { type: "string" },
    agent: { type: "string" },
    status: { type: "string" },
    "waiting-on": { type: "string" },
    text: { type: "string" },
  },
});

const [command, ...args] = positionals;
if (values.help || !command) {
  process.stdout.write(HELP);
  process.exit(command ? 0 : 1);
}

const sandbox = (values.sandbox ?? "gondolin") as "gondolin" | "bare";
if (sandbox !== "gondolin" && sandbox !== "bare") fail(`--sandbox must be gondolin or bare`);
const plugs = {
  ...localPlugs({ dir: values.dir, sandbox }),
  // Locally, a tag is only printed.
  notify: {
    notify: async (n: { to: Recipient; by?: { id: string }; chat?: string }) => {
      if (n.by) console.log(`    tags ${n.to.kind === "person" ? n.to.id : n.to.kind === "group" ? `group ${n.to.name}` : n.to.kind} (${n.chat} chat)`);
    },
  },
};

/** preprocess.config.ts next to the agent file, else in the current folder. Without one, everyone may do everything. */
async function withConfig(agentPath: string | undefined) {
  const candidates = [agentPath ? join(dirname(resolve(agentPath)), "preprocess.config.ts") : "", resolve("preprocess.config.ts")].filter(Boolean);
  const found = candidates.find((p) => existsSync(p));
  if (!found) return plugs;
  const config = ((await import(pathToFileURL(found).href)).default ?? {}) as Config;
  return config.people ? { ...plugs, people: configPeople(config.people) } : plugs;
}
const person = { id: values.as ?? process.env.USER ?? "me" };

async function loadAgent(path: string | undefined): Promise<AgentDefinition<any, any>> {
  if (!path) fail("Name the agent file, for example examples/invoice-check/agent.ts");
  const mod = await import(pathToFileURL(resolve(path)).href);
  const agent = mod.default ?? mod.agent;
  if (!agent?.name) fail(`${path} must export an agent made with defineAgent as its default export`);
  return agent;
}

/** Tags in a message: @person, @group:<name>, @manager, @anyone. */
function mentionsIn(text: string): Recipient[] {
  const out: Recipient[] = [];
  for (const [, tag] of text.matchAll(/(?:^|\s)@([\w.:-]+)/g)) {
    if (tag === "manager" || tag === "anyone") out.push({ kind: tag });
    else if (tag!.startsWith("group:")) out.push({ kind: "group", name: tag!.slice(6) });
    else out.push({ kind: "person", id: tag! });
  }
  return out;
}

/** `path=value` pairs; a value is JSON when it parses, else text. */
function assignments(pairs: readonly string[]): Record<string, unknown> {
  if (pairs.length === 0) fail("Give at least one <path>=<value>");
  const out: Record<string, unknown> = {};
  for (const pair of pairs) {
    const at = pair.indexOf("=");
    if (at < 1) fail(`Expected <path>=<value>, got "${pair}"`);
    const raw = pair.slice(at + 1);
    let value: unknown = raw;
    try {
      value = JSON.parse(raw);
    } catch {}
    out[pair.slice(0, at)] = value;
  }
  return out;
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
      return console.log(`▸ case ${caseId} started (${event.agent}, sandbox: ${sandbox}, by ${event.by.id}${event.rerunOf ? `, running ${event.rerunOf} again` : ""})${event.prepared.length ? `\n    prepared case/data/: ${event.prepared.join(", ")}` : ""}${event.memories.length ? `\n    memories: ${event.memories.length}` : ""}`);
    case "attempt.replaced":
      return console.log(`▸ replaced by attempt ${event.next} (${event.by.id})`);
    case "wake.set":
      return console.log(`    wake-up set for ${new Date(event.at).toISOString()}: ${short(event.reason, 120)}`);
    case "case.woken":
      return console.log(`▸ woken: ${short(event.reason, 160)}`);
    case "case.poked":
      return console.log(`▸ outside system: ${short(event.text, 200)}`);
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
    case "approval.requested":
      return console.log(`⏸ ${event.tool} ${short(event.arguments, 100)} needs ${describeApprover(event.approver)}`);
    case "approval.answered":
      return console.log(`    ${event.approve ? "approved" : "refused"} by ${event.by.id}`);
    case "case.nudged":
      return console.log(`▸ not finished yet; the agent is asked once to finish`);
    case "signoff.requested":
      return console.log(`⏸ sign-off needed: ${describeApprover(event.approver)}, on answers version ${event.version}`);
    case "signoff":
      return console.log(`    signed off by ${event.by.id} (version ${event.version})`);
    case "person.called":
      return console.log(`▸ calls ${short(event.to, 60)}: ${short(event.message, 200)}`);
    case "memory.proposed":
      return console.log(`▸ remembers: ${short(event.text, 200)} (${event.id})`);
    case "answers.edited":
      return console.log(`▸ ${event.by.id} set ${Object.entries(event.values).map(([p, v]) => `${p} = ${short(v, 80)}`).join(", ")}`);
    case "override.requested":
      return console.log(`▸ asks to override ${event.path} with ${short(event.value, 80)}: ${short(event.reason, 160)} (${event.id})`);
    case "override.answered":
      return console.log(`    override ${event.accept ? "accepted" : "declined"} by ${event.by.id}`);
    case "person.message":
      return console.log(`▸ ${event.by.id}: ${short(event.text, 200)}`);
    case "case.continued":
      return console.log(`▸ ${event.by.id} let it continue`);
    case "run.stopped":
      return console.log(`▸ stopped by ${event.by.id}`);
    case "case.waiting":
      if (event.reason === "approval" || event.reason === "signoff") return;
      return console.log(`⏸ case waits: ${event.reason}${event.detail ? `\n  ${event.detail.split("\n").join("\n  ")}` : ""}`);
    case "case.finished":
      return console.log(`✔ case finished`);
    case "case.failed":
      return console.log(`✗ case failed: ${event.reason}${event.detail ? ` (${event.detail})` : ""}`);
  }
}

function printFull(entry: { id: unknown; kind: string; model?: readonly unknown[]; data?: unknown }): void {
  const rule = (title: string) => console.log(`\n──── #${entry.id} ${title} ${"─".repeat(Math.max(0, 60 - title.length))}`);
  const m = entry.model?.[0] as Record<string, any> | undefined;
  if (entry.kind === "preprocess.event") {
    rule(`event: ${(entry.data as { type: string }).type}`);
    return console.log(JSON.stringify(entry.data, null, 2));
  }
  if (entry.kind === "pi.system" && m) {
    rule("system prompt");
    for (const [key, text] of Object.entries(m.sections ?? {})) console.log(`[${key}]\n${text}`);
    for (const t of m.toolsAdded ?? []) console.log(`\n[tool ${t.name}] ${t.description}\nparameters: ${JSON.stringify(t.parameters)}`);
    for (const t of m.toolsRemoved ?? []) console.log(`[tool removed] ${typeof t === "string" ? t : t.name}`);
    return;
  }
  if (entry.kind === "pi.user" && m) {
    rule("user");
    return console.log(typeof m.content === "string" ? m.content : JSON.stringify(m.content, null, 2));
  }
  if (entry.kind === "pi.assistant" && m) {
    rule(`assistant (${m.model ?? ""}${m.usage ? `, ${m.usage.input ?? 0} in / ${m.usage.output ?? 0} out` : ""})`);
    for (const c of m.content ?? []) {
      if (c.type === "text") console.log(c.text);
      if (c.type === "thinking") console.log(`(thinking) ${c.thinking}`);
      if (c.type === "toolCall") console.log(`→ ${c.name} ${JSON.stringify(c.arguments, null, 2)}`);
    }
    return;
  }
  if (entry.kind === "pi.tool-result" && m) {
    rule(`tool result: ${m.toolName}${m.isError ? " (error)" : ""}`);
    for (const c of m.content ?? []) console.log(c.type === "text" ? c.text : `[${c.type}]`);
    return;
  }
  rule(entry.kind);
  console.log(JSON.stringify(entry.model ?? entry.data ?? null, null, 2));
}

function summary(view: CaseView, options: { answers?: boolean } = {}): void {
  console.log("");
  console.log(`Case ${view.id} (attempt ${view.attempt}): ${view.status}${view.waiting ? ` (${view.waiting.reason})` : ""}`);
  if (options.answers !== false && Object.keys(view.answers).length > 0) {
    console.log(`Answers (version ${view.answersVersion}):`);
    for (const [k, v] of Object.entries(view.answers)) console.log(`  ${k}: ${short(v, 300)}`);
  }
  if (view.outputs.length > 0) console.log(`Files: ${view.outputs.join(", ")}`);
  console.log(`Case folder: ${resolve(values.dir ?? ".preprocess", "files", view.attempt)}`);
  console.log(`Record: ${resolve(values.dir ?? ".preprocess", "cases", `${view.attempt}.sqlite`)}`);
}

let caseId = "";
let interrupted = false;

async function follow(core: ReturnType<typeof createCore>, id: string, agent: string): Promise<void> {
  process.once("SIGINT", async () => {
    interrupted = true;
    console.log(`\nStopping. The case is kept; pick it up with: preprocess resume <agent.ts> ${id}`);
    await core.close();
    process.exit(130);
  });
  let rl: ReturnType<typeof createInterface> | undefined;
  const lines: string[] = [];
  const waiting: ((line: string) => void)[] = [];
  const ask = async (question: string) => {
    process.stdout.write(question);
    if (!rl) {
      rl = createInterface({ input: process.stdin, terminal: false });
      rl.on("line", (line) => (waiting.length ? waiting.shift()!(line) : lines.push(line)));
      rl.on("close", () => waiting.splice(0).forEach((w) => w("")));
    }
    const line = lines.length ? lines.shift()! : await new Promise<string>((r) => waiting.push(r));
    return line.trim();
  };
  const yes = (r: string) => ["y", "yes"].includes(r.toLowerCase());
  const leave = async (why: string) => {
    console.log(`  ${why}`);
    await core.close();
    summary(await core.getCase(id));
  };
  for (;;) {
    const view = await core.settled(id);
    // Ctrl-C: the handler exits once the core is closed.
    if (interrupted) return new Promise<void>(() => {});
    if (view.waiting?.reason === "time") {
      console.log(`  Waiting until ${new Date(view.waiting.until!).toISOString()}. Ctrl-C leaves; preprocess resume picks it up later.`);
      while ((await core.getCase(id)).waiting?.reason === "time") await new Promise((r) => setTimeout(r, 1000));
      continue;
    }
    const override = view.overrides[0];
    if (override) {
      const accept = yes(await ask(`  Accept the override of ${override.path} with ${short(override.value, 80)}? [y/n] `));
      await core.answerOverride(override.id, { by: person, accept });
      continue;
    }
    const pending = view.approvals[0];
    if (pending) {
      if (!(await core.mayApprove(person, agent, pending.approver))) {
        return leave(`${person.id} can't answer this; it needs ${describeApprover(pending.approver)}. Pick it up as someone who can: preprocess resume <agent.ts> ${id} --as <person>`);
      }
      await core.answerApproval(pending.id, { by: person, approve: yes(await ask(`  Approve as ${person.id}? [y/n] `)) });
      continue;
    }
    if (view.waiting?.reason === "signoff") {
      const requested = view.events.findLast((e) => e.type === "signoff.requested") as Extract<CaseEvent, { type: "signoff.requested" }>;
      console.log(`\nAnswers (version ${view.answersVersion}):`);
      for (const [k, v] of Object.entries(view.answers)) console.log(`  ${k}: ${short(v, 300)}`);
      if (!(await core.mayApprove(person, agent, requested.approver))) {
        return leave(`${person.id} can't sign off; it needs ${describeApprover(requested.approver)}. Pick it up as someone who can: preprocess resume <agent.ts> ${id} --as <person>`);
      }
      if (yes(await ask(`  Sign off version ${view.answersVersion} as ${person.id}? [y/n] `))) {
        await core.signOff(id, { by: person, answersVersion: view.answersVersion });
        return summary(await core.getCase(id), { answers: false });
      }
    }
    if (view.waiting?.reason === "version_changed" && yes(await ask(`  The agent's code changed. Run the case again on the new code? [y/n] `))) {
      const again = await core.runAgain(id, { by: person });
      console.log(`▸ fresh attempt ${again.attempt}`);
      continue;
    }
    if (view.waiting?.reason === "turn_limit" && yes(await ask(`  Let it continue? [y/n] `))) {
      await core.continue(id, { by: person });
      continue;
    }
    if (view.status === "waiting" && ["signoff", "stopped", "unfinished", "error", "reply"].includes(view.waiting?.reason ?? "")) {
      const text = await ask(`  Message to the agent, /edit <path>=<value>, or /team <message> (empty to leave the case waiting): `);
      if (text.startsWith("/team ")) {
        await core.postTeamMessage(id, { by: person, text: text.slice(6), mentions: mentionsIn(text.slice(6)) });
        console.log(`    posted to the team chat`);
        continue;
      }
      if (text.startsWith("/edit ")) {
        try {
          await core.editAnswers(id, { by: person, values: assignments(text.slice(6).trim().split(/\s+(?=[\w.[\]]+=)/)) });
        } catch (error) {
          console.log(`  ${(error as Error).message}`);
        }
        continue;
      }
      if (text) {
        await core.message(id, { by: person, text, mentions: mentionsIn(text) });
        continue;
      }
    }
    return summary(view);
  }
}

if (command === "dev") {
  const agent = await loadAgent(args[0]);
  const core = createCore({ agents: [agent], plugs: await withConfig(args[0]) });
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
  await follow(core, id, agent.name);
  process.exit(0);
} else if (command === "resume") {
  const agent = await loadAgent(args[0]);
  const id = args[1] ?? fail("Name the case to resume");
  caseId = id;
  const core = createCore({ agents: [agent], plugs: await withConfig(args[0]) });
  let last = 0;
  for (const e of (await core.getCase(id)).events) last = e.entry;
  core.events(id, (e) => {
    if (e.entry <= last) return;
    last = e.entry;
    print(e);
  });
  await core.resume(id);
  await follow(core, id, agent.name);
  process.exit(0);
} else if (command === "again") {
  const agent = await loadAgent(args[0]);
  const core = createCore({ agents: [agent], plugs: await withConfig(args[0]) });
  let result: { id: string; attempt?: string };
  try {
    result = await core.runAgain(args[1] ?? fail("Name the case"), { by: person });
  } catch (error) {
    fail((error as Error).message);
  }
  caseId = result.id;
  console.log(result.attempt ? `▸ case ${result.id}: fresh attempt ${result.attempt}` : `▸ new case ${result.id}, running ${args[1]} again`);
  let last = 0;
  for (const e of (await core.getCase(result.id)).events) print((last = e.entry, e));
  core.events(result.id, (e) => {
    if (e.entry <= last) return;
    last = e.entry;
    print(e);
  });
  await follow(core, result.id, agent.name);
  process.exit(0);
} else if (command === "serve") {
  if (args.length === 0) fail("Name at least one agent file");
  const agents = await Promise.all(args.map(loadAgent));
  const core = createCore({ agents, plugs: await withConfig(args[0]) });
  const app = createServer({ core });
  // The web app's build, with every other path falling back to its index.html.
  const appDir = join(dirname(createRequire(import.meta.url).resolve("@preprocess/app/package.json")), "dist");
  if (!existsSync(join(appDir, "index.html"))) fail(`The web app isn't built (${appDir}); run pnpm build`);
  const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".woff2": "font/woff2", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".json": "application/json", ".mjs": "text/javascript; charset=utf-8" };
  app.get("*", async (c) => {
    const path = decodeURIComponent(new URL(c.req.url).pathname);
    const file = resolve(appDir, `.${path}`);
    const inside = file.startsWith(appDir + "/") && existsSync(file) && statSync(file).isFile();
    const target = inside ? file : join(appDir, "index.html");
    return c.body(new Uint8Array(await readFile(target)), 200, {
      "content-type": TYPES[extname(target)] ?? "application/octet-stream",
      "cache-control": inside && path.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache",
    });
  });
  for (const row of await core.listCases({ status: "running" }).catch(() => [])) await core.resume(row.id).catch(() => {});
  await core.wakeDue().catch(() => {});
  const port = Number(values.port ?? 4400);
  const server = await serveFetch((request) => app.fetch(request), port);
  console.log(`Serving ${agents.map((a) => a.name).join(", ")} at ${server.url}/?as=${person.id}`);
  process.once("SIGINT", async () => {
    server.close();
    await core.close();
    process.exit(130);
  });
} else if (command === "list") {
  const core = createCore({ agents: [], plugs });
  const metadata: Record<string, string | number | boolean> = {};
  for (const pair of values.meta ?? []) {
    const at = pair.indexOf("=");
    if (at < 1) fail(`--meta takes key=value, got "${pair}"`);
    const raw = pair.slice(at + 1);
    metadata[pair.slice(0, at)] = raw === "true" ? true : raw === "false" ? false : raw !== "" && !Number.isNaN(Number(raw)) ? Number(raw) : raw;
  }
  const rows = await core.listCases({
    ...(values.agent ? { agent: values.agent } : {}),
    ...(values.status ? { status: values.status } : {}),
    ...(values["waiting-on"] ? { waitingOn: { id: values["waiting-on"] } } : {}),
    ...(values.text ? { text: values.text } : {}),
    ...(Object.keys(metadata).length ? { metadata } : {}),
  });
  if (values.json) {
    console.log(JSON.stringify(rows, null, 2));
    process.exit(0);
  }
  if (rows.length === 0) console.log("No cases.");
  for (const r of rows) {
    const when = new Date(r.updatedAt).toISOString().slice(0, 16).replace("T", " ");
    console.log(`${r.id}  ${r.agent.padEnd(16)} ${(r.status + (r.waiting ? ` (${r.waiting.reason})` : "")).padEnd(22)} ${when}  by ${r.startedBy}  ${short(r.metadata, 60)}`);
  }
} else if (command === "edit") {
  const agent = await loadAgent(args[0]);
  const id = args[1] ?? fail("Name the case");
  const core = createCore({ agents: [agent], plugs: await withConfig(args[0]) });
  try {
    await core.editAnswers(id, { by: person, values: assignments(args.slice(2)) });
  } catch (error) {
    fail((error as Error).message);
  }
  caseId = id;
  const view = await core.getCase(id);
  console.log(`Saved. Answers version ${view.answersVersion}.`);
  for (const [p, s] of Object.entries(view.problems)) console.log(`  ${p}: ${s.message}`);
  if (view.status !== "running") {
    console.log(`Case ${id}: ${view.status}${view.waiting ? ` (${view.waiting.reason})` : ""}`);
    await core.close();
    process.exit(0);
  }
  let last = view.events.at(-1)?.entry ?? 0;
  core.events(id, (e) => {
    if (e.entry <= last) return;
    last = e.entry;
    print(e);
  });
  await follow(core, id, agent.name);
  process.exit(0);
} else if (command === "override") {
  const [action, path, id] = args;
  if (action !== "accept" && action !== "decline") fail("preprocess override accept|decline <agent.ts> <override-id>");
  const agent = await loadAgent(path);
  const core = createCore({ agents: [agent], plugs: await withConfig(path) });
  try {
    await core.answerOverride(id ?? fail("Name the override"), { by: person, accept: action === "accept" });
  } catch (error) {
    fail((error as Error).message);
  }
  console.log(`${action === "accept" ? "Accepted" : "Declined"} ${id}.`);
  await core.close();
} else if (command === "nudge") {
  const agent = await loadAgent(args[0]);
  const id = args[1] ?? fail("Name the case");
  const text = args.slice(2).join(" ") || fail("Give the text");
  const core = createCore({ agents: [agent], plugs: await withConfig(args[0]) });
  caseId = id;
  let last = 0;
  for (const e of (await core.getCase(id)).events) last = e.entry;
  core.events(id, (e) => {
    if (e.entry <= last) return;
    last = e.entry;
    print(e);
  });
  try {
    await core.nudge(id, { text });
  } catch (error) {
    fail((error as Error).message);
  }
  await follow(core, id, agent.name);
  process.exit(0);
} else if (command === "team") {
  const id = args[0] ?? fail("Name the case");
  const core = createCore({ agents: [], plugs: await withConfig(undefined) });
  const text = args.slice(1).join(" ");
  try {
    if (text) await core.postTeamMessage(id, { by: person, text, mentions: mentionsIn(text) });
    const chat = await core.teamChat(id, { by: person });
    if (chat.length === 0) console.log("No team messages.");
    for (const m of chat) console.log(`${new Date(m.at).toISOString().slice(0, 16).replace("T", " ")}  ${m.by.id}: ${m.text}`);
  } catch (error) {
    fail((error as Error).message);
  }
} else if (command === "memories") {
  const agent = await loadAgent(args[0]);
  const core = createCore({ agents: [agent], plugs });
  const status = values.status as "proposed" | "approved" | "refused" | "removed" | undefined;
  const rows = await core.listMemories({ agent: agent.name, ...(status ? { status } : {}) });
  if (rows.length === 0) console.log("No memories.");
  for (const m of rows) {
    console.log(`${m.id}  ${m.status.padEnd(8)} ${m.text}\n    why: ${short(m.why, 160)}${m.decidedBy ? `\n    ${m.status} by ${m.decidedBy}` : ""}`);
  }
} else if (command === "memory") {
  const [action, path, id] = args;
  if (!["approve", "refuse", "remove"].includes(action ?? "")) fail("preprocess memory approve|refuse|remove <agent.ts> <memory-id>");
  const agent = await loadAgent(path);
  const core = createCore({ agents: [agent], plugs: await withConfig(path) });
  const memoryId = id ?? fail("Name the memory");
  try {
    if (action === "remove") await core.removeMemory(memoryId, { by: person });
    else await core.decideMemory(memoryId, { by: person, approve: action === "approve" });
  } catch (error) {
    fail((error as Error).message);
  }
  console.log(`${action === "approve" ? "Approved" : action === "refuse" ? "Refused" : "Removed"} ${memoryId}.`);
} else if (command === "reindex") {
  const { indexed, skipped } = await createCore({ agents: [], plugs }).reindex();
  console.log(`Indexed ${indexed} cases.`);
  for (const s of skipped) console.log(`  skipped ${s.id}: ${s.error}`);
} else if (command === "show") {
  const id = args[0] ?? fail("Name the case");
  caseId = id;
  const core = createCore({ agents: [], plugs });
  if (values.json) {
    console.log(JSON.stringify(await core.getCase(id), null, 2));
    process.exit(0);
  }
  if (values.full) for (const entry of await core.entries(id)) printFull(entry);
  else for (const e of (await core.getCase(id)).events) print(e);
  summary(await core.getCase(id));
} else {
  fail(`Unknown command "${command}"\n\n${HELP}`);
}
