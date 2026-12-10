import { describe, expect, it } from "vitest";
import { automatic, configPeople, createCore, defineAgent, manager, schema } from "../src/index.ts";
import { call, say, setup, writeAnswers } from "./helpers.ts";

function agent(approval: any) {
  return defineAgent({
    name: "mem",
    model: "faux/m",
    instructions: "Work.",
    answers: schema.group({ result: schema.text() }),
    completion: () => automatic(),
    memories: { approval },
  });
}

describe("memories", () => {
  it("proposes, waits for approval without holding the case, and gives approved ones to later cases", async () => {
    const { faux, plugs } = setup();
    const people = configPeople({ agents: { mem: { operators: ["olu", "sam"], managers: ["mia"] } } });
    const core = createCore({ agents: [agent(manager())], plugs: { ...plugs, people } });
    faux.setResponses([call("remember", { text: "Acme invoices are in EUR.", why: "Sam said so." }), writeAnswers({ result: "a" }), say("Done.")]);
    const a = await core.startCase({ agent: "mem", by: { id: "sam" } });
    const first = await core.settled(a.id);
    expect(first.status).toBe("finished");
    const [m] = await core.listMemories({ agent: "mem" });
    expect(m).toMatchObject({ status: "proposed", text: "Acme invoices are in EUR.", why: "Sam said so.", caseId: a.id });
    expect(first.events.some((e) => e.type === "memory.proposed")).toBe(true);

    await expect(core.decideMemory(m!.id, { by: { id: "olu" }, approve: true })).rejects.toThrow(/can't decide/);
    await core.decideMemory(m!.id, { by: { id: "mia" }, approve: true });

    faux.setResponses([call("read", { path: "case/memories.md" }), writeAnswers({ result: "b" }), say("Done.")]);
    const b = await core.startCase({ agent: "mem", by: { id: "sam" } });
    const second = await core.settled(b.id);
    const read = second.events.find((e) => e.type === "tool.result") as { text: string };
    expect(read.text).toContain("- Acme invoices are in EUR.");
    expect((second.events.find((e) => e.type === "case.started") as { memories: string[] }).memories).toEqual([m!.id]);
    const system = (await core.entries(b.id)).find((e) => e.kind === "pi.system");
    expect(JSON.stringify(system?.model)).toContain("case/memories.md holds what was learned on earlier cases");

    await expect(core.removeMemory(m!.id, { by: { id: "olu" } })).rejects.toThrow(/isn't a manager/);
    await core.removeMemory(m!.id, { by: { id: "mia" } });
    expect(await core.listMemories({ agent: "mem", status: "approved" })).toEqual([]);
  });

  it("approves automatically when the agent says so", async () => {
    const { faux, plugs } = setup();
    const core = createCore({ agents: [agent("automatic")], plugs });
    faux.setResponses([call("remember", { text: "Totals include tax.", why: "Seen on the invoice." }), writeAnswers({ result: "a" }), say("Done.")]);
    const a = await core.startCase({ agent: "mem", by: { id: "sam" } });
    await core.settled(a.id);
    expect(await core.listMemories({ agent: "mem" })).toMatchObject([{ status: "approved", decidedBy: "automatic" }]);
  });

  it("has no remember tool for an agent without memories", async () => {
    const { faux, plugs } = setup();
    const plain = defineAgent({ name: "plain", model: "faux/m", instructions: "Work.", answers: schema.group({ result: schema.text() }), completion: () => automatic() });
    const core = createCore({ agents: [plain], plugs });
    faux.setResponses([writeAnswers({ result: "a" }), say("Done.")]);
    const a = await core.startCase({ agent: "plain", by: { id: "sam" } });
    await core.settled(a.id);
    const system = (await core.entries(a.id)).find((e) => e.kind === "pi.system");
    expect(JSON.stringify(system?.model)).not.toContain('"remember"');
  });
});
