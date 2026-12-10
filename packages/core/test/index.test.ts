import { describe, expect, it } from "vitest";
import { automatic, configPeople, createCore, defineAgent, group, schema, signOff, tool } from "../src/index.ts";
import { call, say, setup, writeAnswers } from "./helpers.ts";

const people = configPeople({ agents: { idx: { operators: ["sam", "chip", "dana"], managers: ["chip"] } }, groups: { finance: ["chip"] } });

const agent = defineAgent({
  name: "idx",
  model: "faux/m",
  instructions: "Work.",
  metadata: { region: schema.text(), priority: schema.number() },
  answers: schema.group({ result: schema.text() }),
  completion: ({ answers }) => (answers.result === "big" ? signOff(group("finance")) : automatic()),
  tools: { refund: tool({ description: "Refund", input: {}, approval: group("finance"), run: async () => "ok" }) },
});

describe("the case index", () => {
  it("lists cases with filters, metadata and text, and finds what waits on a person", async () => {
    const { faux, plugs } = setup();
    const core = createCore({ agents: [agent], plugs: { ...plugs, people } });
    faux.setResponses([writeAnswers({ result: "small one" }), say("Done.")]);
    const a = await core.startCase({ agent: "idx", metadata: { region: "north", priority: 1 }, by: { id: "sam" } });
    await core.settled(a.id);
    faux.setResponses([writeAnswers({ result: "big" }), say("Done.")]);
    const b = await core.startCase({ agent: "idx", metadata: { region: "south", priority: 2 }, by: { id: "sam" } });
    await core.settled(b.id);
    faux.setResponses([call("refund", {})]);
    const c = await core.startCase({ agent: "idx", metadata: { region: "south", priority: 3 }, by: { id: "dana" } });
    await core.settled(c.id);
    faux.setResponses([call("call", { to: "person:dana", message: "?" }), say("Waiting.")]);
    await expect(core.startCase({ agent: "idx", metadata: { region: "west", priority: 4 }, by: { id: "sam" } })).resolves.toBeDefined();

    const all = await core.listCases();
    expect(all.length).toBeGreaterThanOrEqual(3);
    expect((await core.listCases({ status: "finished" })).map((r) => r.id)).toEqual([a.id]);
    expect((await core.listCases({ metadata: { region: "south" } })).map((r) => r.id).sort()).toEqual([b.id, c.id].sort());
    expect((await core.listCases({ metadata: { priority: 2 } })).map((r) => r.id)).toEqual([b.id]);
    expect((await core.listCases({ metadata: { region: "south", priority: 3 } })).map((r) => r.id)).toEqual([c.id]);
    expect((await core.listCases({ text: "SMALL one" })).map((r) => r.id)).toEqual([a.id]);
    expect((await core.listCases({ startedBy: "dana" })).map((r) => r.id)).toEqual([c.id]);

    const chips = (await core.listCases({ waitingOn: { id: "chip" } })).map((r) => r.id).sort();
    expect(chips).toEqual([b.id, c.id].sort());
    expect(await core.listCases({ waitingOn: { id: "sam" } })).toEqual([]);
    const row = all.find((r) => r.id === b.id)!;
    expect(row.waiting?.reason).toBe("signoff");
    expect(row.metadata).toEqual({ region: "south", priority: 2 });
  });

  it("rebuilds from the records", async () => {
    const { faux, plugs } = setup();
    const core = createCore({ agents: [agent], plugs: { ...plugs, people } });
    faux.setResponses([writeAnswers({ result: "x" }), say("Done.")]);
    const { id } = await core.startCase({ agent: "idx", metadata: { region: "north", priority: 1 }, by: { id: "sam" } });
    await core.settled(id);
    const fresh = createCore({ agents: [agent], plugs: { ...plugs, people, sql: (await import("../src/node/index.ts")).sqliteDatabase(`${plugs.storage === undefined ? "" : ""}${(await import("node:os")).tmpdir()}/reindex-${Date.now()}.sqlite`) } });
    expect(await fresh.listCases()).toEqual([]);
    expect(await fresh.reindex()).toEqual({ indexed: 1, skipped: [] });
    expect((await fresh.listCases()).map((r) => r.id)).toEqual([id]);
  });
});

describe("metadata filters", () => {
  it("matches a number against metadata stored as text", async () => {
    const { faux, plugs } = setup();
    const textAgent = defineAgent({ name: "t", model: "faux/m", instructions: "W", completion: () => automatic(), metadata: { customerId: schema.text() }, answers: schema.group({ result: schema.text() }) });
    const core = createCore({ agents: [textAgent], plugs });
    faux.setResponses([writeAnswers({ result: "x" }), say("Done.")]);
    const { id } = await core.startCase({ agent: "t", metadata: { customerId: "42" }, by: { id: "sam" } });
    await core.settled(id);
    expect((await core.listCases({ metadata: { customerId: 42 } })).map((r) => r.id)).toEqual([id]);
  });
});
