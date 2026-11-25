// A tiny HTTP server standing in for a third-party API (Paddle, Slack) in tests: records requests, answers from
// a handler.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface Recorded {
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

export interface MockServer {
  url: string;
  requests: Recorded[];
  close(): Promise<void>;
}

export async function mockServer(
  handle: (r: Recorded) => { status?: number; body: unknown },
): Promise<MockServer> {
  const requests: Recorded[] = [];
  const server: Server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += String(chunk);
    const r: Recorded = { method: req.method ?? "GET", path: req.url ?? "/", headers: req.headers, body };
    requests.push(r);
    const out = handle(r);
    res.writeHead(out.status ?? 200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(out.body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
