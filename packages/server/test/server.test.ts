import { describe, expect, it } from "vitest";
import { anyone, automatic, createCore, defineAgent, schema, tool, type CaseRow, type CaseView } from "@preprocess/core";
import { localPlugs } from "@preprocess/core/node";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "../src/index.ts";
import { createClient } from "../src/client.ts";

const say = (text: string) => fauxAssistantMessage(text);
const call = (name: string, args: Record<string, unknown>) => fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
const writeAnswers = (a: Record<string, unknown>) => call("write", { path: "answers.json", content: JSON.stringify(a) });

function setup() {
  const faux = fauxProvider({ provider: "faux", models: [{ id: "m", contextWindow: 200_000 }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const agent = defineAgent({
    name: "srv",
    model: "faux/m",
    instructions: "Work.",
    answers: schema.group({ total: schema.number() }),
    completion: () => automatic(),
    tools: { pay: tool({ description: "Pay", input: { amount: schema.number() }, approval: anyone(), run: async () => "paid" }) },
  });
  const core = createCore({ agents: [agent], plugs: localPlugs({ dir: mkdtempSync(join(tmpdir(), "srv-")), sandbox: "bare", models }) });
  const app = createServer({ core, heartbeatSeconds: 1 });
  const client = (as = "sam") => createClient({ baseUrl: "http://srv", as, fetch: (input, init) => app.request(String(input), init) });
  return { faux, core, app, client };
}

const until = async <T>(get: () => T | undefined, ms = 5000): Promise<T> => {
  for (let t = 0; t < ms; t += 20) {
    const v = get();
    if (v !== undefined) return v;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("timed out");
};

describe("the server", () => {
  it("needs an identity", async () => {
    const { app } = setup();
    const res = await app.request("http://srv/api/cases");
    expect(res.status).toBe(401);
  });

  it("streams a case live to two followers, who end with the same view as the server", async () => {
    const { faux, core, client } = setup();
    faux.setResponses([call("pay", { amount: 5 })]);
    const { id } = await client().startCase({ agent: "srv" });
    const seen: CaseView[] = [];
    const a = client().followCase(id, { onView: (v) => seen.push(v) });
    const waiting = await until(() => seen.find((v) => v.waiting?.reason === "approval"));
    const b: CaseView[] = [];
    const sb = client("kim").followCase(id, { onView: (v) => b.push(v) });
    faux.setResponses([writeAnswers({ total: 3 }), say("Done.")]);
    await client().answerApproval(id, waiting.approvals[0]!.id, true);
    await until(() => (seen.at(-1)?.status === "finished" && b.at(-1)?.status === "finished" ? true : undefined));
    const server = await core.getCase(id);
    for (const v of [seen.at(-1)!, b.at(-1)!]) {
      expect(v.answers).toEqual({ total: 3 });
      expect(v.events.map((e) => e.entry)).toEqual(server.events.map((e) => e.entry));
    }
    a.close();
    sb.close();
  });

  it("resumes from a cursor without missing or repeating events", async () => {
    const { faux, app, client } = setup();
    faux.setResponses([writeAnswers({ total: 1 }), say("Done.")]);
    const { id } = await client().startCase({ agent: "srv" });
    let final: CaseView | undefined;
    const s = client().followCase(id, { onView: (v) => (final = v) });
    await until(() => (final?.status === "finished" ? final : undefined));
    s.close();
    const mid = final!.events[2]!;
    const res = await app.request(`http://srv/api/cases/${id}/events?as=sam&after=${final!.attempt}:${mid.entry}`);
    const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
    let text = "";
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline) {
      const { value } = await Promise.race([reader.read(), new Promise<{ value: undefined }>((r) => setTimeout(() => r({ value: undefined }), 300))]);
      if (value) text += value;
      if ((text.match(/^event: event$/gm) ?? []).length >= final!.events.length - 3) break;
    }
    await reader.cancel();
    const entries = [...text.matchAll(/^id: [^:]+:(\d+)$/gm)].map((m) => Number(m[1]));
    expect(entries).toEqual(final!.events.slice(3).map((e) => e.entry));
  });

  it("switches followers to a fresh attempt when the case runs again", async () => {
    const { faux, client } = setup();
    faux.setResponses([call("pay", { amount: 5 })]);
    const { id } = await client().startCase({ agent: "srv" });
    let latest: CaseView | undefined;
    const s = client().followCase(id, { onView: (v) => (latest = v) });
    await until(() => (latest?.waiting?.reason === "approval" ? latest : undefined));
    faux.setResponses([writeAnswers({ total: 9 }), say("Done.")]);
    await client().runAgain(id);
    await until(() => (latest?.attempt === `${id}.2` && latest.status === "finished" ? latest : undefined));
    expect(latest!.answers).toEqual({ total: 9 });
    s.close();
  });

  it("keeps the case list live", async () => {
    const { faux, client } = setup();
    let rows: CaseRow[] = [];
    const s = client().followList({}, (r) => (rows = r));
    await new Promise((r) => setTimeout(r, 100));
    faux.setResponses([writeAnswers({ total: 2 }), say("Done.")]);
    const { id } = await client().startCase({ agent: "srv" });
    await until(() => (rows.find((r) => r.id === id && r.status === "finished") ? true : undefined));
    s.close();
  });
});

describe("presence and the shared draft", () => {
  it("merges edits from two people, shows who's there, and sends as whoever pressed send", async () => {
    const Y = await import("yjs");
    const { toBase64, fromBase64 } = await import("../src/presence.ts");
    const { faux, client } = setup();
    faux.setResponses([call("pay", { amount: 5 })]);
    const { id } = await client().startCase({ agent: "srv" });
    const docs = { sam: new Y.Doc(), kim: new Y.Doc() };
    const peers: Record<string, string[]> = { sam: [], kim: [] };
    const views: Record<string, CaseView | undefined> = {};
    const subs = (["sam", "kim"] as const).map((who) =>
      client(who).followCase(id, {
        onView: (v) => (views[who] = v),
        onPresence: (m) => (m.kind === "draft" ? Y.applyUpdate(docs[who], fromBase64(m.update), "server") : (peers[who] = m.peers.map((p) => p.id).sort())),
      }),
    );
    await until(() => (peers.sam.length === 2 && peers.kim.length === 2 ? true : undefined));
    expect(peers.sam).toEqual(["kim", "sam"]);
    for (const who of ["sam", "kim"] as const) {
      docs[who].on("update", (u: Uint8Array, origin: unknown) => origin !== "server" && void client(who).presence(id, { draft: toBase64(u) }));
    }
    docs.sam.getText("draft").insert(0, "Check the ");
    await until(() => (docs.kim.getText("draft").toString() === "Check the " ? true : undefined));
    docs.kim.getText("draft").insert(10, "discount");
    await until(() => (docs.sam.getText("draft").toString() === "Check the discount" ? true : undefined));
    await until(() => (views.sam?.waiting?.reason === "approval" ? true : undefined));
    faux.setResponses([writeAnswers({ total: 1 }), say("Done.")]);
    expect(await client("kim").sendDraft(id)).toEqual({ text: "Check the discount" });
    await until(() => (docs.sam.getText("draft").toString() === "" ? true : undefined));
    await expect(client("sam").sendDraft(id)).rejects.toThrow("The draft is empty");
    await until(() => (views.sam?.events.some((e) => e.type === "person.message") ? true : undefined));
    expect(views.sam!.events.find((e) => e.type === "person.message")).toMatchObject({ by: { id: "kim" }, text: "Check the discount" });
    subs[1]!.close();
    await until(() => (peers.sam.length === 1 ? true : undefined));
    subs[0]!.close();
  });
});
