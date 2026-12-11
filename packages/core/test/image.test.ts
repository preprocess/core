import { describe, expect, it } from "vitest";
import { automatic, createCore, defineAgent, schema } from "../src/index.ts";
import { call, say, setup, writeAnswers } from "./helpers.ts";

// CI runs this file in its own step, before the rest (IMAGE_TEST_ALONE skips it in the full run).
const run = process.env.SKIP_GONDOLIN || process.env.IMAGE_TEST_ALONE ? describe.skip : describe;

run("a custom image", () => {
  // On GitHub runners a VM from a freshly built image sometimes never reports ready (PRE-313 follow-up); one retry.
  it("builds the agent's Dockerfile once and runs the case in it", { retry: 1, timeout: 600_000 }, async () => {
    const { faux, plugs } = setup("gondolin");
    const agent = defineAgent({
      name: "img",
      model: "faux/m",
      instructions: "Work.",
      completion: () => automatic(),
      answers: schema.group({ result: schema.text() }),
      sandbox: { image: { dockerfile: "FROM python:3.12-slim\nRUN pip install --no-cache-dir tabulate==0.9.0\n" } },
    });
    const core = createCore({ agents: [agent], plugs });
    faux.setResponses([
      call("bash", { command: "python3 -c 'import tabulate; print(tabulate.__version__)'; head -1 /etc/os-release; cat input/a.txt" }),
      writeAnswers({ result: "ok" }),
      say("Done."),
    ]);
    const { id } = await core.startCase({ agent: "img", files: [{ name: "a.txt", data: new TextEncoder().encode("hello") }], by: { id: "sam" } });
    const view = await core.settled(id);
    const out = (view.events.find((e) => e.type === "tool.result") as { text: string }).text;
    expect(out).toContain("0.9.0");
    expect(out).toContain("Debian");
    expect(out).toContain("hello");
    expect(view.status).toBe("finished");
  });
});
