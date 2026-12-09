import { describe, expect, it } from "vitest";
import { automatic, createCore, defineAgent, schema, tool } from "../src/index.ts";
import { call, say, setup, writeAnswers } from "./helpers.ts";

function agentWith(calls: { n: number }, started: () => void, instructions = "Work.") {
  return defineAgent({
    name: "slow",
    model: "faux/m",
    instructions,
    completion: () => automatic(),
    answers: schema.group({ result: schema.text() }),
    tools: {
      slow: tool({
        description: "Takes a while",
        input: {},
        run: async (_input, ctx) => {
          calls.n++;
          started();
          await new Promise((_, reject) => ctx.signal.addEventListener("abort", () => reject(new Error("stopped")), { once: true }));
        },
      }),
    },
  });
}

describe("restarts", () => {
  it("continues a case after the process stops mid-run, without running a step twice", async () => {
    const { faux, plugs } = setup();
    const calls = { n: 0 };
    let started!: () => void;
    const inTool = new Promise<void>((r) => (started = r));
    const core1 = createCore({ agents: [agentWith(calls, () => started())], plugs });
    faux.setResponses([call("slow", {}), writeAnswers({ result: "ok" }), call("validate", {}), say("Done.")]);
    const { id } = await core1.startCase({ agent: "slow", by: { id: "chip" } });
    await inTool;
    await core1.close();
    expect((await core1.getCase(id)).status).toBe("running");

    const core2 = createCore({ agents: [agentWith(calls, () => {})], plugs });
    await core2.resume(id);
    const view = await core2.settled(id);
    expect(view.status).toBe("finished");
    expect(view.answers).toEqual({ result: "ok" });
    expect(calls.n).toBe(1);
    const slowResult = view.events.find((e) => e.type === "tool.result" && e.name === "slow") as { isError: boolean };
    expect(slowResult.isError).toBe(true);
    expect(view.events.some((e) => e.type === "case.resumed")).toBe(true);
  });

  it("won't resume a case on different agent code", async () => {
    const { faux, plugs } = setup();
    const calls = { n: 0 };
    let started!: () => void;
    const inTool = new Promise<void>((r) => (started = r));
    const core1 = createCore({ agents: [agentWith(calls, () => started())], plugs });
    faux.setResponses([call("slow", {}), say("Done.")]);
    const { id } = await core1.startCase({ agent: "slow", by: { id: "chip" } });
    await inTool;
    await core1.close();

    const core2 = createCore({ agents: [agentWith(calls, () => {}, "Work differently.")], plugs });
    const view = await core2.resume(id);
    expect(view.status).toBe("waiting");
    expect(view.waiting?.reason).toBe("version_changed");
    expect(view.waiting?.detail).toMatch(/Run it again/);
  });
});
