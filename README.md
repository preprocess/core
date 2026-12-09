# Preprocess core

Write an agent in TypeScript, hand it a case, and let it work: in a sandbox, with your tools, filling in typed answers that your own checks validate. Every step is saved, so a case survives restarts and can wait as long as it needs to.

Apache 2.0. No account, no cloud. It runs on Node, and every part that depends on where it runs is a plug.

> Status: early. Slice 1 of 4 is here: one case, end to end. Approvals, sign-off and the rest are coming.

## Try it

You need Node 24, pnpm, and a model key (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY` or `OPENROUTER_API_KEY`).

```sh
pnpm install
pnpm build
pnpm preprocess dev examples/invoice-check/agent.ts --file examples/invoice-check/invoice.txt --meta customerId=42 --as you
```

Use another model with `PREPROCESS_MODEL`, for example `PREPROCESS_MODEL=openai/gpt-6.2-sol`.

The agent runs in a [Gondolin](https://github.com/earendil-works/gondolin) micro-VM. On an Apple silicon Mac or Linux with KVM that needs nothing beyond `pnpm install`; elsewhere install QEMU. To run tools straight on your machine instead, unisolated, add `--sandbox bare`.

Stop with Ctrl-C at any point and pick the case up again with `pnpm preprocess resume examples/invoice-check/agent.ts <case-id>`. Read any case's record with `pnpm preprocess show <case-id>`.

## Writing an agent

```ts
import { defineAgent, field, tool } from "@preprocess/core";

export default defineAgent({
  name: "invoice-check",
  model: "anthropic/claude-sonnet-5-5",
  instructions: "Check the invoice against the customer's contract.",
  metadata: { customerId: field.text() },
  answers: { summary: field.text(), total: field.number(), report: field.file() },
  checks: ({ answers }) => (answers.total < 0 ? [{ field: "total", problem: "Can't be negative" }] : []),
  tools: {
    lookupCustomer: tool({
      description: "Get a customer's contract terms",
      input: { id: field.text() },
      run: async ({ id }, ctx) => crm(ctx.secret("CRM_TOKEN")).get(id),
    }),
  },
  secrets: ["CRM_TOKEN"],
  sandbox: { size: "small", network: "default" },
});
```

The agent works in a case folder: `input/` holds the case's files (read-only), `answers.json` holds its answers, `output/` holds files it makes, and `case/` shows it the schema and the last validation. Its `validate` tool runs your schema and checks and saves each version. When it says it's done, the core checks once more; an unfinished case is nudged once, then waits for a person.

Field types: `text`, `number`, `file`, `list`, `formatted` (Markdown) and `structured` (any JSON).

## Running it in your own system

```ts
import { createCore } from "@preprocess/core";
import { localPlugs } from "@preprocess/core/node";

const core = createCore({ agents: [invoiceCheck], plugs: localPlugs() });
const { id } = await core.startCase({ agent: "invoice-check", metadata: { customerId: "42" }, files, by: { id: "chip" } });
core.events(id, (event) => console.log(event));
const result = await core.settled(id);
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

The main entry, `@preprocess/core`, has no Node-only imports and bundles for Cloudflare Workers; CI checks it. The Node defaults live in `@preprocess/core/node`.

Built on [pi-durable](https://github.com/earendil-works/pi).

## Development

```sh
pnpm build && pnpm typecheck && pnpm test && pnpm check:workers
```

Tests drive whole cases with pi-ai's scripted model, so they need no key. Set `SKIP_GONDOLIN=1` to skip the micro-VM test.
