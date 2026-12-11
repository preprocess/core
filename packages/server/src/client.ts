import type { CaseEvent, CaseRow, CaseView } from "@preprocess/core";
import { viewOf } from "@preprocess/core/view";
import type { CaseStreamMessage } from "./index.ts";

export interface ClientOptions {
  /** The server's origin, such as http://localhost:4400. Empty for the same origin. */
  readonly baseUrl?: string;
  /** The development identity sent as `?as=`. */
  readonly as?: string;
  /** A fetch to use instead of the global one. */
  readonly fetch?: typeof fetch;
}

export interface Subscription {
  close(): void;
}

/**
 * A client for the server. `followCase` and `followList` keep state current from the live streams: they replay from
 * where they stopped after a dropped connection, so nothing is missed or doubled.
 */
export function createClient(options: ClientOptions = {}) {
  const base = options.baseUrl ?? "";
  const doFetch = options.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
  const url = (path: string, query: Record<string, string> = {}) => {
    const params = new URLSearchParams({ ...(options.as ? { as: options.as } : {}), ...query });
    return `${base}${path}${params.size ? `?${params}` : ""}`;
  };
  const call = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const [p, q] = path.split("?");
    const res = await doFetch(url(p!, Object.fromEntries(new URLSearchParams(q ?? ""))), { method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) });
    const json = (await res.json()) as T & { error?: string };
    if (!res.ok) throw new Error(json.error ?? `${res.status}`);
    return json;
  };
  const enc = encodeURIComponent;

  return {
    listCases: (query: Record<string, string> = {}) => call<CaseRow[]>("GET", `/api/cases?${new URLSearchParams(query)}`),
    getCase: (id: string) => call<CaseView>("GET", `/api/cases/${enc(id)}`),
    startCase: (body: { agent: string; metadata?: Record<string, unknown>; files?: { name: string; base64: string }[] }) => call<{ id: string }>("POST", "/api/cases", body),
    message: (id: string, text: string) => call("POST", `/api/cases/${enc(id)}/messages`, { text }),
    stop: (id: string) => call("POST", `/api/cases/${enc(id)}/stop`, {}),
    continue: (id: string) => call("POST", `/api/cases/${enc(id)}/continue`, {}),
    signOff: (id: string, answersVersion: number) => call("POST", `/api/cases/${enc(id)}/signoff`, { answersVersion }),
    answerApproval: (id: string, approvalId: string, approve: boolean) => call("POST", `/api/cases/${enc(id)}/approvals`, { approvalId, approve }),
    editAnswers: (id: string, values: Record<string, unknown>) => call("POST", `/api/cases/${enc(id)}/edits`, { values }),
    answerOverride: (id: string, overrideId: string, accept: boolean) => call("POST", `/api/cases/${enc(id)}/overrides`, { overrideId, accept }),
    runAgain: (id: string) => call<{ id: string; attempt?: string }>("POST", `/api/cases/${enc(id)}/again`, {}),

    /** Calls `onView` with the case's state after every event, from the first event on. */
    followCase(id: string, onView: (view: CaseView) => void, onStatus?: (connected: boolean) => void): Subscription {
      let attempt = "";
      let events: CaseEvent[] = [];
      let cursor = "";
      return stream(doFetch, () => url(`/api/cases/${enc(id)}/events`, cursor ? { after: cursor } : {}), onStatus, (name, data, sseId) => {
        const message = JSON.parse(data) as CaseStreamMessage;
        if (sseId) cursor = sseId;
        if (message.kind === "attempt") {
          if (message.attempt !== attempt) (attempt = message.attempt), (events = []);
          return;
        }
        if (message.attempt !== attempt) (attempt = message.attempt), (events = []);
        if (events.length && events[events.length - 1]!.entry >= message.event.entry) return;
        events = [...events, message.event];
        void name;
        if (events[0]?.type === "case.started") onView(viewOf(attempt, events));
      });
    },

    /** Calls `onRows` with the case list, then again whenever a row changes. A reconnect fetches the list again. */
    followList(query: Record<string, string>, onRows: (rows: CaseRow[]) => void, onStatus?: (connected: boolean) => void): Subscription {
      let rows: CaseRow[] = [];
      const load = async () => {
        rows = await call<CaseRow[]>("GET", `/api/cases?${new URLSearchParams(query)}`);
        onRows(rows);
      };
      return stream(
        doFetch,
        () => url("/api/cases/changes"),
        (connected) => {
          if (connected) void load();
          onStatus?.(connected);
        },
        (_name, data) => {
          const row = JSON.parse(data) as CaseRow;
          rows = [row, ...rows.filter((r) => r.id !== row.id)].sort((a, b) => b.updatedAt - a.updatedAt);
          onRows(rows);
        },
      );
    },
  };
}

export type Client = ReturnType<typeof createClient>;

/** Reads a server-sent event stream with fetch, reconnecting with backoff until closed. */
function stream(
  doFetch: typeof fetch,
  target: () => string,
  onStatus: ((connected: boolean) => void) | undefined,
  onMessage: (event: string, data: string, id: string | undefined) => void,
): Subscription {
  const controller = new AbortController();
  let closed = false;
  void (async () => {
    for (let attempt = 0; !closed; attempt++) {
      try {
        const res = await doFetch(target(), { headers: { accept: "text/event-stream" }, signal: controller.signal });
        if (!res.ok || !res.body) throw new Error(`${res.status}`);
        attempt = 0;
        onStatus?.(true);
        const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
        let buffer = "";
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += value;
          let at: number;
          while ((at = buffer.indexOf("\n\n")) >= 0) {
            const block = buffer.slice(0, at);
            buffer = buffer.slice(at + 2);
            let event = "message";
            let id: string | undefined;
            const data: string[] = [];
            for (const line of block.split("\n")) {
              if (line.startsWith("event:")) event = line.slice(6).trim();
              else if (line.startsWith("id:")) id = line.slice(3).trim();
              else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
            }
            if (data.length) onMessage(event, data.join("\n"), id);
          }
        }
      } catch {
        if (closed) return;
      }
      onStatus?.(false);
      if (closed) return;
      await new Promise((r) => setTimeout(r, Math.min(500 * 2 ** attempt, 10_000)));
    }
  })();
  return {
    close() {
      closed = true;
      controller.abort();
    },
  };
}
