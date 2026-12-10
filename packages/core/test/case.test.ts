import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { automatic, createCore, defineAgent, schema, tool, type CaseEvent } from "../src/index.ts";
import { call, say, setup, writeAnswers } from "./helpers.ts";

const enc = (s: string) => new TextEncoder().encode(s);

function invoiceAgent(lookups: string[]) {
  return defineAgent({
    name: "invoice-check",
    model: "faux/m",
    instructions: "Check the invoice.",
    completion: () => automatic(),
    metadata: { customerId: schema.text() },
    answers: schema.group({
      summary: schema.text(),
      total: schema.number({ validate: (t) => t >= 0 || "Can't be negative" }),
      report: schema.file(),
    }),
    tools: {
      lookupCustomer: tool({
        description: "Get a customer's contract terms",
        input: { id: schema.text() },
        run: async ({ id }) => {
          lookups.push(id);
          return { id, discount: 0.1 };
        },
      }),
    },
  });
}

describe("one case, end to end", () => {
  it("runs a case to the finish and records every step", async () => {
    const { faux, plugs } = setup();
    const lookups: string[] = [];
    const core = createCore({ agents: [invoiceAgent(lookups)], plugs });
    faux.setResponses([
      call("read", { path: "input/inv.txt" }),
      call("lookupCustomer", { id: "42" }),
      call("bash", { command: "echo report > output/report.txt" }),
      writeAnswers({ summary: "Overbilled", total: -5, report: "output/report.txt" }),
      call("validate", {}),
      writeAnswers({ summary: "Overbilled", total: 120, report: "output/report.txt" }),
      call("validate", {}),
      say("Done."),
    ]);
    const seen: CaseEvent[] = [];
    const { id } = await core.startCase({ agent: "invoice-check", metadata: { customerId: "42" }, files: [{ name: "inv.txt", data: enc("Invoice total: 120") }], by: { id: "chip" } });
    core.events(id, (e) => seen.push(e));
    const view = await core.settled(id);

    expect(view.status).toBe("finished");
    expect(view.answers).toEqual({ summary: "Overbilled", total: 120, report: "output/report.txt" });
    const writes = view.events.filter((e) => e.type === "tool.result" && e.name === "write") as { text: string }[];
    expect(writes[0]!.text).toContain("answers.json checked:\n  total: Can't be negative");
    expect(writes[1]!.text).toContain("total: ok now");
    expect(view.problems).toEqual({});
    expect(view.outputs).toEqual(["output/report.txt"]);
    expect(lookups).toEqual(["42"]);
    const types = view.events.map((e) => e.type);
    expect(types[0]).toBe("case.started");
    expect(types.at(-1)).toBe("case.finished");
    const read = view.events.find((e) => e.type === "tool.result" && e.name === "read") as { text: string };
    expect(read.text).toContain("Invoice total: 120");
    expect(new TextDecoder().decode(await plugs.files.get(`${id}.1`, "output/report.txt"))).toBe("report\n");
    expect(seen.length).toBeGreaterThan(0);
  });

  it("refuses metadata that doesn't match the agent's shape", async () => {
    const { plugs } = setup();
    const core = createCore({ agents: [invoiceAgent([])], plugs });
    await expect(core.startCase({ agent: "invoice-check", metadata: { customerId: 42 }, by: { id: "chip" } })).rejects.toThrow(/Metadata/);
    await expect(core.startCase({ agent: "invoice-check", metadata: { customerId: "1", extra: 1 }, by: { id: "chip" } })).rejects.toThrow(/Metadata/);
  });

  it("nudges an unfinished run once, then waits for a person", async () => {
    const { faux, plugs } = setup();
    const core = createCore({ agents: [invoiceAgent([])], plugs });
    faux.setResponses([say("Done."), say("Still done.")]);
    const { id } = await core.startCase({ agent: "invoice-check", metadata: { customerId: "1" }, by: { id: "chip" } });
    const view = await core.settled(id);
    expect(view.status).toBe("waiting");
    expect(view.waiting?.reason).toBe("unfinished");
    expect(view.events.filter((e) => e.type === "case.nudged")).toHaveLength(1);
  });

  it("keeps the agent inside the case folder and out of input/", async () => {
    const { faux, plugs, dir } = setup();
    const escapeTarget = `${dir}/escaped-${Date.now()}.txt`;
    const core = createCore({ agents: [invoiceAgent([])], plugs });
    faux.setResponses([
      call("write", { path: "input/inv.txt", content: "changed" }),
      call("read", { path: "../../../../etc/hostname" }),
      call("write", { path: "/tmp/escape.txt", content: "x" }),
      call("bash", { command: "ln -s /etc/passwd output/h" }),
      call("read", { path: "output/h" }),
      call("write", { path: "case/answers.d.ts", content: "x" }),
      call("bash", { command: `ln -s ${escapeTarget} output/dangling` }),
      call("write", { path: "output/dangling", content: "escaped" }),
      call("bash", { command: "mkdir -p output/real && ln -s real output/inside" }),
      call("write", { path: "output/inside/ok.txt", content: "fine" }),
      say("Done."),
      say("Done."),
    ]);
    const { id } = await core.startCase({ agent: "invoice-check", metadata: { customerId: "1" }, files: [{ name: "inv.txt", data: enc("original") }], by: { id: "chip" } });
    const view = await core.settled(id);
    const results = view.events.filter((e) => e.type === "tool.result") as { isError: boolean; text: string }[];
    expect(results.map((r) => r.isError)).toEqual([true, true, true, false, true, true, false, true, false, false]);
    expect(results[5]!.text).toMatch(/read-only/);
    expect(results[7]!.text).toMatch(/outside the case folder/);
    expect(existsSync(escapeTarget)).toBe(false);
    expect(results[4]!.text).toMatch(/outside the case folder/);
    expect(results[0]!.text).toMatch(/read-only/);
    expect(results[1]!.text).toMatch(/outside the case folder/);
  });

  it("fails the case at the turn limit when the code doesn't allow continuing", async () => {
    const { faux, plugs } = setup();
    const agent = { ...invoiceAgent([]), turnLimit: { turns: 2 } };
    const core = createCore({ agents: [agent], plugs });
    faux.setResponses([call("validate", {}), call("validate", {}), call("validate", {}), say("x")]);
    const { id } = await core.startCase({ agent: "invoice-check", metadata: { customerId: "1" }, by: { id: "chip" } });
    const view = await core.settled(id);
    expect(view.status).toBe("failed");
    expect(view.failure?.reason).toBe("turn_limit");
  });
});
