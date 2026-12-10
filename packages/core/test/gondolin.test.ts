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


run("a VM left by a killed process", () => {
  it("is stopped when the case's sandbox opens again", async () => {
    const { mkdtempSync, readFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { spawn } = await import("node:child_process");
    const { gondolinSandbox } = await import("../src/node/index.ts");
    const dir = mkdtempSync(join(tmpdir(), "left-"));
    const child = spawn(process.execPath, [new URL("./fixtures/hold-vm.ts", import.meta.url).pathname, dir], { stdio: ["ignore", "pipe", "inherit"] });
    await new Promise<void>((resolve, reject) => {
      child.stdout.on("data", (d) => String(d).includes("ready") && resolve());
      child.on("exit", (code) => reject(new Error(`exited ${code}`)));
    });
    const pid = Number(readFileSync(join(dir, "c_left.1.vm.pid"), "utf8"));
    child.kill("SIGKILL");
    await new Promise((r) => setTimeout(r, 500));
    const alive = (p: number) => {
      try {
        process.kill(p, 0);
        return true;
      } catch {
        return false;
      }
    };
    expect(alive(pid)).toBe(true);
    const sandbox = await gondolinSandbox(dir).open({ caseId: "c_left.1", size: "small", network: "default", input: [] });
    for (let i = 0; i < 50 && alive(pid); i++) await new Promise((r) => setTimeout(r, 100));
    expect(alive(pid)).toBe(false);
    await sandbox.destroy();
  }, 120_000);
});
