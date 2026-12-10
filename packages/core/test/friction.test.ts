import { describe, expect, it } from "vitest";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { automatic, createCore, defineAgent, schema } from "../src/index.ts";
import { call, say, setup, writeAnswers } from "./helpers.ts";

const agent = defineAgent({ name: "f", model: "faux/m", instructions: "Work.", completion: () => automatic(), answers: schema.group({ result: schema.text() }) });
const fail = (message: string) => fauxAssistantMessage("", { stopReason: "error", errorMessage: message });
const fast = { requestRetries: 0, waitMs: 20, maxWaitMs: 40 };

describe("model errors", () => {
  it("waits and tries again after an error retrying can cure", async () => {
    const { faux, plugs } = setup();
    const core = createCore({ agents: [agent], plugs, retry: fast });
    faux.setResponses([fail("429 rate limited upstream"), fail("503 overloaded"), writeAnswers({ result: "ok" }), say("Done.")]);
    const { id } = await core.startCase({ agent: "f", by: { id: "sam" } });
    const view = await core.settled(id);
    expect(view.status).toBe("finished");
    expect(view.events.filter((e) => e.type === "case.waiting" && e.reason === "provider")).toHaveLength(2);
  });

  it("waits for a person after an error retrying won't cure", async () => {
    const { faux, plugs } = setup();
    const core = createCore({ agents: [agent], plugs, retry: fast });
    faux.setResponses([fail('401 {"error":{"message":"User not found."}}')]);
    const { id } = await core.startCase({ agent: "f", by: { id: "sam" } });
    const view = await core.settled(id);
    expect(view.waiting?.reason).toBe("error");
    expect(view.waiting?.detail).toMatch(/trying again won't help/);
  });
});

describe("calls", () => {
  it("waits for the reply instead of nudging, then carries on", async () => {
    const { faux, plugs } = setup();
    const core = createCore({ agents: [agent], plugs });
    faux.setResponses([call("call", { to: "manager", message: "Which cost center?" }), say("Waiting for the manager."), writeAnswers({ result: "CC-7" }), say("Done.")]);
    const { id } = await core.startCase({ agent: "f", by: { id: "sam" } });
    let view = await core.settled(id);
    expect(view.waiting).toEqual({ reason: "reply", detail: "Waiting for a reply from the Managers" });
    expect(view.events.some((e) => e.type === "case.nudged")).toBe(false);
    await core.message(id, { by: { id: "dana" }, text: "CC-7" });
    view = await core.settled(id);
    expect(view.status).toBe("finished");
  });
});

describe("binary files", () => {
  it("tells the agent a file is a PDF instead of sending raw bytes", async () => {
    const { faux, plugs } = setup();
    const core = createCore({ agents: [agent], plugs });
    faux.setResponses([call("read", { path: "input/receipt.pdf" }), writeAnswers({ result: "ok" }), say("Done.")]);
    const pdf = new TextEncoder().encode("%PDF-1.4\n%\u00e2\u00e3\n1 0 obj\n");
    const { id } = await core.startCase({ agent: "f", files: [{ name: "receipt.pdf", data: pdf }], by: { id: "sam" } });
    const view = await core.settled(id);
    const read = view.events.find((e) => e.type === "tool.result" && e.name === "read") as { isError: boolean; text: string };
    expect(read.isError).toBe(true);
    expect(read.text).toContain("input/receipt.pdf is a PDF; read only handles text files and images.");
  });
});
