import { Hono, type Context } from "hono";
import { streamSSE, type SSEStreamingApi } from "hono/streaming";
import type { CaseEvent, CaseRow, CaseView, Core, Person } from "@preprocess/core";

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
  | { readonly kind: "event"; readonly attempt: string; readonly event: CaseEvent };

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

  const person = async (c: Context): Promise<Person> => {
    const p = await identify(c.req.raw);
    if (!p) throw new HttpError(401, "Who's calling? Pass ?as=<person> or the x-preprocess-as header");
    return p;
  };

  app.onError((error, c) => {
    const status = error instanceof HttpError ? error.status : /^No case /.test(error.message) ? 404 : 400;
    return c.json({ error: error.message }, status as 400);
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
      }, () => (stop(), queue.close()));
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
    await person(c);
    const id = c.req.param("id");
    const cursor = c.req.query("after") ?? c.req.header("last-event-id") ?? "";
    const [afterAttempt, afterEntry] = cursor.includes(":") ? [cursor.slice(0, cursor.lastIndexOf(":")), Number(cursor.slice(cursor.lastIndexOf(":") + 1))] : ["", 0];
    return streamSSE(c, async (stream) => {
      const queue = new Queue<CaseEvent>();
      const stop = core.events(id, (e) => queue.push(e));
      const view = await core.getCase(id);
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
      await live(stream, heartbeat, async () => {
        for await (const event of queue) await send(event);
      }, () => (stop(), queue.close()));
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
  action("team", (id, by, b) => core.postTeamMessage(id, { by, text: String(b.text ?? ""), ...(b.mentions ? { mentions: b.mentions } : {}) }));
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
async function live(stream: SSEStreamingApi, every: number, pump: () => Promise<void>, cleanup: () => void): Promise<void> {
  const timer = setInterval(() => void stream.write(": keep-alive\n\n").catch(() => {}), every);
  stream.onAbort(() => {
    clearInterval(timer);
    cleanup();
  });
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
