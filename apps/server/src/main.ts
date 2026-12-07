// The self-hosted Lanekeeper API (PLAN.md §27). Runs the same Hono routes as the Cloudflare host against a
// node:sqlite-backed `Db`, and team sync on the same room core as the cloud's Durable Object (room.ts).

import { existsSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import type { IncomingMessage, Server } from "node:http";
import { dirname, join } from "node:path";
import { serve } from "@hono/node-server";
import { app } from "@lanekeeper/cloud/app";
import { auditDaily } from "@lanekeeper/cloud/audit";
import type { AppEnv } from "@lanekeeper/cloud/auth";
import { d1 } from "@lanekeeper/cloud/db";
import { syncSeats } from "@lanekeeper/cloud/seats";
import { openServerDb } from "./db.ts";
import { type License, LicenseError, resolveLicense } from "./license.ts";
import { NodeRooms } from "./room.ts";

/** The optional settings the routes read; nothing else from the environment reaches `c.env`. */
const OPTIONAL_KEYS = [
  "GITHUB_CLIENT_ID",
  "GITHUB_CLIENT_SECRET",
  "DEV_LOGIN",
  "SECRETS_KEY",
  "PADDLE_API_URL",
  "PADDLE_API_KEY",
  "PADDLE_WEBHOOK_SECRET",
  "PADDLE_PRICE_TEAM_MONTH",
  "PADDLE_PRICE_TEAM_YEAR",
  "PADDLE_PRICE_ENTERPRISE",
  "SLACK_CLIENT_ID",
  "SLACK_CLIENT_SECRET",
  "SLACK_API_URL",
  "SENTRY_DSN",
  "DNS_RESOLVER_URL",
  "WORKOS_API_URL",
  "SENTRY_ENVIRONMENT",
] as const satisfies readonly (keyof AppEnv)[];

export interface ServerOptions {
  /** Where to listen (default 8080). */
  port?: number;
  /** Hostname to bind (default 127.0.0.1 unless HOST is set). */
  hostname?: string;
  /** Path to the sqlite file; `:memory:` for an ephemeral database. Rooms are stored beside it, in `rooms/`. */
  databasePath: string;
  /** API's own public URL (also used to detect dev-login eligibility). */
  apiUrl: string;
  /** Dashboard URL (CORS origin and the `Origin` required to open a room from a browser). */
  appUrl: string;
  /** Optional settings (GITHUB_CLIENT_*, PADDLE_*, SLACK_*, SECRETS_KEY, DEV_LOGIN); other keys are ignored. */
  env?: Record<string, string | undefined>;
  /**
   * Behind a reverse proxy that appends the client to `x-forwarded-for`: take the client IP from its last entry.
   * Without it the socket address is used, and `x-forwarded-for` from the request is ignored (clients forge it).
   */
  trustProxy?: boolean;
  /** How often to run the daily jobs (seat sync, audit archive and retention), in ms; default 24h. 0 disables them. */
  seatSyncIntervalMs?: number;
  /** One JSON line per request on stdout (method, path, status, duration; never the query string). */
  logRequests?: boolean;
  /** Most users the server may hold (the license's seats); unlimited when absent. The CLI entry always sets it. */
  seatLimit?: number;
}

export interface RunningServer {
  url: string;
  env: AppEnv;
  close(): Promise<void>;
}

/** Audit archives as files: `<dir>/audit/<org>/<day>.jsonl`, written whole (the key names stay inside `dir`). */
export function fileArchive(dir: string): { put(key: string, value: string): Promise<void> } {
  return {
    async put(key, value) {
      if (!/^audit\/[A-Za-z0-9]+\/\d{4}-\d{2}-\d{2}\.jsonl$/.test(key))
        throw new Error(`unexpected archive key ${key}`);
      const file = join(dir, key.slice("audit/".length));
      await mkdir(dirname(file), { recursive: true, mode: 0o700 });
      await writeFile(file, value, { mode: 0o600 });
    },
  };
}

/** Daily-job batches one run may take (5 orgs each); the rest wait for the next run. */
export const MAX_DAILY_BATCHES = 200;

/**
 * Runs the daily job's bounded batches back to back (no subrequest limit here) until every org is done, or at
 * most `max` of them: an org whose "done today" mark can't be written comes back in every batch, and must not
 * keep the loop spinning. Returns how many batches ran.
 */
export async function runDailyBatches(
  batch: () => Promise<{ remaining: boolean }>,
  max = MAX_DAILY_BATCHES,
): Promise<number> {
  for (let n = 1; n <= max; n++) if (!(await batch()).remaining) return n;
  console.error(`audit daily: stopped after ${max} batches with orgs still left; the next run continues`);
  return max;
}

/** The caller's IP as this host can vouch for it: the proxy's last `x-forwarded-for` entry, or the socket. */
function clientAddress(incoming: IncomingMessage, trustProxy: boolean): string {
  if (trustProxy) {
    const hops = String(incoming.headers["x-forwarded-for"] ?? "")
      .split(",")
      .map((h) => h.trim())
      .filter(Boolean);
    const last = hops.at(-1);
    if (last) return last;
  }
  return incoming.socket.remoteAddress ?? "unknown";
}

/** Starts the server; the returned handle stops the HTTP listener, closes the DB, and clears the timer. */
export async function startServer(opts: ServerOptions): Promise<RunningServer> {
  // Dev sign-in trusts a loopback caller, and behind a trusted proxy the caller's address comes from
  // x-forwarded-for: together, anyone who can reach the server could claim to be 127.0.0.1 and sign in as anyone.
  if (opts.trustProxy && opts.env?.DEV_LOGIN === "1")
    throw new Error(
      "DEV_LOGIN=1 and TRUST_PROXY=1 can't be used together: dev sign-in is for a local server without a proxy.",
    );
  const port = opts.port ?? Number(process.env.PORT ?? 8080);
  const hostname = opts.hostname ?? process.env.HOST ?? "127.0.0.1";
  const { db, close: closeDb } = await openServerDb(opts.databasePath, { seatLimit: opts.seatLimit });

  // The routes read `c.env`. Only known optional keys are copied in, and the bindings come last, so an
  // environment variable can never replace the database, the room or the URLs.
  const optional = Object.fromEntries(
    OPTIONAL_KEYS.flatMap((k) => (opts.env?.[k] ? [[k, opts.env[k]]] : [])),
  ) as Partial<AppEnv>;
  const rooms = new NodeRooms(
    opts.databasePath === ":memory:" ? null : join(dirname(opts.databasePath), "rooms"),
  );
  const env: AppEnv = {
    ...optional,
    APP_URL: opts.appUrl,
    API_URL: opts.apiUrl,
    DB: db,
    ROOM: rooms.namespace(),
    // The shared app writes the request log (one JSON line per request, room upgrades included).
    LOG_REQUESTS: opts.logRequests ? "1" : "0",
    // Every org here is Enterprise: the license sets how many people, not which features (no billing provider).
    SELF_HOSTED: "1",
  };
  rooms.bind(env);
  // Audit archives go to `audit/` beside the database (none for an in-memory database).
  const archiveDir = opts.databasePath === ":memory:" ? null : join(dirname(opts.databasePath), "audit");
  if (archiveDir) env.AUDIT_ARCHIVE = fileArchive(archiveDir);

  const seatTimer = opts.seatSyncIntervalMs ?? 24 * 60 * 60 * 1000;
  let timer: ReturnType<typeof setInterval> | null = null;
  if (seatTimer > 0)
    timer = setInterval(() => {
      if (env.PADDLE_API_KEY) void syncSeats(env).catch((err) => console.error("seat sync", err));
      void runDailyBatches(() => auditDaily(d1(db), env.AUDIT_ARCHIVE, new Date(), undefined, env)).catch(
        (err) => console.error("audit daily", err),
      );
    }, seatTimer);

  const trustProxy = opts.trustProxy ?? false;
  const server = serve({
    // Per request: the client IP this host vouches for, for the rate limiter (see clientKey in the cloud routes).
    fetch: (req, bindings) =>
      app.fetch(req, { ...env, CLIENT_IP: clientAddress(bindings.incoming as IncomingMessage, trustProxy) }),
    port,
    hostname,
  }) as Server;
  // Room WebSockets: the same API route authenticates the upgrade, then the room takes the socket.
  server.on("upgrade", (incoming: IncomingMessage, socket, head) => {
    // A client that resets mid-handshake must not take the server down with an unhandled socket error.
    socket.on("error", (err) => console.warn(`room upgrade socket: ${err.message}`));
    const request = new Request(new URL(incoming.url ?? "/", `http://${incoming.headers.host ?? hostname}`), {
      headers: Object.entries(incoming.headers).flatMap(([k, v]) =>
        v === undefined ? [] : [[k, Array.isArray(v) ? v.join(", ") : v] as [string, string]],
      ),
    });
    rooms
      .upgrade(incoming, socket, head, async (ROOM) =>
        app.fetch(request, { ...env, ROOM, CLIENT_IP: clientAddress(incoming, trustProxy) }),
      )
      .catch((err) => {
        console.error(`room upgrade: ${String(err)}`);
        socket.destroy();
      });
  });
  const url = `http://${hostname}:${port}`;

  return {
    url,
    env,
    async close() {
      if (timer) clearInterval(timer);
      rooms.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      closeDb();
    },
  };
}

/**
 * The license text from LANEKEEPER_LICENSE, else the file LANEKEEPER_LICENSE_FILE names, else `license.key` beside
 * the database (in the Docker image: /data/license.key). Undefined when there is none.
 */
export function readLicenseText(env: NodeJS.ProcessEnv, databasePath: string): string | undefined {
  if (env.LANEKEEPER_LICENSE?.trim()) return env.LANEKEEPER_LICENSE;
  const file = env.LANEKEEPER_LICENSE_FILE ?? join(dirname(databasePath), "license.key");
  if (existsSync(file)) return readFileSync(file, "utf8");
  if (env.LANEKEEPER_LICENSE_FILE)
    throw new LicenseError(`LANEKEEPER_LICENSE_FILE names ${file}, which doesn't exist`);
  return undefined;
}

/** One line for the start-up log saying what the server runs under. */
export function describeLicense(lic: License): string {
  if (lic.state === "evaluation")
    return `license: none, running as an evaluation (at most ${lic.seats} users). Set LANEKEEPER_LICENSE or put license.key beside the database.`;
  const grace =
    lic.state === "grace"
      ? ` EXPIRED on ${lic.expires}; renew within the grace period`
      : ` until ${lic.expires}`;
  return `license: ${lic.licensee}, ${lic.seats} users,${grace} (${lic.id})`;
}

// CLI entry: `node src/main.ts`.
if (import.meta.url === `file://${process.argv[1]}`) {
  const required = (name: string) => {
    const v = process.env[name];
    if (!v) throw new Error(`${name} is required (see SETUP.md, "Self-hosted server").`);
    return v;
  };
  const databasePath = process.env.DATABASE_PATH ?? "./lanekeeper.sqlite";
  // A license that doesn't verify stops the server: running unlicensed by accident would hide the problem.
  let license: License;
  try {
    license = resolveLicense(readLicenseText(process.env, databasePath));
  } catch (err) {
    console.error(`Lanekeeper server: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
  console.log(describeLicense(license));
  const server = await startServer({
    seatLimit: license.seats,
    databasePath,
    apiUrl: required("API_URL"),
    appUrl: required("APP_URL"),
    env: process.env,
    trustProxy: process.env.TRUST_PROXY === "1",
    logRequests: process.env.LOG_REQUESTS !== "0",
  });
  console.log(`Lanekeeper server listening on ${server.url}`);
  const shutdown = async (signal: string) => {
    console.log(`\n${signal}, shutting down`);
    await server.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}
