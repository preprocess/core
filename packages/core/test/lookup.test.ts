import { describe, expect, it } from "vitest";
import { automatic, createCore, defineAgent, schema, tool } from "../src/index.ts";
import { call, say, setup, writeAnswers } from "./helpers.ts";

const CUSTOMERS = [
  { id: "C-1", name: "Acme", region: "north" },
  { id: "C-2", name: "Acme Two", region: "south" },
  { id: "C-3", name: "Globex", region: "north" },
];

function agent(searches: unknown[]) {
  return defineAgent({
    name: "lookups",
    model: "faux/m",
    instructions: "Work.",
    completion: () => automatic(),
    answers: schema.group({
      region: schema.choice(["north", "south"]),
      customer: schema.text({
        description: "The customer's id",
        lookup: {
          input: { name: schema.text() },
          run: async ({ name }, { answers }) => {
            searches.push({ name, region: answers.region });
            return CUSTOMERS.filter((c) => c.name.includes(name) && c.region === answers.region);
          },
          key: (c: (typeof CUSTOMERS)[number]) => c.id,
          file: ({ name }) => `customers-${name.toLowerCase()}`,
          hint: "One customer per line as JSON: id, name, region.",
        },
        validate: (c, { answers }) => c.region === answers.region || `${c.name} isn't in ${answers.region}`,
      }),
      ticket: schema.text({ validate: (id, { produced }) => produced("createTicket").some((t: { id: string }) => t.id === id) || "Use the id createTicket returned" }),
    }),
    tools: {
      createTicket: tool({ description: "Open a ticket", input: { title: schema.text() }, run: async ({ title }) => ({ id: "T-7", title }) }),
    },
  });
}

describe("lookups", () => {
  it("writes results to a read-only file, returns a receipt, and only accepts found values", async () => {
    const { faux, plugs } = setup();
    const searches: unknown[] = [];
    const core = createCore({ agents: [agent(searches)], plugs });
    faux.setResponses([
      call("lookup", { field: "customer", name: "Acme" }),
      writeAnswers({ region: "north", customer: null, ticket: null }),
      call("lookup", { field: "customer", name: "Acme" }),
      call("bash", { command: "cat results/customers-acme.jsonl; echo x >> results/customers-acme.jsonl; echo rc=$?" }),
      writeAnswers({ region: "north", customer: "C-9", ticket: "T-1" }),
      call("createTicket", { title: "Check Acme" }),
      writeAnswers({ region: "north", customer: "C-1", ticket: "T-7" }),
      say("Done."),
    ]);
    const { id } = await core.startCase({ agent: "lookups", by: { id: "chip" } });
    const view = await core.settled(id);
    const results = view.events.filter((e) => e.type === "tool.result") as { name: string; isError: boolean; text: string }[];

    expect(results[0]!.isError).toBe(true);
    expect(results[0]!.text).toMatch(/failed: needs a valid region first|failed: needs/);
    expect(results[2]!.text).toBe("ok: 1 result in results/customers-acme.jsonl. One customer per line as JSON: id, name, region.");
    expect(results[3]!.text).toContain('"id":"C-1"');
    expect(results[3]!.text).toMatch(/Permission denied|Read-only|rc=1/);
    expect(results[4]!.text).toContain('customer: "C-9" isn\'t among the values a lookup returned in this case');
    expect(results[4]!.text).toContain("ticket: Use the id createTicket returned");
    expect(results[6]!.text).toContain("customer: ok now");
    expect(results[6]!.text).toContain("ticket: ok now");
    expect(view.status).toBe("finished");
    expect(searches).toEqual([{ name: "Acme", region: null }, { name: "Acme", region: "north" }]);
  });
});

describe("parallel lookups", () => {
  it("keeps each lookup's results apart when the model runs several at once", async () => {
    const { faux, plugs } = setup();
    const { fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai/providers/faux");
    const core = createCore({ agents: [agent([])], plugs });
    faux.setResponses([
      writeAnswers({ region: "north", customer: null, ticket: null }),
      fauxAssistantMessage(
        [fauxToolCall("lookup", { field: "customer", name: "Acme" }), fauxToolCall("lookup", { field: "customer", name: "Globex" }), fauxToolCall("lookup", { field: "customer", name: "Two" })],
        { stopReason: "toolUse" },
      ),
      call("createTicket", { title: "x" }),
      writeAnswers({ region: "north", customer: "C-3", ticket: "T-7" }),
      say("Done."),
    ]);
    const { id } = await core.startCase({ agent: "lookups", by: { id: "chip" } });
    const view = await core.settled(id);
    const lookups = view.events.filter((e) => e.type === "lookup") as { ref: string; file: string }[];
    expect(new Set(lookups.map((l) => l.ref)).size).toBe(3);
    for (const l of lookups) JSON.parse(new TextDecoder().decode(await plugs.files.get(`${id}.1`, l.ref)));
    expect(view.status).toBe("finished");
    const reader = createCore({ agents: [agent([])], plugs });
    await reader.message(id, { by: { id: "chip" }, text: "x" }).catch((e) => {
      if (/JSON/.test(String(e))) throw e;
    });
  });
});
