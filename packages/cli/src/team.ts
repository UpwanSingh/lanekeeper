// `lk login`, `lk logout`, `lk whoami`, `lk sync on|off|status`: signing in to the team service (device flow) and
// linking this repository so the daemon syncs lanes with teammates' machines.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { repoLocation } from "@lanekeeper/analysis";
import {
  apiUrl,
  callDaemon,
  DaemonUnavailable,
  NO_SERVER_MESSAGE,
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
import { linkWorkflow } from "./setup.ts";
import { enableInConfig, hashedInConfig } from "./sync-config.ts";

const SERVER_OPTION: CommandDef["options"] extends (infer O)[] | undefined ? O : never = {
  name: "server",
  type: "string",
  description:
    "Team server URL (or LANEKEEPER_API_URL; default: the one server you signed in to). There is no hosted server yet.",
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

/**
 * The --server option's value, else LANEKEEPER_API_URL, else the one server this machine is signed in to (the
 * daemon's own rule, apiUrl). There is no built-in default: no hosted service exists yet, and a default on a domain
 * the project doesn't own would send sign-ins and lane data to whoever registers it.
 */
function serverOf(ctx: Ctx): string {
  try {
    return apiUrl(typeof ctx.values.server === "string" ? ctx.values.server : undefined);
  } catch (err) {
    if (!(err instanceof Error) || err.message !== NO_SERVER_MESSAGE) throw err;
    throw new TeamError(
      "no_server",
      "No team server is configured: there is no hosted Lanekeeper service yet. Pass --server <url> (or set LANEKEEPER_API_URL) for a self-hosted server; after lk login --server <url>, the other team commands use that server.",
    );
  }
}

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
      const signed = await deviceLogin(server, VERSION);
      if (!signed) {
        process.stderr.write("The code expired before it was confirmed. Run lk login again.\n");
        return EXIT.error;
      }
      print(`Signed in to ${server} as ${signed.login}.`);
      return EXIT.ok;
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
    usage: "lk sync on --org <org> | key | plain | intents on|off | off | status",
    summary:
      "Link this repository to a team so lanes on teammates' machines see each other. `lk sync key` turns on hashed sync: names and paths leave this machine hashed with the team's key (.lanekeeper/sync.key; commit it). Hashing then stays on for this clone until `lk sync plain`. `lk sync intents on` shares a one-line intent of your prompts with the team; it is your own choice for this clone, never the repository's.",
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
      // A daemon that can't be stopped keeps its old settings: still fail open, but say so.
      const restart = () => restartDaemon(ctx.cwd);
      if (action === "on") {
        const org = ctx.values.org;
        if (typeof org !== "string") {
          process.stderr.write("usage: lk sync on --org <org>\n");
          return EXIT.error;
        }
        const server = serverOf(ctx);
        const { token } = signedIn(server);
        const linked = await linkRepo(ctx.cwd, server, token, org);
        print(`Linked ${linked.displayName} to ${org}. ${linked.configNote}`);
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
      if (action === "intents") {
        const choice = ctx.positionals[1];
        const link = readLink(commonDir);
        if (choice !== "on" && choice !== "off") {
          print(
            link?.shareIntents
              ? "This clone shares its prompts' intents."
              : "This clone doesn't share intents.",
          );
          return choice === undefined ? EXIT.ok : EXIT.error;
        }
        if (!link) {
          process.stderr.write("This repository isn't linked. Run lk sync on --org <org> first.\n");
          return EXIT.error;
        }
        const { shareIntents: _previous, ...rest } = link;
        writeLink(commonDir, choice === "on" ? { ...rest, shareIntents: true } : rest);
        print(
          choice === "on"
            ? "This clone now shares a one-line intent of each prompt (at most 120 characters) with the team."
            : "This clone no longer shares intents.",
        );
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
        // Only "no daemon" means not running; any other failure is reported as itself.
        const status = await callDaemon(ctx.cwd, "syncStatus", {}, { timeoutMs: 10_000 }).catch(
          (err: unknown) => {
            if (err instanceof DaemonUnavailable) return null;
            throw err;
          },
        );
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

/**
 * The daemon reads the link and sync settings when it starts, so a running one is stopped; the next command starts a
 * fresh one (stopDaemon waits for the old one to let go, or the new one would exit during start-up). A daemon that
 * can't be stopped keeps its old settings: still fail open, but say so.
 */
function restartDaemon(cwd: string): Promise<void> {
  return stopDaemon(cwd).then(
    () => undefined,
    (err: unknown) => {
      process.stderr.write(
        `lanekeeper: could not restart the daemon (${err instanceof Error ? err.message : String(err)}); the new setting applies once it restarts. Run lk daemon stop.\n`,
      );
    },
  );
}

/** Signs in with the device flow: the code the user confirms in the browser. Null when it expired first. */
async function deviceLogin(
  server: string,
  VERSION: string,
): Promise<{ token: string; login: string } | null> {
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
  print(`Open ${c.bold(start.verification_uri_complete)}\nand confirm the code ${c.bold(start.user_code)}.`);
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
      return { token, login: me.user.login };
    } catch (err) {
      if (err instanceof TeamError && err.code === "authorization_pending") continue;
      if (err instanceof TeamError && err.code === "slow_down") {
        interval += 5000;
        continue;
      }
      throw err;
    }
  }
  return null;
}

/** Links this repository to `org` on `server` and records the link for the daemon (then restarts it). */
async function linkRepo(
  cwd: string,
  server: string,
  token: string,
  org: string,
): Promise<{ repoId: string; displayName: string; configNote: string }> {
  const { root, commonDir } = await repoLocation(cwd);
  const { key, displayName } = await repoKey(root);
  const { repo } = await call(
    server,
    `/v1/orgs/${encodeURIComponent(org)}/repos`,
    { method: "POST", token, body: JSON.stringify({ repoKey: key, displayName }) },
    z.object({ repo: z.object({ id: z.string() }) }),
  );
  // Re-linking keeps this clone's own choices: hashed sync (lk sync plain turns it off) and shared intents.
  const previous = readLink(commonDir);
  writeLink(commonDir, {
    apiUrl: server,
    org,
    repoId: repo.id,
    ...(previous?.hashed ? { hashed: previous.hashed } : {}),
    ...(previous?.shareIntents ? { shareIntents: true } : {}),
  });
  const configNote = enableInConfig(root);
  await restartDaemon(cwd);
  return { repoId: repo.id, displayName, configNote };
}

/** A team name the server accepts, from the repository owner's name (`Acme_Corp` → `acme-corp`). */
export function teamSlug(owner: string): string {
  return owner
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 39)
    .replace(/-+$/, "");
}

/**
 * `lk init --team`: everything after the local setup in one step. Signs in if this machine isn't (device flow), picks
 * the team (`--org`, else the only one, else a new one named after the repository's owner, which starts the Team
 * trial), links the repository, and shows the trial and the dashboard link (opened in the browser from a terminal).
 */
export async function teamSetup(ctx: Ctx, VERSION: string): Promise<number> {
  const server = serverOf(ctx);
  let token: string;
  try {
    token = signedIn(server).token;
  } catch {
    const signed = await deviceLogin(server, VERSION);
    if (!signed) {
      process.stderr.write("The code expired before it was confirmed. Run lk init --team again.\n");
      return EXIT.error;
    }
    token = signed.token;
    print(`Signed in to ${server} as ${signed.login}.`);
  }
  const me = await call(server, "/v1/me", { token }, MeSchema);
  let org = typeof ctx.values.org === "string" ? ctx.values.org : undefined;
  if (!org && me.orgs.length > 1) {
    process.stderr.write(
      `You're in several teams; pick one: lk init --team --org <${me.orgs.map((o) => o.slug).join("|")}>\n`,
    );
    return EXIT.error;
  }
  org ??= me.orgs[0]?.slug;
  if (!org) {
    const { root } = await repoLocation(ctx.cwd);
    const owner = (await repoKey(root)).displayName.split("/")[0] ?? me.user.login;
    const slug = teamSlug(owner) || teamSlug(me.user.login);
    try {
      await call(
        server,
        "/v1/orgs",
        { method: "POST", token, body: JSON.stringify({ slug, name: owner }) },
        z.object({ org: z.object({ slug: z.string() }) }),
      );
    } catch (err) {
      if (err instanceof TeamError && err.code === "taken") {
        process.stderr.write(`The team name ${slug} is taken. Pick another: lk init --team --org <name>\n`);
        return EXIT.error;
      }
      throw err;
    }
    org = slug;
    print(`Created the team ${org}.`);
  }
  const linked = await linkRepo(ctx.cwd, server, token, org);
  print(`Linked ${linked.displayName} to ${org}. ${linked.configNote}`);
  const { root, commonDir } = await repoLocation(ctx.cwd);
  const workflow = linkWorkflow(root, commonDir, { apiUrl: server, org });
  if (workflow === "updated")
    print(
      `.github/workflows/lanekeeper.yml now signs in to ${org} with GitHub's own token; no secret needed.`,
    );
  else if (workflow === "custom")
    print(
      `To show pull-request checks on the dashboard without a secret, give the Lanekeeper job \`permissions: id-token: write\` and the Action \`cloud-api-url: ${server}\` and \`cloud-org: ${org}\`.`,
    );
  const billing = await call(
    server,
    `/v1/orgs/${encodeURIComponent(org)}/billing`,
    { token },
    z.object({
      billing: z.object({ status: z.string(), effectivePlan: z.string(), trialEndsAt: z.string().nullish() }),
    }),
  ).catch(() => null);
  if (billing?.billing.status === "trialing" && billing.billing.trialEndsAt)
    print(`Team trial until ${billing.billing.trialEndsAt.slice(0, 10)}.`);
  else if (billing) print(`Plan: ${billing.billing.effectivePlan}.`);
  const config = await call(
    server,
    "/v1/auth/config",
    {},
    z.object({ appUrl: z.string().url().optional() }),
  ).catch(() => null);
  if (config?.appUrl) {
    const url = `${config.appUrl.replace(/\/+$/, "")}/${encodeURIComponent(org)}/repos/${encodeURIComponent(linked.repoId)}`;
    print(`Dashboard: ${url}`);
    if (process.stdout.isTTY && !ctx.json) openInBrowser(url);
  }
  return EXIT.ok;
}

/** Opens a URL in the default browser; best effort, never fails the command. */
function openInBrowser(url: string): void {
  const [cmd, args] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["cmd", ["/c", "start", "", url]]
        : ["xdg-open", [url]];
  const note = (err: unknown) =>
    process.stderr.write(
      `Couldn't open a browser (${err instanceof Error ? err.message : String(err)}); open the link above.\n`,
    );
  try {
    spawn(cmd, args, { stdio: "ignore", detached: true }).on("error", note).unref();
  } catch (err) {
    note(err);
  }
}
