import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { automatic, createCore, defineAgent, schema } from "../src/index.ts";
import { call, say, setup, writeAnswers } from "./helpers.ts";

const run = process.env.SKIP_GONDOLIN ? describe.skip : describe;

run("the Gondolin sandbox", () => {
  it("runs commands in a VM with read-only input and the agent's network setting", async () => {
    const { faux, plugs, dir } = setup("gondolin");
    const escapeTarget = `${dir}/escaped.txt`;
    const agent = defineAgent({
      name: "vm",
      model: "faux/m",
      instructions: "Work.",
      completion: () => automatic(),
      answers: schema.group({ result: schema.text(), report: schema.file() }),
      sandbox: { network: { allow: ["example.com"] } },
    });
    const core = createCore({ agents: [agent], plugs });
    faux.setResponses([
      call("bash", { command: "uname -s; cat input/a.txt; echo x > input/b.txt; echo rc=$?" }),
      call("bash", { command: "curl -s -o /dev/null -w '%{http_code}' https://example.com; echo; curl -s -o /dev/null -w '%{http_code}' https://google.com; echo" }),
      call("bash", { command: "python3 -c \"print(6*7)\" > output/r.txt" }),
      call("bash", { command: `ln -s ${escapeTarget} output/d` }),
      call("write", { path: "output/d", content: "escaped" }),
      call("write", { path: "input/a.txt", content: "changed" }),
      writeAnswers({ result: "ok", report: "output/r.txt" }),
      call("validate", {}),
      say("Done."),
    ]);
    const { id } = await core.startCase({ agent: "vm", files: [{ name: "a.txt", data: new TextEncoder().encode("hello") }], by: { id: "chip" } });
    const view = await core.settled(id);
    const bash = view.events.filter((e) => e.type === "tool.result" && e.name === "bash") as { text: string }[];
    expect(bash[0]!.text).toContain("Linux");
    expect(bash[0]!.text).toContain("hello");
    expect(bash[0]!.text).toMatch(/Read-only file system/);
    expect(bash[1]!.text).toMatch(/200\s+403/);
    // The link resolves inside the VM, so the write lands in the VM's own file system, never on the host.
    expect(existsSync(escapeTarget)).toBe(false);
    const inputWrite = view.events.find((e) => e.type === "tool.result" && e.name === "write" && /input\//.test(e.text)) as { isError: boolean; text: string };
    expect(inputWrite.isError).toBe(true);
    expect(inputWrite.text).toMatch(/read-only/);
    expect(view.status).toBe("finished");
    expect(new TextDecoder().decode(await plugs.files.get(`${id}.1`, "output/r.txt"))).toBe("42\n");
  }, 180_000);
});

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
