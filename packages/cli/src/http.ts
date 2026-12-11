import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Readable } from "node:stream";

/** Serves a fetch-style handler on Node's http server, streaming responses as they're written. */
export function serveFetch(handler: (request: Request) => Response | Promise<Response>, port: number): Promise<{ close(): void; url: string }> {
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const controller = new AbortController();
    res.on("close", () => controller.abort());
    try {
      const url = `http://${req.headers.host ?? `localhost:${port}`}${req.url ?? "/"}`;
      const hasBody = req.method !== "GET" && req.method !== "HEAD";
      const request = new Request(url, {
        method: req.method,
        headers: req.headers as Record<string, string>,
        signal: controller.signal,
        ...(hasBody ? { body: Readable.toWeb(req) as unknown as BodyInit, duplex: "half" } : {}),
      } as RequestInit);
      const response = await handler(request);
      res.writeHead(response.status, Object.fromEntries(response.headers));
      if (!response.body) return void res.end();
      res.flushHeaders();
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        if (controller.signal.aborted) break;
        res.write(chunk);
      }
      res.end();
    } catch (error) {
      if (!res.headersSent) res.writeHead(500, { "content-type": "text/plain" });
      res.end(String((error as Error)?.message ?? error));
    }
  });
  return new Promise((resolve) => server.listen(port, () => resolve({ close: () => server.close(), url: `http://localhost:${port}` })));
}
