// Runs the Worker locally in workerd (wrangler's test harness) with the D1 schema applied, and gives tests
// signed-in users, API tokens and room WebSockets.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createTestHarness, unstable_splitSqlQuery } from "wrangler";

/** The bindings tests use (the Worker's own types are for the Workers runtime). */
interface TestEnv {
  DB: {
    prepare(sql: string): {
      run(): Promise<unknown>;
      bind(...params: unknown[]): { run(): Promise<unknown> };
    };
  };
}

const root = `${join(import.meta.dirname, "..")}/`;

export interface Cloud {
  url: string;
  close(): Promise<void>;
  /** Signs a (made-up) GitHub user in; returns their session cookie and CSRF token. */
  signIn(githubId: number, login: string): Promise<Session>;
  env(): Promise<TestEnv>;
  /** Gives an org a paid plan (an active subscription row), as Paddle's webhook would. */
  setPlan(slug: string, plan: "team" | "enterprise"): Promise<void>;
}

export interface Session {
  cookie: string;
  csrf: string;
  userId: string;
  call(method: string, path: string, body?: unknown): Promise<Response>;
}

/** Starts the Worker; `vars` adds test configuration (mock Paddle/Slack URLs, secrets). */
export async function startCloud(vars: Record<string, string> = {}): Promise<Cloud> {
  const server = createTestHarness({
    workers: [{ configPath: `${root}wrangler.jsonc`, vars: { DEV_LOGIN: "1", LOG_REQUESTS: "0", ...vars } }],
  });
  const { url } = await server.listen();
  const worker = server.getWorker();
  const env = (await worker.getEnv()) as TestEnv;
  for (const file of readdirSync(`${root}migrations`).sort())
    for (const stmt of unstable_splitSqlQuery(readFileSync(`${root}migrations/${file}`, "utf8")))
      await env.DB.prepare(stmt).run();
  const base = url.toString().replace(/\/$/, "");
  return {
    url: base,
    close: () => server.close(),
    env: async () => (await worker.getEnv()) as TestEnv,
    async setPlan(slug, plan) {
      const now = new Date().toISOString();
      await env.DB.prepare(
        `INSERT INTO subscriptions (org_id, provider, provider_sub_id, status, plan, seats, updated_at, last_event_at)
         SELECT id, 'test', 'sub_' || id, 'active', ?, 1, ?, ? FROM orgs WHERE slug = ?
         ON CONFLICT (org_id) DO UPDATE SET status = 'active', plan = excluded.plan`,
      )
        .bind(plan, now, now, slug)
        .run();
    },
    async signIn(githubId, login) {
      const res = await fetch(`${base}/v1/auth/dev-login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ githubId, login }),
      });
      if (!res.ok) throw new Error(`dev-login ${res.status}: ${await res.text()}`);
      const cookie = (res.headers.get("set-cookie") ?? "").split(";")[0]!;
      const { csrf, user } = (await res.json()) as { csrf: string; user: { id: string } };
      return {
        cookie,
        csrf,
        userId: user.id,
        call: (method, path, body) =>
          fetch(`${base}${path}`, {
            method,
            headers: {
              Cookie: cookie,
              "X-CSRF-Token": csrf,
              ...(body ? { "Content-Type": "application/json" } : {}),
            },
            ...(body ? { body: JSON.stringify(body) } : {}),
          }),
      };
    },
  };
}

/** Bearer-authenticated JSON call. */
export function api(
  cloud: Cloud,
  token: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<Response> {
  return fetch(`${cloud.url}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}
