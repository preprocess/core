import { describe, expect, it } from "vitest";
import { automatic, createCore, defineAgent, schema } from "../src/index.ts";
import { call, say, setup, writeAnswers } from "./helpers.ts";

const agent = defineAgent({ name: "wk", model: "faux/m", instructions: "Work.", answers: schema.group({ total: schema.number() }), completion: () => automatic() });
const until = async (check: () => Promise<boolean>) => {
  for (let i = 0; i < 100 && !(await check()); i++) await new Promise((r) => setTimeout(r, 50));
};

describe("wake-ups and nudges", () => {
  it("waits on time, then wakes the agent with its reason", async () => {
    const { faux, plugs } = setup();
    const core = createCore({ agents: [agent], plugs });
    const at = new Date(Date.now() + 300).toISOString();
    faux.setResponses([call("wake", { at, reason: "check the bank feed" }), say("Waiting."), writeAnswers({ total: 1 }), say("Done.")]);
    const { id } = await core.startCase({ agent: "wk", by: { id: "sam" } });
    let view = await core.settled(id);
    expect(view.waiting).toMatchObject({ reason: "time", until: Date.parse(at) });
    expect((await core.listCases({ status: "waiting" }))[0]?.waiting?.reason).toBe("time");
    await until(async () => (await core.getCase(id)).status === "finished");
    view = await core.getCase(id);
    expect(view.status).toBe("finished");
    const users = (await core.entries(id)).filter((e) => e.kind === "pi.user");
    expect(JSON.stringify(users.at(-1)?.model)).toContain("You set a wake-up: check the bank feed");
  });

  it("refuses a wake-up in the past", async () => {
    const { faux, plugs } = setup();
    const core = createCore({ agents: [agent], plugs });
    faux.setResponses([call("wake", { at: "2020-01-01T00:00:00Z", reason: "x" }), writeAnswers({ total: 1 }), say("Done.")]);
    const { id } = await core.startCase({ agent: "wk", by: { id: "sam" } });
    const view = await core.settled(id);
    expect((view.events.find((e) => e.type === "tool.result") as { isError: boolean; text: string }).text).toContain("has passed");
  });

  it("wakes due cases from the index after a restart", async () => {
    const { faux, plugs } = setup();
    let core = createCore({ agents: [agent], plugs });
    faux.setResponses([call("wake", { at: new Date(Date.now() + 200).toISOString(), reason: "later" }), say("Waiting.")]);
    const { id } = await core.startCase({ agent: "wk", by: { id: "sam" } });
    await core.settled(id);
    await core.close();
    await new Promise((r) => setTimeout(r, 300));
    core = createCore({ agents: [agent], plugs });
    faux.setResponses([writeAnswers({ total: 1 }), say("Done.")]);
    expect(await core.wakeDue()).toEqual([id]);
    expect((await core.settled(id)).status).toBe("finished");
  });

  it("a nudge runs a waiting case with the outside system's text", async () => {
    const { faux, plugs } = setup();
    const core = createCore({ agents: [agent], plugs });
    faux.setResponses([call("call", { to: "anyone", message: "Waiting for the bank." }), say("Waiting.")]);
    const { id } = await core.startCase({ agent: "wk", by: { id: "sam" } });
    expect((await core.settled(id)).waiting?.reason).toBe("reply");
    faux.setResponses([writeAnswers({ total: 7 }), say("Done.")]);
    await core.nudge(id, { text: "Bank feed: 7 received" });
    const view = await core.settled(id);
    expect(view.status).toBe("finished");
    expect(view.events.some((e) => e.type === "case.poked")).toBe(true);
  });
});
