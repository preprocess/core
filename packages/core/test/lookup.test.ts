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
    expect(results[4]!.text).toContain("customer: \"C-9\" wasn't found by a lookup in this case");
    expect(results[4]!.text).toContain("ticket: Use the id createTicket returned");
    expect(results[6]!.text).toContain("customer: ok now");
    expect(results[6]!.text).toContain("ticket: ok now");
    expect(view.status).toBe("finished");
    expect(searches).toEqual([{ name: "Acme", region: null }, { name: "Acme", region: "north" }]);
  });
});
