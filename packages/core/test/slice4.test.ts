import { describe, expect, it } from "vitest";
import { automatic, configPeople, createCore, defineAgent, group, schema, tool } from "../src/index.ts";
import { skill } from "../src/node/index.ts";
import { call, say, setup, writeAnswers } from "./helpers.ts";

describe("calling people", () => {
  it("records the call, notifies, and refuses people who don't work the agent's cases", async () => {
    const { faux, plugs } = setup();
    const notified: unknown[] = [];
    const agent = defineAgent({ name: "caller", model: "faux/m", instructions: "Work.", completion: () => automatic(), answers: schema.group({ result: schema.text() }) });
    const people = configPeople({ agents: { caller: { operators: ["sam", "kim"] } } });
    const core = createCore({ agents: [agent], plugs: { ...plugs, people, notify: { notify: async (c) => void notified.push(c) } } });
    faux.setResponses([
      call("call", { to: "group:finance", message: "Which contract applies?" }),
      call("call", { to: "person:eve", message: "Hi" }),
      call("call", { to: "person:kim", message: "Can you check?" }),
      call("call", { to: "starter", message: "Need the PO number" }),
      writeAnswers({ result: "ok" }),
      say("Done."),
    ]);
    const { id } = await core.startCase({ agent: "caller", by: { id: "sam" } });
    const view = await core.settled(id);
    const results = view.events.filter((e) => e.type === "tool.result" && e.name === "call") as { isError: boolean; text: string }[];
    expect(results.map((r) => r.isError)).toEqual([false, true, false, false]);
    expect(results[0]!.text).toMatch(/^Called group finance. They've been notified./);
    expect(notified).toEqual([
      { caseId: id, agent: "caller", to: { kind: "group", name: "finance" }, message: "Which contract applies?" },
      { caseId: id, agent: "caller", to: { kind: "person", id: "kim" }, message: "Can you check?" },
      { caseId: id, agent: "caller", to: { kind: "person", id: "sam" }, message: "Need the PO number" },
    ]);
  });
});

describe("code mode", () => {
  it("lets scripts call tools, but not tools that can need approval", async () => {
    const { faux, plugs } = setup();
    const ran: string[] = [];
    const agent = defineAgent({
      name: "coder",
      model: "faux/m",
      instructions: "Work.",
      completion: () => automatic(),
      answers: schema.group({ result: schema.text() }),
      tools: {
        price: tool({ description: "Price of a sku", input: { sku: schema.text() }, output: { sku: schema.text(), price: schema.number() }, run: async ({ sku }) => (ran.push(sku), { sku, price: sku.length }) }),
        refund: tool({ description: "Refund", input: {}, approval: group("finance"), run: async () => "refunded" }),
      },
    });
    const core = createCore({ agents: [agent], plugs });
    faux.setResponses([
      call("codemode", { code: 'const out = []; for (const sku of ["a", "bb", "ccc"]) out.push(await tools.price({ sku })); console.log(JSON.stringify(out));' }),
      call("codemode", { code: "await tools.refund({});" }),
      writeAnswers({ result: "ok" }),
      say("Done."),
    ]);
    const { id } = await core.startCase({ agent: "coder", by: { id: "sam" } });
    const view = await core.settled(id);
    const results = view.events.filter((e) => e.type === "tool.result" && e.name === "codemode") as { isError: boolean; text: string }[];
    expect(ran).toEqual(["a", "bb", "ccc"]);
    const section = JSON.stringify((await core.entries(id)).find((e) => e.kind === "pi.system")?.model);
    expect(section).toContain("price: number");
    expect(section).not.toContain("### `call`");
    expect(section).not.toContain("### `validate`");
    expect(results[0]!.text).toContain('{"sku":"ccc","price":3}');
    expect(results[1]!.isError).toBe(true);
    expect(results[1]!.text).toContain("tools.refund does not exist");
    expect(view.status).toBe("finished");
  });
});

describe("skills", () => {
  it("puts skills read-only in the sandbox and lists them in the prompt", async () => {
    const { faux, plugs } = setup();
    const pricing = await skill(new URL("./fixtures/skills/pricing", import.meta.url));
    const agent = defineAgent({ name: "skilled", model: "faux/m", instructions: "Work.", completion: () => automatic(), answers: schema.group({ result: schema.text() }), skills: [pricing] });
    const core = createCore({ agents: [agent], plugs });
    faux.setResponses([
      call("read", { path: "skills/pricing/references/rates.md" }),
      call("write", { path: "skills/pricing/SKILL.md", content: "x" }),
      writeAnswers({ result: "ok" }),
      say("Done."),
    ]);
    const { id } = await core.startCase({ agent: "skilled", by: { id: "sam" } });
    const view = await core.settled(id);
    const results = view.events.filter((e) => e.type === "tool.result") as { name: string; isError: boolean; text: string }[];
    expect(results[0]!.text).toContain("widget: 12.00");
    expect(results[1]!.isError).toBe(true);
    const system = (await core.entries(id)).find((e) => e.kind === "pi.system");
    expect(JSON.stringify(system?.model)).toContain("skills/pricing/SKILL.md: Price lists and discount rules. Use when checking prices or discounts.");
  });
});
