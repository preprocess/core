# Preprocess core

Write an agent in TypeScript, hand it a case, and let it work: in a sandbox, with your tools, filling in typed answers that your own checks validate. Every step is saved, so a case survives restarts and can wait as long as it needs to.

Apache 2.0. No account, no cloud. It runs on Node, and every part that depends on where it runs is a plug.

## Try it

You need Node 24, pnpm, and a model key (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY` or `OPENROUTER_API_KEY`).

```sh
pnpm install
pnpm build
pnpm preprocess dev examples/invoice-check/agent.ts --file examples/invoice-check/samples/invoice.txt --meta customerId=42 --as you
```

Use another model with `PREPROCESS_MODEL`, for example `PREPROCESS_MODEL=openai/gpt-6.2-sol`.

The agent runs in a [Gondolin](https://github.com/earendil-works/gondolin) micro-VM (its commands and its file tools alike), which needs QEMU: `brew install qemu` on macOS, `apt install qemu-utils qemu-system` on Debian or Ubuntu. Without it a case refuses to start and says so. To run tools straight on your machine instead, unisolated, add `--sandbox bare`.

Stop with Ctrl-C at any point and pick the case up again with `pnpm preprocess resume examples/invoice-check/agent.ts <case-id>`. List cases with `pnpm preprocess list` (filters: `--status`, `--agent`, `--waiting-on <person>`, `--text`, `--meta key=value`). Read any case's record with `pnpm preprocess show <case-id>`; add `--full` to see everything the agent saw, or `--json` for scripts (`list --json` too). A case keeps its folder under `.preprocess/files/<case-id>.<attempt>`. If you change the agent while a case waits, `dev` and `resume` offer to run it again on the new code.

## Writing an agent

```ts
import { defineAgent, group, schema, tool } from "@preprocess/core";

export default defineAgent({
  name: "invoice-check",
  model: "anthropic/claude-sonnet-5-5",
  instructions: "Check the invoice against the customer's contract.",
  metadata: { customerId: schema.text() },
  answers: schema.group({
    contract: schema.text({
      lookup: {
        input: { customerId: schema.text() },
        run: async ({ customerId }, ctx) => crm(ctx.secret("CRM_TOKEN")).contracts(customerId),
        key: (c) => c.id,
        hint: "One contract per line as JSON: id, unitPrice, discount",
      },
    }),
    total: schema.number({ validate: (t, { answers }) => t >= 0 || "Can't be negative" }),
    decision: schema.choice(["approve", "dispute"]),
    note: schema.formatted().optional(),
    report: schema.file(),
  }, {
    checks: { noteOnDispute: ({ answers }) => answers.decision !== "dispute" || !!answers.note || "Explain the dispute" },
  }),
  tools: {
    openTicket: tool({ description: "Open a ticket", input: { title: schema.text() }, run: async ({ title }) => tickets.create(title) }),
    issueCredit: tool({
      description: "Issue a credit note",
      input: { amount: schema.number() },
      approval: ({ amount }) => (amount > 100 ? group("finance") : undefined),
      run: async ({ amount }) => billing.credit(amount),
    }),
  },
  secrets: ["CRM_TOKEN"],
  sandbox: { size: "small", network: "default" },
});
```

Fields: `group`, `list`, `text`, `number`, `boolean`, `date`, `file`, `formatted` (Markdown), `structured` (any JSON) and `choice`, each with `.optional()` and `.describe()`. `answers` can also be a function of the metadata.

- **`validate`** on any field returns `true`, a message, or a list of problems. It gets `answers`, `item` (its list item), `found` (what a lookup found for the value) and `produced(tool)` (what a tool returned in this case). Named `checks` on the root group cover rules across fields.
- **`lookup`** on a field is a search the agent can run through the built-in `lookup` tool. Results go to a file under `results/`; the agent gets back `ok: N results in <file>. <hint>` or `failed: <reason>`. By default, a lookup field only accepts values its lookup found (`strict: false` turns that off), and in rules its value is the found item.
- **Validation is progressive.** Every write to `answers.json` validates what changed and tells the agent about new problems. A rule that reads an invalid field is blocked until that field is fixed; rules re-run when what they read changes. Empty fields aren't problems until the agent says it's done.

- **`approval`** on a tool is `anyone()`, `manager()` or `group("name")`, or a function of the call's input and the answers that returns one or nothing. The call waits, with its exact arguments, until someone allowed approves or refuses it (`core.answerApproval`); a refused call doesn't run and the agent is told who refused. Waiting survives restarts. In `preprocess dev` the terminal asks.

- **`prepare`** loads data every case needs before the agent's first turn: `prepare: async ({ metadata }, ctx) => ({ "contract.json": await crm.contract(metadata.customerId) })`. Each entry becomes a read-only file in `case/data/` (text and bytes as they are, anything else as JSON). If it throws, the case doesn't start.
- **`memories`** let an agent keep what it learns: `memories: { approval: manager() }` (or `"automatic"`, `anyone()`, `group("name")`). The agent proposes one with the built-in `remember` tool; the case doesn't wait for the approval. Approved memories are written to read-only `case/memories.md` in every later case, and the case records which ones it got. Decide with `core.decideMemory`, remove with `core.removeMemory` (managers), list with `core.listMemories`; in the CLI, `preprocess memories <agent.ts>` and `preprocess memory approve|refuse|remove <agent.ts> <id>`. They live in the sql plug, so each deployment keeps its own.
- **`completion`** decides how a case finishes, from its answers: `automatic()`, or `signOff(anyone() | manager() | group("name"))`. Without one, anyone who works the case signs off. A sign-off names the answers version the person looked at and is refused if the answers changed since.
- **`turnLimit`** is `{ turns: 50 }` by default. Add `continue: { adds: 20 }` to let a person extend a run that reaches it; without that, the case fails at the limit.
- **People edit answers** with `core.editAnswers(id, { by, values: { total: 150 } })` (paths like `items[0].amount`). A person's value stands: if the agent writes over it, it's put back and the agent is told. The agent can ask to change it with the built-in `override` tool, giving a value and a reason. Until someone accepts or declines (`core.answerOverride`), that field and every rule that reads it are blocked and the case can't finish; the agent can work on what doesn't depend on it, then the case waits for the answer (the notify plug tells everyone who works the case). An edit runs the rules again. A running agent is told; a case waiting on a reply, a stop, an error or unfinished work runs again; a case waiting for sign-off asks `completion` again, so who signs off can change, and an edit alone never finishes it. In the CLI: `preprocess edit <agent.ts> <case-id> total=150`, `preprocess override accept|decline <agent.ts> <id>`, or `/edit total=150` at the `dev` prompt.
- **Run again** with `core.runAgain(id, { by })` (`preprocess again <agent.ts> <case-id>`). An unfinished case keeps its ID and gets a fresh attempt, `<case-id>.2` and so on: the old attempt's run, sandbox and pending approvals are cancelled, its record stays as history, and the new attempt starts from the same files and metadata, with clean answers, on the agent code loaded now. A finished case can't change, so it makes a new case whose start records `rerunOf`. Case IDs always mean the current attempt; `getCase("<case-id>.1")` reads an earlier one.
- **Team chat** is for the people on a case: `core.postTeamMessage(id, { by, text, mentions })` and `core.teamChat(id, { by })`. The agent never sees it. It spans attempts, stays open on a finished case and lives in the sql plug. `mentions` (people, groups, `manager`, `anyone`) on a team message or on `core.message` go to the notify plug. In the CLI: `preprocess team <case-id> [message]`, or `/team <message>` at the `dev` prompt; `@kim`, `@group:finance`, `@manager` and `@anyone` tag.
- **Wake-ups and nudges:** the agent's built-in `wake` tool sets a time (`minutes` from now, or `at`) and a reason; when its turn ends, the case waits on time and is woken with the reason. A running core wakes it on time; a host that can stop calls `core.wakeDue()` on its own schedule (it reads the case index) or `core.resume(id)`. `core.nudge(id, { text })` passes the agent a message from an outside system, such as a webhook: it runs a case waiting on time, a reply, a stop, an error or unfinished work. Neither resets the turn limit. In the CLI: `preprocess nudge <agent.ts> <case-id> <text>`; `dev` waits through a wake-up.
- **Custom images:** `sandbox: { image: await dockerfile(new URL("./Dockerfile", import.meta.url)) }` (`dockerfile` from `@preprocess/core/node`) runs the agent's sandbox from that Dockerfile; any base image works, private ones through `docker login`. The Gondolin sandbox builds it the first time a case needs it (`docker build`, then Gondolin turns the image into a VM), cached under `.preprocess/images/` by the Dockerfile's hash. It needs Docker, and on macOS `brew install e2fsprogs`. The bare sandbox refuses agents with an image.
- A host can `stop` a run, `message` the agent (which picks a stopped or waiting case up again), `continue` past the turn limit, `answerApproval` and `signOff`. `preprocess dev` asks for each in the terminal.

- **`call`** is a built-in tool: the agent calls `manager`, `anyone`, `group:<name>`, `starter` or `person:<id>` for anyone who works the agent's cases. The call is recorded and the notify plug tells them; they answer with a message.
- **Code mode:** the agent can write short scripts that call its tools (`tools.<name>(args)`), through pi's code mode. Scripts get the file tools and the agent's own tools, except ones that can need approval; the built-in case tools (`lookup`, `call`, `validate`, `wake`, `override`, `remember`) are for the agent only. A tool's `output` (fields or a schema node) types what scripts get back. The code mode plug says where scripts run.
- **`skills`** are Agent Skills folders (a `SKILL.md` and its files), placed read-only under `skills/` in the sandbox; the prompt lists each skill's name and description. `skill(new URL("./skills/x", import.meta.url))` from `@preprocess/core/node` reads one.

People and groups come from a people plug. The default reads `preprocess.config.ts` next to the agent (or in the current folder); without one, everyone may do everything:

```ts
import { defineConfig } from "@preprocess/core";
export default defineConfig({
  people: { agents: { "invoice-check": { operators: ["sam"], managers: ["chip"] } }, groups: { finance: ["chip"] } },
});
```

The agent works in a case folder: `input/` holds the case's files, `case/answers.d.ts` the answer's schema as a TypeScript interface, `case/status.json` the current problems, `results/` lookup results (all read-only), `answers.json` its answers and `output/` files it makes. When it says it's done, everything is validated again; an unfinished case is nudged once, then waits for a person.

## The server and live sync

`@preprocess/server` is the HTTP API over a core (Hono, so it runs on Node and on Workers): `createServer({ core })`. Cases are listed, started, read and acted on (`messages`, `stop`, `continue`, `signoff`, `approvals`, `edits`, `overrides`, `again`, `team`). Two streams keep a screen current:

- `GET /api/cases/:id/events?after=<attempt>:<entry>` sends every event after the cursor, then live ones, as server-sent events whose id is the next cursor. A reconnect resumes from it, so nothing is missed or repeated. Running the case again switches the stream to the new attempt.
- `GET /api/cases/changes` sends each case-list row as it's written.

`@preprocess/server/client` follows both and folds a case's events with `viewOf` from `@preprocess/core/view`, the same fold the server uses, so every tab shows the same state. Identity is a development one for now (`?as=<person>`); a host passes its own `identify`.

A case's stream also carries what isn't recorded: the answer the agent is writing (`partial`), and presence: who's on the case, the shared agent-chat draft (a Yjs document; `POST /presence` sends updates and the sender's cursor, `POST /send` sends the draft as the caller's message), team-chat typing and new team messages.

## The web app

`@preprocess/app` is a TanStack Router app on [Fluid Functionalism](https://www.fluidfunctionalism.com) components (Base UI, sharp, HugeIcons, system theme, accent `#10B981`). `pnpm preprocess serve examples/invoice-check/agent.ts` serves it with the API at http://localhost:4400/?as=chip; `pnpm --filter @preprocess/app dev` runs it with hot reload against a running `serve`.

It has a live case list ("Waiting on me", all cases, per agent), new cases, and a case page: the agent chat as it's written, approval and sign-off cards, answers with their problems, stop, continue and run again, a team chat with typing, and who's on the case. The agent chat's box is one draft everyone on the case edits together, with each other's cursors; whoever sends is the sender.

## Running it in your own system

```ts
import { createCore } from "@preprocess/core";
import { localPlugs } from "@preprocess/core/node";

const core = createCore({ agents: [invoiceCheck], plugs: localPlugs() });
const { id } = await core.startCase({ agent: "invoice-check", metadata: { customerId: "42" }, files, by: { id: "chip" } });
core.events(id, (event) => console.log(event));
const waiting = await core.listCases({ waitingOn: { id: "chip" } });   // the inbox: approvals, sign-offs and calls for chip
const view = await core.settled(id);   // finished, failed, or waiting for a person: an approval, a sign-off, a continue or a message
if (view.waiting?.reason === "signoff") await core.signOff(id, { by: { id: "chip" }, answersVersion: view.answersVersion });
```

`by` names the person acting. The core never signs anyone in; your host does, and passes the person on.

One process may run a case at a time. With one server that's automatic; with several, send each case to the same one.

## Plugs

| Plug | Default (`@preprocess/core/node`) |
| --- | --- |
| Storage: each case's record and run state | One SQLite file per case |
| Files: what came in and what the agent made | A local folder |
| Secrets | Environment variables |
| Sandbox | Gondolin micro-VM, or `bare` |
| Models | [pi-ai](https://github.com/earendil-works/pi) providers, keys from the environment |
| May it continue | Always |
| People and groups | `preprocess.config.ts` |
| SQL: the case index, for listing and searching cases | One SQLite file (`sqliteDatabase`); any Kysely dialect works, such as Postgres or D1 |
| Notify | None: calls are recorded, and `preprocess dev` prints them |
| Code mode | pi-codemode's `CodemodeSandbox`, a worker thread |

The main entry, `@preprocess/core`, has no Node-only imports and bundles for Cloudflare Workers; CI checks it. The Node defaults live in `@preprocess/core/node`.

Built on [pi-durable](https://github.com/earendil-works/pi).

## Development

```sh
pnpm build && pnpm typecheck && pnpm test && pnpm check:workers
```

Tests drive whole cases with pi-ai's scripted model, so they need no key. Set `SKIP_GONDOLIN=1` to skip the micro-VM test.
