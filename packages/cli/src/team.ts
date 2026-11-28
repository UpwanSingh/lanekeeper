// `lk login`, `lk logout`, `lk whoami`, `lk sync on|off|status`: signing in to the team service (device flow) and
// linking this repository so the daemon syncs lanes with teammates' machines.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { repoLocation } from "@lanekeeper/analysis";
import {
  apiUrl,
  callDaemon,
  readCredentials,
  readLink,
  removeLink,
  removeToken,
  repoKey,
  saveToken,
  stopDaemon,
  writeLink,
} from "@lanekeeper/daemon";
import { z } from "zod";
import { type CommandDef, type Ctx, EXIT, JSON_OPTION } from "./commands.ts";
import { c, print, printJson } from "./output.ts";

const SERVER_OPTION: CommandDef["options"] extends (infer O)[] | undefined ? O : never = {
  name: "server",
  type: "string",
  description: "Team server URL (default https://api.lanekeeper.dev, or LANEKEEPER_API_URL).",
};

const ApiError = z.object({ error: z.object({ code: z.string(), message: z.string() }) });

async function call<T>(
  server: string,
  path: string,
  init: RequestInit & { token?: string },
  schema: z.ZodType<T>,
): Promise<T> {
  const res = await fetch(`${server}${path}`, {
    ...init,
    headers: {
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...(init.token ? { Authorization: `Bearer ${init.token}` } : {}),
    },
  });
  const body: unknown = await res.json().catch(() => ({}));
  if (!res.ok) {
    const e = ApiError.safeParse(body);
    throw new TeamError(
      e.success ? e.data.error.code : `http_${res.status}`,
      e.success ? e.data.error.message : `${server} answered ${res.status}`,
    );
  }
  return schema.parse(body);
}

class TeamError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

const MeSchema = z.object({
  user: z.object({ login: z.string() }),
  orgs: z.array(z.object({ slug: z.string(), name: z.string(), role: z.string() })),
});

function signedIn(server: string): { token: string; login: string } {
  const creds = readCredentials().servers[server];
  if (!creds) throw new TeamError("not_signed_in", `Not signed in to ${server}. Run lk login first.`);
  return creds;
}

/** The --server option's value, or the default server. */
const serverOf = (ctx: Ctx) => apiUrl(typeof ctx.values.server === "string" ? ctx.values.server : undefined);

