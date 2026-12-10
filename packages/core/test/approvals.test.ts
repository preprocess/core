import { describe, expect, it } from "vitest";
import { automatic, configPeople, createCore, defineAgent, group, manager, schema, tool } from "../src/index.ts";
import { call, say, setup, writeAnswers } from "./helpers.ts";

function agent(credits: number[]) {
  return defineAgent({
    name: "credits",
    model: "faux/m",
    instructions: "Work.",
    completion: () => automatic(),
    answers: schema.group({ result: schema.text() }),
    tools: {
      issueCredit: tool({
        description: "Issue a credit note",
        input: { amount: schema.number() },
        approval: ({ amount }) => (amount > 100 ? group("finance") : undefined),
        run: async ({ amount }) => {
          credits.push(amount);
          return { id: `CN-${amount}` };
        },
      }),
      closeAccount: tool({ description: "Close the account", input: {}, approval: manager(), run: async () => "closed" }),
    },
  });
}

const people = configPeople({
  agents: { credits: { operators: ["sam", "chip"], managers: ["chip"] } },
  groups: { finance: ["chip"] },
});

describe("approvals", () => {
  it("waits for a group's approval, runs the call once approved, and skips approval when the rule says so", async () => {
    const { faux, plugs } = setup();
    const credits: number[] = [];
    const core = createCore({ agents: [agent(credits)], plugs: { ...plugs, people } });
    faux.setResponses([call("issueCredit", { amount: 50 }), call("issueCredit", { amount: 500 }), writeAnswers({ result: "done" }), say("Done.")]);
    const { id } = await core.startCase({ agent: "credits", by: { id: "sam" } });
    let view = await core.settled(id);
    expect(view.status).toBe("waiting");
    expect(view.waiting).toEqual({ reason: "approval", detail: "issueCredit needs approval from finance" });
    expect(view.approvals[0]!.arguments).toEqual({ amount: 500 });
    expect(credits).toEqual([50]);

    await expect(core.answerApproval(view.approvals[0]!.id, { by: { id: "sam" }, approve: true })).rejects.toThrow(/can't answer this approval/);
    await core.answerApproval(view.approvals[0]!.id, { by: { id: "chip" }, approve: true });
    view = await core.settled(id);
    expect(view.status).toBe("finished");
    expect(credits).toEqual([50, 500]);
    expect(view.events.some((e) => e.type === "approval.answered" && e.approve && e.by.id === "chip")).toBe(true);
  });

  it("tells the agent who refused, without running the call", async () => {
    const { faux, plugs } = setup();
    const core = createCore({ agents: [agent([])], plugs: { ...plugs, people } });
    faux.setResponses([call("closeAccount", {}), writeAnswers({ result: "kept open" }), say("Done.")]);
    const { id } = await core.startCase({ agent: "credits", by: { id: "sam" } });
    const view = await core.settled(id);
    await core.answerApproval(view.approvals[0]!.id, { by: { id: "chip" }, approve: false });
    const after = await core.settled(id);
    expect(after.status).toBe("finished");
    const result = after.events.find((e) => e.type === "tool.result" && e.name === "closeAccount") as { isError: boolean; text: string };
    expect(result.isError).toBe(true);
    expect(result.text).toContain("Refused by chip. The call didn't run.");
  });

  it("keeps waiting across a restart and takes the approval in a new process", async () => {
    const { faux, plugs } = setup();
    const credits: number[] = [];
    const core1 = createCore({ agents: [agent(credits)], plugs: { ...plugs, people } });
    faux.setResponses([call("issueCredit", { amount: 900 }), writeAnswers({ result: "done" }), say("Done.")]);
    const { id } = await core1.startCase({ agent: "credits", by: { id: "sam" } });
    const view = await core1.settled(id);
    await core1.close();

    const core2 = createCore({ agents: [agent(credits)], plugs: { ...plugs, people } });
    expect((await core2.getCase(id)).waiting?.reason).toBe("approval");
    await core2.answerApproval(view.approvals[0]!.id, { by: { id: "chip" }, approve: true });
    const after = await core2.settled(id);
    expect(after.status).toBe("finished");
    expect(credits).toEqual([900]);
  });

  it("refuses to start a case for someone who can't work the agent", async () => {
    const { plugs } = setup();
    const core = createCore({ agents: [agent([])], plugs: { ...plugs, people } });
    await expect(core.startCase({ agent: "credits", by: { id: "eve" } })).rejects.toThrow(/can't work/);
  });
});

describe("reading a case another process runs", () => {
  it("shows a case while another Core is running it", async () => {
    const { faux, plugs } = setup();
    const core1 = createCore({ agents: [agent([])], plugs: { ...plugs, people } });
    faux.setResponses([call("issueCredit", { amount: 900 }), writeAnswers({ result: "done" }), say("Done.")]);
    const { id } = await core1.startCase({ agent: "credits", by: { id: "sam" } });
    await core1.settled(id);
    const reader = createCore({ agents: [], plugs: { ...plugs, people } });
    const view = await reader.getCase(id);
    expect(view.waiting?.reason).toBe("approval");
    expect((await reader.entries(id)).length).toBeGreaterThan(0);
    await core1.close();
  });

  it("says a case doesn't exist instead of creating it", async () => {
    const { plugs } = setup();
    const reader = createCore({ agents: [], plugs });
    await expect(reader.getCase("c_missing-wal")).rejects.toThrow("No case c_missing-wal");
    expect(await plugs.storage.list()).toEqual([]);
  });
});
