import { describe, expect, it } from "vitest";
import { automatic, configPeople, createCore, defineAgent, group, schema, signOff } from "../src/index.ts";
import { call, say, setup, writeAnswers } from "./helpers.ts";

const people = configPeople({ agents: { fin: { operators: ["sam", "chip"], managers: ["chip"] } }, groups: { finance: ["chip"] } });

function agent(extra: Record<string, unknown> = {}) {
  return defineAgent({
    name: "fin",
    model: "faux/m",
    instructions: "Work.",
    answers: schema.group({ total: schema.number() }),
    completion: ({ answers }) => (answers.total > 1000 ? signOff(group("finance")) : automatic()),
    ...extra,
  });
}

describe("finishing", () => {
  it("waits for sign-off by the right people on the current answers version, then finishes", async () => {
    const { faux, plugs } = setup();
    const core = createCore({ agents: [agent()], plugs: { ...plugs, people } });
    faux.setResponses([writeAnswers({ total: 5000 }), say("Done.")]);
    const { id } = await core.startCase({ agent: "fin", by: { id: "sam" } });
    const view = await core.settled(id);
    expect(view.status).toBe("waiting");
    expect(view.waiting?.reason).toBe("signoff");
    await expect(core.signOff(id, { by: { id: "sam" }, answersVersion: view.answersVersion })).rejects.toThrow(/can't sign/);
    await expect(core.signOff(id, { by: { id: "chip" }, answersVersion: view.answersVersion - 1 })).rejects.toThrow(/answers changed/);
    await core.signOff(id, { by: { id: "chip" }, answersVersion: view.answersVersion });
    const after = await core.getCase(id);
    expect(after.status).toBe("finished");
    expect(after.events.some((e) => e.type === "signoff" && e.by.id === "chip")).toBe(true);
  });

  it("finishes on its own when the rule says automatic", async () => {
    const { faux, plugs } = setup();
    const core = createCore({ agents: [agent()], plugs: { ...plugs, people } });
    faux.setResponses([writeAnswers({ total: 10 }), say("Done.")]);
    const { id } = await core.startCase({ agent: "fin", by: { id: "sam" } });
    expect((await core.settled(id)).status).toBe("finished");
  });

  it("asks anyone who works the case to sign off when there is no rule", async () => {
    const { faux, plugs } = setup();
    const core = createCore({ agents: [agent({ completion: undefined })], plugs: { ...plugs, people } });
    faux.setResponses([writeAnswers({ total: 10 }), say("Done.")]);
    const { id } = await core.startCase({ agent: "fin", by: { id: "sam" } });
    const view = await core.settled(id);
    expect(view.waiting?.detail).toMatch(/anyone who works the case/);
    await core.signOff(id, { by: { id: "sam" }, answersVersion: view.answersVersion });
    expect((await core.getCase(id)).status).toBe("finished");
  });

  it("waits at the turn limit when continuing is allowed, and continues for the added turns", async () => {
    const { faux, plugs } = setup();
    const core = createCore({ agents: [agent({ turnLimit: { turns: 1, continue: { adds: 3 } } })], plugs: { ...plugs, people } });
    faux.setResponses([call("validate", {}), call("validate", {}), writeAnswers({ total: 10 }), say("Done.")]);
    const { id } = await core.startCase({ agent: "fin", by: { id: "sam" } });
    let view = await core.settled(id);
    expect(view.waiting?.reason).toBe("turn_limit");
    await core.message(id, { by: { id: "sam" }, text: "The total is 10." });
    expect((await core.getCase(id)).waiting?.reason).toBe("turn_limit");
    await core.continue(id, { by: { id: "sam" } });
    view = await core.settled(id);
    expect(view.status).toBe("finished");
    const users = (await core.entries(id)).filter((e) => e.kind === "pi.user").map((e) => JSON.stringify(e.model));
    expect(users.at(-1)).toContain("let you continue for 3 more turns");
    expect(users.at(-1)).toContain("The total is 10.");
  });

  it("stops a run; a message picks the case up again", async () => {
    const { faux, plugs } = setup();
    const core = createCore({ agents: [agent()], plugs: { ...plugs, people } });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    faux.setResponses([
      async () => {
        await gate;
        return say("Thinking.");
      },
      writeAnswers({ total: 10 }),
      say("Done."),
    ]);
    const { id } = await core.startCase({ agent: "fin", by: { id: "sam" } });
    await new Promise((r) => setTimeout(r, 50));
    const stopping = core.stop(id, { by: { id: "sam" } });
    await new Promise((r) => setTimeout(r, 20));
    release();
    await stopping;
    let view = await core.getCase(id);
    expect(view.waiting).toEqual({ reason: "stopped", detail: "Stopped by sam" });
    await core.message(id, { by: { id: "sam" }, text: "Go on." });
    view = await core.settled(id);
    expect(view.status).toBe("finished");
  });
});
