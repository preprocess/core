import { describe, expect, it } from "vitest";
import { anyone, automatic, createCore, defineAgent, schema, tool } from "../src/index.ts";
import { call, say, setup, writeAnswers } from "./helpers.ts";

const agent = defineAgent({
  name: "ag",
  model: "faux/m",
  instructions: "Work.",
  metadata: { n: schema.text() },
  answers: schema.group({ total: schema.number() }),
  completion: () => automatic(),
  tools: { pay: tool({ description: "Pay", input: { amount: schema.number() }, approval: anyone(), run: async () => "paid" }) },
});

describe("run again", () => {
  it("gives an unfinished case a fresh attempt and cancels the old one's approval", async () => {
    const { faux, plugs } = setup();
    const core = createCore({ agents: [agent], plugs });
    faux.setResponses([call("pay", { amount: 5 })]);
    const { id } = await core.startCase({ agent: "ag", metadata: { n: "1" }, files: [{ name: "a.txt", data: new TextEncoder().encode("hi") }], by: { id: "sam" } });
    let view = await core.settled(id);
    expect(view.waiting?.reason).toBe("approval");
    expect(view.attempt).toBe(`${id}.1`);

    faux.setResponses([call("read", { path: "input/a.txt" }), writeAnswers({ total: 1 }), say("Done.")]);
    const again = await core.runAgain(id, { by: { id: "sam" } });
    expect(again).toEqual({ id, attempt: `${id}.2` });
    view = await core.settled(id);
    expect(view.attempt).toBe(`${id}.2`);
    expect(view.status).toBe("finished");
    expect((view.events.find((e) => e.type === "tool.result") as { text: string }).text).toContain("hi");

    const old = await core.getCase(`${id}.1`);
    expect(old.status).toBe("replaced");
    expect(old.approvals).toEqual([]);
    expect(old.events.at(-1)).toMatchObject({ type: "attempt.replaced", next: `${id}.2` });
    expect((await core.listCases()).map((r) => [r.id, r.status])).toEqual([[id, "finished"]]);
    await core.reindex();
    expect((await core.listCases()).map((r) => [r.id, r.status])).toEqual([[id, "finished"]]);
  });

  it("runs a finished case again as a new linked case", async () => {
    const { faux, plugs } = setup();
    const core = createCore({ agents: [agent], plugs });
    faux.setResponses([writeAnswers({ total: 1 }), say("Done.")]);
    const { id } = await core.startCase({ agent: "ag", metadata: { n: "1" }, by: { id: "sam" } });
    await core.settled(id);
    faux.setResponses([writeAnswers({ total: 2 }), say("Done.")]);
    const again = await core.runAgain(id, { by: { id: "sam" } });
    expect(again.id).not.toBe(id);
    const view = await core.settled(again.id);
    expect(view.status).toBe("finished");
    expect(view.events[0]).toMatchObject({ type: "case.started", rerunOf: id, metadata: { n: "1" } });
    expect((await core.getCase(id)).status).toBe("finished");
  });
});
