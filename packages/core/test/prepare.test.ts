import { describe, expect, it } from "vitest";
import { automatic, createCore, defineAgent, schema } from "../src/index.ts";
import { call, say, setup, writeAnswers } from "./helpers.ts";

function agent(prepare: any) {
  return defineAgent({
    name: "prep",
    model: "faux/m",
    instructions: "Work.",
    metadata: { customerId: schema.text() },
    answers: schema.group({ result: schema.text() }),
    completion: () => automatic(),
    secrets: ["CRM_TOKEN"],
    prepare,
  });
}

describe("prepare", () => {
  it("loads data into case/data before the first turn, read-only and recorded", async () => {
    const { faux, plugs } = setup();
    const core = createCore({ agents: [agent(async ({ metadata }: any, ctx: any) => ({ "contract.json": { customerId: metadata.customerId, discount: 0.1, token: ctx.secret("CRM_TOKEN").length }, "notes.txt": "VIP customer" }))], plugs: { ...plugs, secrets: { get: async () => "abc" } } });
    faux.setResponses([call("read", { path: "case/data/contract.json" }), call("write", { path: "case/data/notes.txt", content: "x" }), writeAnswers({ result: "ok" }), say("Done.")]);
    const { id } = await core.startCase({ agent: "prep", metadata: { customerId: "42" }, by: { id: "sam" } });
    const view = await core.settled(id);
    const results = view.events.filter((e) => e.type === "tool.result") as { name: string; isError: boolean; text: string }[];
    expect(results[0]!.text).toContain('"discount": 0.1');
    expect(results[0]!.text).toContain('"token": 3');
    expect(results[1]!.isError).toBe(true);
    const started = view.events.find((e) => e.type === "case.started") as { prepared: string[]; environment: string };
    expect(started.prepared).toEqual(["contract.json", "notes.txt"]);
    expect(started.environment).toBe("development");
    const system = (await core.entries(id)).find((e) => e.kind === "pi.system");
    expect(JSON.stringify(system?.model)).toContain("case/data/ holds data loaded for this case: contract.json, notes.txt");
    expect(view.status).toBe("finished");
  });

  it("doesn't start the case when prepare fails", async () => {
    const { plugs } = setup();
    const core = createCore({ agents: [agent(async () => { throw new Error("CRM down"); })], plugs });
    await expect(core.startCase({ agent: "prep", metadata: { customerId: "42" }, by: { id: "sam" } })).rejects.toThrow("The agent's prepare failed, so the case didn't start: CRM down");
    expect(await plugs.storage.list()).toEqual([]);
  });
});

describe("environment", () => {
  it("records the environment and filters the index by it", async () => {
    const { faux, plugs } = setup();
    const core = createCore({ agents: [agent(undefined)], plugs });
    faux.setResponses([writeAnswers({ result: "a" }), say("Done.")]);
    const a = await core.startCase({ agent: "prep", metadata: { customerId: "1" }, by: { id: "sam" }, environment: "production" });
    await core.settled(a.id);
    faux.setResponses([writeAnswers({ result: "b" }), say("Done.")]);
    const b = await core.startCase({ agent: "prep", metadata: { customerId: "2" }, by: { id: "sam" } });
    await core.settled(b.id);
    expect((await core.getCase(a.id)).environment).toBe("production");
    expect((await core.listCases({ environment: "production" })).map((r) => r.id)).toEqual([a.id]);
    expect((await core.listCases({ environment: "development" })).map((r) => r.id)).toEqual([b.id]);
    await expect(core.startCase({ agent: "prep", metadata: { customerId: "3" }, by: { id: "sam" }, environment: "Prod!" })).rejects.toThrow(/Environment/);
  });
});
