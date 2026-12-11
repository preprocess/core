import { Hono, type Context } from "hono";
import { streamSSE, type SSEStreamingApi } from "hono/streaming";
import type { CaseEvent, CaseRow, CaseView, Core, Person } from "@preprocess/core";
import { Room, type PresenceMessage } from "./presence.ts";

export type { Peer, PresenceMessage } from "./presence.ts";

export interface ServerOptions {
  readonly core: Core;
  /**
   * Who is calling. The default reads `?as=<id>` or the `x-preprocess-as` header: a development identity with no
   * sign-in. A host puts its own sign-in here.
   */
  readonly identify?: (request: Request) => Person | undefined | Promise<Person | undefined>;
  /** Seconds between keep-alive comments on live streams. Default 15. */
  readonly heartbeatSeconds?: number;
}

/** A message on a case's event stream. The SSE id is `<attempt>:<entry>`, the cursor to resume from. */
export type CaseStreamMessage =
  | { readonly kind: "attempt"; readonly attempt: string }
  | { readonly kind: "event"; readonly attempt: string; readonly event: CaseEvent }
  /** The answer the agent is writing now; "" once it's recorded. Not part of the record. */
  | { readonly kind: "partial"; readonly text: string }
  /** The shared draft and who's on the case. Not part of the record. */
  | { readonly kind: "presence"; readonly presence: PresenceMessage };

const devIdentity = (request: Request): Person | undefined => {
  const url = new URL(request.url);
  const id = url.searchParams.get("as") ?? request.headers.get("x-preprocess-as");
  return id ? { id } : undefined;
};

