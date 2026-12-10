import { describe, expect, it } from "vitest";
import { automatic, createCore, defineAgent, schema } from "../src/index.ts";
import { call, say, setup, writeAnswers } from "./helpers.ts";

const run = process.env.SKIP_GONDOLIN ? describe.skip : describe;

run("a custom image", () => {
  it("builds the agent's Dockerfile once and runs the case in it", async () => {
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
    if (process.env.IMAGE_DEBUG) console.log("starting", new Date().toISOString());
    const { id } = await core.startCase({ agent: "img", files: [{ name: "a.txt", data: new TextEncoder().encode("hello") }], by: { id: "sam" } });
    if (process.env.IMAGE_DEBUG) core.events(id, (e) => console.log(new Date().toISOString(), JSON.stringify(e).slice(0, 300)));
    const view = await core.settled(id);
    const out = (view.events.find((e) => e.type === "tool.result") as { text: string }).text;
    expect(out).toContain("0.9.0");
    expect(out).toContain("Debian");
    expect(out).toContain("hello");
    expect(view.status).toBe("finished");
  }, 600_000);
});
