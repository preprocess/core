import { describe, expect, it } from "vitest";
import { anyone, automatic, createCore, defineAgent, manager, schema, signOff } from "../src/index.ts";
import { call, say, setup, writeAnswers } from "./helpers.ts";

const agent = defineAgent({
  name: "ed",
  model: "faux/m",
  instructions: "Work.",
  answers: schema.group({ total: schema.number(), note: schema.text() }),
  completion: ({ answers }) => (answers.total > 100 ? signOff(manager()) : signOff(anyone())),
});

describe("people editing answers", () => {
  it("keeps a person's value, takes an override request, and applies it once accepted", async () => {
    const { faux, plugs } = setup();
    const core = createCore({ agents: [agent], plugs });
    faux.setResponses([writeAnswers({ total: 50, note: "a" }), say("Done.")]);
    const { id } = await core.startCase({ agent: "ed", by: { id: "sam" } });
    expect((await core.settled(id)).waiting?.reason).toBe("signoff");

    // An edit while waiting for sign-off asks the completion rule again; the case still waits.
    await core.editAnswers(id, { by: { id: "sam" }, values: { total: 150 } });
    let view = await core.getCase(id);
    expect(view.answers).toMatchObject({ total: 150, note: "a" });
    expect(view.edited).toEqual({ total: { by: "sam" } });
    expect(view.waiting?.detail).toContain("a Manager's approval");
    expect(view.waiting?.detail).toContain(`version ${view.answersVersion}`);

    // A message runs the agent; it writes over the person's value, which is put back, then asks to override.
    faux.setResponses([writeAnswers({ total: 60, note: "b" }), call("override", { path: "total", value: 60, reason: "The invoice says 60." }), say("Done."), say("Waiting on the override.")]);
    await core.message(id, { by: { id: "sam" }, text: "Check again." });
    view = await core.settled(id);
    const put = view.events.find((e) => e.type === "tool.result" && e.text.includes("so it was put back")) as { text: string } | undefined;
    expect(put?.text).toContain("total: sam set this to 150");
    expect(view.answers).toMatchObject({ total: 150, note: "b" });
    expect(view.overrides).toMatchObject([{ path: "total", value: 60, reason: "The invoice says 60." }]);
    // An open request holds the field: the case can't finish or ask for sign-off.
    expect(view.waiting?.reason).toBe("unfinished");
    expect(view.problems.total).toEqual({ state: "blocked", message: "waits for an answer to the agent's override request" });

    faux.setResponses([say("Done.")]);
    await core.answerOverride(view.overrides[0]!.id, { by: { id: "sam" }, accept: true });
    view = await core.settled(id);
    expect(view.answers).toMatchObject({ total: 60 });
    expect(view.edited).toEqual({});
    expect(view.overrides).toEqual([]);
    expect(view.waiting?.detail).toContain("anyone who works the case");
  });

  it("runs a case waiting for unfinished work again and tells the agent", async () => {
    const { faux, plugs } = setup();
    const core = createCore({ agents: [defineAgent({ ...agent, name: "ed2", completion: () => automatic() } as any)], plugs });
    faux.setResponses([writeAnswers({ total: 5, note: null }), say("Done."), say("Still done.")]);
    const { id } = await core.startCase({ agent: "ed2", by: { id: "sam" } });
    expect((await core.settled(id)).waiting?.reason).toBe("unfinished");
    faux.setResponses([say("Thanks, done.")]);
    await core.editAnswers(id, { by: { id: "sam" }, values: { note: "from sam" } });
    const view = await core.settled(id);
    expect(view.status).toBe("finished");
    const user = (await core.entries(id)).filter((e) => e.kind === "pi.user").at(-1);
    expect(JSON.stringify(user?.model)).toContain('sam set note to \\"from sam\\"');
  });

  it("refuses an override of the wrong type, and an invalid edit leaves sign-off for unfinished work", async () => {
    const { faux, plugs } = setup();
    const core = createCore({ agents: [agent], plugs });
    faux.setResponses([writeAnswers({ total: 50, note: "a" }), say("Done.")]);
    const { id } = await core.startCase({ agent: "ed", by: { id: "sam" } });
    await core.settled(id);
    await core.editAnswers(id, { by: { id: "sam" }, values: { total: 70 } });
    faux.setResponses([call("override", { path: "total", value: "60", reason: "r" }), say("Done.")]);
    await core.message(id, { by: { id: "sam" }, text: "Check." });
    let view = await core.settled(id);
    expect((view.events.find((e) => e.type === "tool.result" && e.name === "override") as { isError: boolean; text: string }).text).toContain("value must be a number");
    expect(view.overrides).toEqual([]);
    await core.editAnswers(id, { by: { id: "sam" }, values: { total: "lots" } });
    view = await core.getCase(id);
    expect(view.waiting?.reason).toBe("unfinished");
    await expect(core.signOff(id, { by: { id: "sam" }, answersVersion: view.answersVersion })).rejects.toThrow(/isn't waiting for sign-off/);
  });

  it("refuses an unknown field", async () => {
    const { faux, plugs } = setup();
    const core = createCore({ agents: [agent], plugs });
    faux.setResponses([writeAnswers({ total: 5, note: "a" }), say("Done.")]);
    const { id } = await core.startCase({ agent: "ed", by: { id: "sam" } });
    await core.settled(id);
    await expect(core.editAnswers(id, { by: { id: "sam" }, values: { nope: 1 } })).rejects.toThrow('No answer field "nope"');
  });
});