/** The HTTP API over a core: cases, actions on them, and live streams of their events and of the case list. */
export function createServer(options: ServerOptions): Hono {
  const { core } = options;
  const identify = options.identify ?? devIdentity;
  const heartbeat = (options.heartbeatSeconds ?? 15) * 1000;
  const app = new Hono();
  const rooms = new Map<string, Room>();
  const room = (caseId: string) => {
    let r = rooms.get(caseId);
    if (!r) rooms.set(caseId, (r = new Room()));
    return r;
  };
  const connections = new Map<string, number>();

  const person = async (c: Context): Promise<Person> => {
    const p = await identify(c.req.raw);
    if (!p) throw new HttpError(401, "Who's calling? Pass ?as=<person> or the x-preprocess-as header");
    return p;
  };

  app.onError((error, c) => {
    const status = error instanceof HttpError ? error.status : /^No case /.test(error.message) ? 404 : 400;
    return c.json({ error: error.message }, status as 400);
  });

  app.get("/api/agents", async (c) => {
    await person(c);
    return c.json(core.describeAgents());
  });

  app.get("/api/agents/:name/memories", async (c) => {
    await person(c);
    const status = c.req.query("status");
    return c.json(await core.listMemories({ agent: c.req.param("name"), ...(status ? { status: status as "proposed" } : {}) }));
  });
  app.post("/api/memories/decide", async (c) => {
    const by = await person(c);
    const b = await c.req.json<{ id: string; approve: boolean }>();
    await core.decideMemory(b.id, { by, approve: Boolean(b.approve) });
    return c.json({ ok: true });
  });
  app.post("/api/memories/remove", async (c) => {
    const by = await person(c);
    const b = await c.req.json<{ id: string }>();
    await core.removeMemory(b.id, { by });
    return c.json({ ok: true });
  });

  // A case's input file, or a file it made under output/.
  app.get("/api/cases/:id/files/*", async (c) => {
    await person(c);
    const id = c.req.param("id");
    const path = decodeURIComponent(new URL(c.req.url).pathname.split(`/api/cases/${id}/files/`)[1] ?? "");
    const data = await core.caseFile(id, path);
    if (!data) throw new HttpError(404, `No file ${path}`);
    const name = path.split("/").pop() ?? "file";
    return c.body(new Uint8Array(data), 200, { "content-type": "application/octet-stream", "content-disposition": `inline; filename="${name.replace(/"/g, "")}"` });
  });

  app.get("/api/cases", async (c) => {
    const me = await person(c);
    const q = c.req.query();
    const rows = await core.listCases({
      ...(q.agent ? { agent: q.agent } : {}),
      ...(q.status ? { status: q.status } : {}),
      ...(q.text ? { text: q.text } : {}),
      ...(q.waitingOn ? { waitingOn: q.waitingOn === "me" ? me : { id: q.waitingOn } } : {}),
    });
    return c.json(rows);
  });

  // The case list, live: each changed row as it's written.
  app.get("/api/cases/changes", async (c) => {
    await person(c);
    return streamSSE(c, async (stream) => {
      const queue = new Queue<string>();
      const stop = core.onIndexChange((id) => queue.push(id));
      await live(stream, heartbeat, async () => {
        for await (const id of queue) {
          const [row] = await core.listCases({ id });
          if (row) await stream.writeSSE({ event: "row", data: JSON.stringify(row satisfies CaseRow) });
        }
      }, () => (stop(), queue.close()), c.req.raw.signal);
    });
  });

  app.post("/api/cases", async (c) => {
    const by = await person(c);
    const body = await c.req.json<{ agent: string; metadata?: Record<string, unknown>; files?: { name: string; base64: string }[] }>();
    const files = (body.files ?? []).map((f) => ({ name: f.name, data: Uint8Array.from(atob(f.base64), (ch) => ch.charCodeAt(0)) }));
    return c.json(await core.startCase({ agent: body.agent, metadata: body.metadata ?? {}, files, by }), 201);
  });

  app.get("/api/cases/:id", async (c) => {
    await person(c);
    return c.json((await core.getCase(c.req.param("id"))) satisfies CaseView);
  });

  // A case's events in order: everything after the cursor, then live. `after` or Last-Event-ID is `<attempt>:<entry>`.
  app.get("/api/cases/:id/events", async (c) => {
    const me = await person(c);
    const id = c.req.param("id");
    const cursor = c.req.query("after") ?? c.req.header("last-event-id") ?? "";
    const [afterAttempt, afterEntry] = cursor.includes(":") ? [cursor.slice(0, cursor.lastIndexOf(":")), Number(cursor.slice(cursor.lastIndexOf(":") + 1))] : ["", 0];
    return streamSSE(c, async (stream) => {
      const queue = new Queue<CaseEvent | Exclude<CaseStreamMessage, { kind: "event" | "attempt" }>>();
      const stopEvents = core.events(id, (e) => queue.push(e));
      const stopPartial = core.onPartial(id, (text) => queue.push({ kind: "partial", text }));
      const view = await core.getCase(id);
      const r = room(view.id);
      const stopPresence = r.listen((presence) => queue.push({ kind: "presence", presence }));
      const key = `${view.id}\0${me.id}`;
      connections.set(key, (connections.get(key) ?? 0) + 1);
      r.touch({ id: me.id, ...(me.name ? { name: me.name } : {}) });
      const stop = () => {
        stopEvents();
        stopPartial();
        stopPresence();
        const left = (connections.get(key) ?? 1) - 1;
        if (left > 0) connections.set(key, left);
        else (connections.delete(key), r.leave(me.id));
        if (r.idle && !r.draft.length) rooms.delete(view.id);
      };
      let attempt = view.attempt;
      let last = afterAttempt === attempt ? afterEntry : 0;
      const send = async (event: CaseEvent) => {
        if (event.entry <= last) return;
        last = event.entry;
        await stream.writeSSE({ id: `${attempt}:${event.entry}`, event: "event", data: JSON.stringify({ kind: "event", attempt, event } satisfies CaseStreamMessage) });
        if (event.type === "attempt.replaced") {
          attempt = event.next;
          last = 0;
          await stream.writeSSE({ id: `${attempt}:0`, event: "attempt", data: JSON.stringify({ kind: "attempt", attempt } satisfies CaseStreamMessage) });
        }
      };
      if (afterAttempt !== attempt) await stream.writeSSE({ id: `${attempt}:0`, event: "attempt", data: JSON.stringify({ kind: "attempt", attempt } satisfies CaseStreamMessage) });
      for (const event of view.events) await send(event);
      const transient = (m: CaseStreamMessage) => stream.writeSSE({ event: m.kind, data: JSON.stringify(m) });
      await transient({ kind: "presence", presence: { kind: "draft", update: r.state() } });
      await transient({ kind: "presence", presence: { kind: "peers", peers: r.peerList() } });
      let stopped = false;
      await live(stream, heartbeat, async () => {
        for await (const item of queue) {
          if ("kind" in item) await transient(item);
          else await send(item);
        }
      }, () => {
        if (stopped) return;
        stopped = true;
        stop();
        queue.close();
      }, c.req.raw.signal);
    });
  });

  const action = (path: string, run: (id: string, by: Person, body: any) => Promise<unknown>) =>
    app.post(`/api/cases/:id/${path}`, async (c) => {
      const by = await person(c);
      const body = c.req.header("content-type")?.includes("json") ? await c.req.json() : {};
      return c.json((await run(c.req.param("id"), by, body)) ?? { ok: true });
    });
  action("messages", (id, by, b) => core.message(id, { by, text: String(b.text ?? ""), ...(b.mentions ? { mentions: b.mentions } : {}) }));
  action("stop", (id, by) => core.stop(id, { by }));
  action("continue", (id, by) => core.continue(id, { by }));
  action("signoff", (id, by, b) => core.signOff(id, { by, answersVersion: Number(b.answersVersion) }));
  action("approvals", (_id, by, b) => core.answerApproval(String(b.approvalId), { by, approve: Boolean(b.approve) }));
  action("edits", (id, by, b) => core.editAnswers(id, { by, values: b.values ?? {} }));
  action("overrides", (_id, by, b) => core.answerOverride(String(b.overrideId), { by, accept: Boolean(b.accept) }));
  action("again", (id, by) => core.runAgain(id, { by }));
  action("team", async (id, by, b) => {
    const message = await core.postTeamMessage(id, { by, text: String(b.text ?? ""), ...(b.mentions ? { mentions: b.mentions } : {}) });
    const view = await core.getCase(id);
    room(view.id).touch({ id: by.id, ...(by.name ? { name: by.name } : {}), typingTeam: false });
    room(view.id).announce({ kind: "team", message });
    return message;
  });
  // The shared draft and presence: a Yjs update to the draft, the sender's selection in it, or team-chat typing.
  action("presence", async (id, by, b) => {
    const view = await core.getCase(id);
    const r = room(view.id);
    if (typeof b.draft === "string") r.applyDraft(b.draft, by.id);
    r.touch({
      id: by.id,
      ...(by.name ? { name: by.name } : {}),
      ...(b.cursor !== undefined ? { cursor: b.cursor } : {}),
      ...(b.typingTeam !== undefined ? { typingTeam: Boolean(b.typingTeam) } : {}),
    });
  });
  // Sends the shared draft to the agent as the caller's message, and empties it for everyone.
  action("send", async (id, by) => {
    const view = await core.getCase(id);
    const r = room(view.id);
    const text = r.takeDraft(by.id).trim();
    if (!text) throw new HttpError(409, "The draft is empty");
    try {
      await core.message(id, { by, text });
    } catch (error) {
      r.draft.insert(0, text);
      throw error;
    }
    return { text };
  });
  app.get("/api/cases/:id/team", async (c) => c.json(await core.teamChat(c.req.param("id"), { by: await person(c) })));

  return app;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Runs `pump` until the client goes away, with keep-alive comments meanwhile. */
async function live(stream: SSEStreamingApi, every: number, pump: () => Promise<void>, cleanup: () => void, signal?: AbortSignal): Promise<void> {
  const timer = setInterval(() => void stream.write(": keep-alive\n\n").catch(() => {}), every);
  const abort = () => {
    clearInterval(timer);
    cleanup();
  };
  stream.onAbort(abort);
  signal?.addEventListener("abort", abort, { once: true });
  try {
    await pump();
  } finally {
    clearInterval(timer);
    cleanup();
  }
}

/** An async queue: push from a callback, read with for-await until closed. */
class Queue<T> implements AsyncIterable<T> {
  private items: T[] = [];
  private waiting?: () => void;
  private closed = false;
  push(item: T): void {
    if (this.closed) return;
    this.items.push(item);
    this.waiting?.();
  }
  close(): void {
    this.closed = true;
    this.waiting?.();
  }
  async *[Symbol.asyncIterator](): AsyncIterator<T> {
    for (;;) {
      while (this.items.length) yield this.items.shift()!;
      if (this.closed) return;
      await new Promise<void>((r) => (this.waiting = r));
      this.waiting = undefined;
    }
  }
}
