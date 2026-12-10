import { describe, expect, it } from "vitest";
import { automatic, configPeople, createCore, defineAgent, schema } from "../src/index.ts";
import { say, setup, writeAnswers } from "./helpers.ts";

const agent = defineAgent({ name: "tm", model: "faux/m", instructions: "Work.", answers: schema.group({ total: schema.number() }), completion: () => automatic() });

describe("team chat", () => {
  it("keeps the people's chat apart from the agent, across attempts and after finishing, and notifies tags", async () => {
    const { faux, plugs } = setup();
    const told: unknown[] = [];
    const people = configPeople({ agents: { tm: { operators: ["sam", "kim"] } } });
    const core = createCore({ agents: [agent], plugs: { ...plugs, people, notify: { notify: async (n) => void told.push(n) } } });
    faux.setResponses([say("Thinking."), say("Still thinking.")]);
    const { id } = await core.startCase({ agent: "tm", by: { id: "sam" } });
    await core.settled(id);
    await core.postTeamMessage(id, { by: { id: "sam" }, text: "@kim can you look?", mentions: [{ kind: "person", id: "kim" }] });
    expect(told).toMatchObject([{ caseId: id, to: { kind: "person", id: "kim" }, by: { id: "sam" }, chat: "team" }]);
    await expect(core.postTeamMessage(id, { by: { id: "eve" }, text: "hi" })).rejects.toThrow(/can't work/);

    faux.setResponses([writeAnswers({ total: 1 }), say("Done.")]);
    await core.runAgain(id, { by: { id: "sam" } });
    const view = await core.settled(id);
    expect(view.status).toBe("finished");
    expect(JSON.stringify(await core.entries(id))).not.toContain("can you look");

    await core.postTeamMessage(id, { by: { id: "kim" }, text: "Looks right." });
    expect((await core.teamChat(id, { by: { id: "sam" } })).map((m) => [m.by.id, m.text])).toEqual([
      ["sam", "@kim can you look?"],
      ["kim", "Looks right."],
    ]);
  });
});