export const teamCommands = (VERSION: string): CommandDef[] => [
  {
    name: "login",
    usage: "lk login [--server <url>]",
    summary: "Sign in to the team service with a code you confirm in the browser.",
    group: "Team (v1)",
    options: [SERVER_OPTION],
    async run(ctx: Ctx): Promise<number> {
      const server = serverOf(ctx);
      if (server.startsWith("http://") && !/^http:\/\/(localhost|127\.0\.0\.1)(:|$)/.test(server))
        process.stderr.write(`warning: ${server} isn't HTTPS; the token will travel unencrypted.\n`);
      const start = await call(
        server,
        "/v1/auth/device/start",
        { method: "POST", body: JSON.stringify({ clientName: `lanekeeper ${VERSION} on ${hostname()}` }) },
        z.object({
          device_code: z.string(),
          user_code: z.string(),
          verification_uri_complete: z.string(),
          expires_in: z.number(),
          interval: z.number(),
        }),
      );
      print(
        `Open ${c.bold(start.verification_uri_complete)}\nand confirm the code ${c.bold(start.user_code)}.`,
      );
      const deadline = Date.now() + start.expires_in * 1000;
      let interval = start.interval * 1000;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, interval));
        try {
          const { token } = await call(
            server,
            "/v1/auth/device/poll",
            { method: "POST", body: JSON.stringify({ deviceCode: start.device_code }) },
            z.object({ token: z.string() }),
          );
          const me = await call(server, "/v1/me", { token }, MeSchema);
          saveToken(server, token, me.user.login);
          print(`Signed in to ${server} as ${me.user.login}.`);
          return EXIT.ok;
        } catch (err) {
          if (err instanceof TeamError && err.code === "authorization_pending") continue;
          if (err instanceof TeamError && err.code === "slow_down") {
            interval += 5000;
            continue;
          }
          throw err;
        }
      }
      process.stderr.write("The code expired before it was confirmed. Run lk login again.\n");
      return EXIT.error;
    },
  },
  {
    name: "logout",
    usage: "lk logout [--server <url>]",
    summary: "Forget this machine's token for the team service.",
    group: "Team (v1)",
    options: [SERVER_OPTION],
    async run(ctx: Ctx): Promise<number> {
      const server = serverOf(ctx);
      print(removeToken(server) ? `Signed out of ${server}.` : `Not signed in to ${server}.`);
      return EXIT.ok;
    },
  },
  {
    name: "whoami",
    usage: "lk whoami [--server <url>] [--json]",
    summary: "Show the signed-in account and its organizations.",
    group: "Team (v1)",
    options: [SERVER_OPTION, JSON_OPTION],
    async run(ctx: Ctx): Promise<number> {
      const server = serverOf(ctx);
      const me = await call(server, "/v1/me", { token: signedIn(server).token }, MeSchema);
      if (ctx.json) printJson(me);
      else {
        print(`${me.user.login} on ${server}`);
        for (const o of me.orgs) print(`  ${o.slug} (${o.role})`);
      }
      return EXIT.ok;
    },
  },
  {
    name: "sync",
    usage: "lk sync on --org <org> | key | plain | off | status",
    summary:
      "Link this repository to a team so lanes on teammates' machines see each other. `lk sync key` turns on hashed sync: names and paths leave this machine hashed with the team's key (.lanekeeper/sync.key; commit it). Hashing then stays on for this clone until `lk sync plain`.",
    group: "Team (v1)",
    options: [
      { name: "org", type: "string", description: "The team (organization) to sync with." },
      SERVER_OPTION,
      JSON_OPTION,
    ],
    async run(ctx: Ctx): Promise<number> {
      const action = ctx.positionals[0] ?? "status";
      const { root, commonDir } = await repoLocation(ctx.cwd);
      // The daemon reads these settings when it starts, so a running one is stopped; the next command starts a
      // fresh one (stopDaemon waits for the old one to let go, or the new one would exit during start-up).
      const restart = () => stopDaemon(ctx.cwd).catch(() => undefined);
      if (action === "on") {
        const org = ctx.values.org;
        if (typeof org !== "string") {
          process.stderr.write("usage: lk sync on --org <org>\n");
          return EXIT.error;
        }
        const server = serverOf(ctx);
        const { token } = signedIn(server);
        const { key, displayName } = await repoKey(root);
        const { repo } = await call(
          server,
          `/v1/orgs/${encodeURIComponent(org)}/repos`,
          { method: "POST", token, body: JSON.stringify({ repoKey: key, displayName }) },
          z.object({ repo: z.object({ id: z.string() }) }),
        );
        // Re-linking keeps hashed sync on if this clone had it (lk sync plain turns it off).
        const hashed = readLink(commonDir)?.hashed;
        writeLink(commonDir, { apiUrl: server, org, repoId: repo.id, ...(hashed ? { hashed } : {}) });
        const configNote = enableInConfig(root);
        await restart();
        print(`Linked ${displayName} to ${org}. ${configNote}`);
        return EXIT.ok;
      }
      if (action === "key") {
        const file = join(root, ".lanekeeper", "sync.key");
        if (existsSync(file)) print("This repository already has a sync key (.lanekeeper/sync.key).");
        else {
          mkdirSync(dirname(file), { recursive: true });
          writeFileSync(file, `${randomBytes(32).toString("hex")}\n`);
          print(
            "Created .lanekeeper/sync.key. Commit it: every teammate needs the same key, and the server never sees it.",
          );
        }
        const note = hashedInConfig(root);
        if (note) print(note);
        await restart();
        return EXIT.ok;
      }
      if (action === "plain") {
        const link = readLink(commonDir);
        if (!link?.hashed) print("This clone doesn't sync hashed names.");
        else {
          const { hashed: _hashed, ...plain } = link;
          writeLink(commonDir, plain);
          print(
            "This clone may sync plain names again: they're sent once sync.hashedSymbols is off in the checked-out .lanekeeper/config.yml.",
          );
        }
        await restart();
        return EXIT.ok;
      }
      if (action === "off") {
        print(
          removeLink(commonDir)
            ? "This machine no longer syncs this repository."
            : "This repository wasn't linked.",
        );
        await restart();
        return EXIT.ok;
      }
      if (action === "status") {
        const link = readLink(commonDir);
        const status = await callDaemon(ctx.cwd, "syncStatus", {}, { timeoutMs: 10_000 }).catch(() => null);
        if (ctx.json) printJson({ link, status });
        else if (status)
          print(
            `${status.state}: ${status.message}${status.queued ? ` (${status.queued} changes waiting)` : ""}`,
          );
        else
          print(
            link
              ? `Linked to ${link.org}; the daemon isn't running.`
              : "Not linked. Run lk sync on --org <org>.",
          );
        return EXIT.ok;
      }
      process.stderr.write("usage: lk sync on --org <org> | key | plain | off | status\n");
      return EXIT.error;
    },
  },
];

/** Turns `sync.hashedSymbols` on in .lanekeeper/config.yml; says what it did. */
function hashedInConfig(root: string): string {
  const file = join(root, ".lanekeeper", "config.yml");
  const byHand = "Set sync.hashedSymbols: true in .lanekeeper/config.yml and commit it with the key.";
  if (!existsSync(file)) return `${byHand} (Run lk init first.)`;
  const text = readFileSync(file, "utf8");
  if (/^\s+hashedSymbols:\s*true\s*(#.*)?$/m.test(text)) return "";
  let next: string;
  if (/^\s+hashedSymbols:/m.test(text))
    next = text.replace(/^(\s+)hashedSymbols:.*$/m, "$1hashedSymbols: true");
  else if (/^sync:\s*(#.*)?$/m.test(text))
    next = text.replace(/^sync:.*$/m, (line) => `${line}\n  hashedSymbols: true`);
  // A `sync:` written another way (`sync: {enabled: true}`) is left to the user rather than risk breaking it.
  else if (/^sync:/m.test(text)) return byHand;
  else next = `${text.endsWith("\n") ? text : `${text}\n`}sync:\n  hashedSymbols: true\n`;
  writeFileSync(file, next);
  return "Turned on sync.hashedSymbols in .lanekeeper/config.yml: commit it with the key.";
}

/** Turns `sync.enabled` on in .lanekeeper/config.yml when the file doesn't decide yet; says what it did. */
function enableInConfig(root: string): string {
  const file = join(root, ".lanekeeper", "config.yml");
  if (!existsSync(file)) return "Set sync.enabled: true in .lanekeeper/config.yml (run lk init first).";
  const text = readFileSync(file, "utf8");
  if (/^sync:/m.test(text))
    return /^\s+enabled:\s*true/m.test(text)
      ? ""
      : "Set sync.enabled: true in .lanekeeper/config.yml to start syncing.";
  writeFileSync(file, `${text.endsWith("\n") ? text : `${text}\n`}sync:\n  enabled: true\n`);
  return "Turned on sync.enabled in .lanekeeper/config.yml: commit it so teammates sync too.";
}
