// Team sync setup shared by the CLI and the daemon: the signed-in token per server, this machine's link of a
// repository to an org, and starting the sync client when both exist and the repository's config enables sync.
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { runGit } from "@lanekeeper/analysis/git";
import { createHasher, type Hasher } from "@lanekeeper/protocol";
import { sha256Hex } from "@lanekeeper/protocol/hash";
import { normalizeRemote, repoIdFromRemote } from "@lanekeeper/protocol/ids";
import { z } from "zod";
import { type Engine, loadConfig } from "./engine.ts";
import { daemonPaths, lanekeeperHome } from "./paths.ts";
import { SyncClient, type SyncLink } from "./sync.ts";

export const NO_SERVER_MESSAGE =
  "No team server configured: pass --server <url> or set LANEKEEPER_API_URL (the hosted Lanekeeper service isn't open yet).";

/**
 * The team server: the override (`--server`), else LANEKEEPER_API_URL, else the one server this machine is signed
 * in to. There is no default: no hosted service runs on a domain Lanekeeper owns yet, and a token or lane data
 * must never go to a server nobody chose.
 */
export function apiUrl(override?: string): string {
  const chosen = override || process.env.LANEKEEPER_API_URL || onlySignedInServer();
  if (!chosen) throw new Error(NO_SERVER_MESSAGE);
  return trimSlashes(chosen);
}

function onlySignedInServer(): string | undefined {
  const servers = Object.keys(readCredentials().servers);
  return servers.length === 1 ? servers[0] : undefined;
}

/** `url` without trailing slashes (a loop, not a regex: linear on any input). */
export function trimSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url[end - 1] === "/") end--;
  return url.slice(0, end);
}

const home = lanekeeperHome;

// ---- credentials: one API token per server, in a file only the user can read

const CredentialsSchema = z.object({
  servers: z.record(z.string(), z.object({ token: z.string(), login: z.string() })).default({}),
});
type Credentials = z.infer<typeof CredentialsSchema>;

export function credentialsPath(): string {
  return join(home(), "credentials.json");
}

export function readCredentials(): Credentials {
  const file = credentialsPath();
  if (!existsSync(file)) return { servers: {} };
  const parsed = CredentialsSchema.safeParse(JSON.parse(readFileSync(file, "utf8")));
  if (!parsed.success) throw new Error(`${file} is damaged; run lk logout and lk login again`);
  return parsed.data;
}

function writeCredentials(c: Credentials): void {
  const file = credentialsPath();
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${JSON.stringify(c, null, 2)}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
}

export function saveToken(server: string, token: string, login: string): void {
  const c = readCredentials();
  c.servers[server] = { token, login };
  writeCredentials(c);
}

export function removeToken(server: string): boolean {
  const c = readCredentials();
  if (!c.servers[server]) return false;
  delete c.servers[server];
  writeCredentials(c);
  return true;
}

// ---- this machine's link of the repository to an org

const LinkSchema = z.object({
  apiUrl: z.string().url(),
  org: z.string(),
  repoId: z.string(),
  hashed: z
    .string()
    .regex(/^[0-9a-f]{16}$/)
    .optional(),
  shareIntents: z.boolean().optional(),
});

export function linkPath(commonDir: string): string {
  return join(daemonPaths(commonDir).stateDir, "sync.json");
}

export function readLink(commonDir: string): SyncLink | null {
  const file = linkPath(commonDir);
  if (!existsSync(file)) return null;
  const parsed = LinkSchema.safeParse(JSON.parse(readFileSync(file, "utf8")));
  if (!parsed.success) throw new Error(`${file} is damaged; run lk sync off and lk sync on again`);
  return parsed.data;
}

export function writeLink(commonDir: string, link: SyncLink): void {
  const file = linkPath(commonDir);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${JSON.stringify(link, null, 2)}\n`, { mode: 0o600 });
}

export function removeLink(commonDir: string): boolean {
  const file = linkPath(commonDir);
  if (!existsSync(file)) return false;
  rmSync(file);
  return true;
}

/**
 * The repository's key in the cloud: a hash of the normalized `origin` URL, so every clone links to the same repo
 * and the server never learns the remote. Without an origin, the hash of the first commit.
 */
export async function repoKey(repoRoot: string): Promise<{ key: string; displayName: string }> {
  const origin = await runGit(["remote", "get-url", "origin"], { cwd: repoRoot, okCodes: [0, 2, 128] });
  const url = origin.exitCode === 0 ? origin.stdout.trim() : "";
  if (url)
    return { key: repoIdFromRemote(url), displayName: normalizeRemote(url).split("/").slice(-2).join("/") };
  const first = await runGit(["rev-list", "--max-parents=0", "HEAD"], { cwd: repoRoot });
  return {
    key: sha256Hex(first.stdout.trim().split("\n")[0] ?? ""),
    displayName: repoRoot.split("/").pop() ?? "repository",
  };
}

// ---- the daemon side

export interface TeamSync {
  status(): {
    enabled: boolean;
    state: string;
    message: string;
    org?: string;
    repoId?: string;
    queued: number;
  };
  stop(): void;
  /** The settings it started with (teamSyncMode); the daemon restarts sync when they change. */
  mode: string | null;
}

/**
 * What team sync depends on in the repository: the `sync` settings and the key. Read fresh, so a teammate who pulls
 * a new key or setting gets it without restarting the daemon (it checks this every 30 s).
 */
export function teamSyncMode(repoRoot: string): string | null {
  const { config, error } = loadConfig(repoRoot);
  // A config file that doesn't parse (say, half-saved) keeps sync as it is rather than turn it off and on.
  if (error) return null;
  let key: string | null = null;
  try {
    key = readSyncKey(repoRoot);
  } catch (err) {
    key = `unreadable: ${String(err)}`;
  }
  return JSON.stringify([config.sync, key ? sha256Hex(key) : null]);
}

/** Starts team sync when this machine is linked, signed in, and the repository's config enables sync. */
export function startTeamSync(
  engine: Engine,
  opts: { commonDir: string; machineId: string; clientVersion: string; log: (m: string) => void },
): TeamSync {
  const mode = teamSyncMode(engine.repoRoot);
  const sync = loadConfig(engine.repoRoot).config.sync;
  const off = (message: string): TeamSync => {
    // Without team sync there's no current view of other repositories: drop the cached one, so no R11 is raised
    // from what another repository used weeks ago (offline with sync on keeps it; that path never gets here).
    void engine
      .setConsumers([], false)
      .catch((err: unknown) => opts.log(`sync: clearing consumers in other repositories: ${String(err)}`));
    return { status: () => ({ enabled: false, state: "off", message, queued: 0 }), stop: () => {}, mode };
  };
  let link: SyncLink | null;
  let token: string | undefined;
  try {
    link = readLink(opts.commonDir);
    token = link ? readCredentials().servers[link.apiUrl]?.token : undefined;
  } catch (err) {
    opts.log(`sync: ${err instanceof Error ? err.message : String(err)}`);
    return off(err instanceof Error ? err.message : String(err));
  }
  if (!sync.enabled)
    return off("Team sync is off for this repository (sync.enabled in .lanekeeper/config.yml).");
  if (!link) return off("This machine isn't linked to a team: run lk sync on --org <org>.");
  if (!token) return off(`Not signed in to ${link.apiUrl}: run lk login.`);
  // Privacy settings fail closed: without the team key, nothing is sent rather than plain names.
  let hasher: Hasher | null = null;
  if (sync.hashedSymbols) {
    try {
      const key = readSyncKey(engine.repoRoot);
      if (!key)
        return off(
          "sync.hashedSymbols is on but .lanekeeper/sync.key is missing: run lk sync key and commit the file, so every teammate hashes names the same way.",
        );
      hasher = createHasher(key);
    } catch (err) {
      opts.log(`sync: .lanekeeper/sync.key: ${err instanceof Error ? err.message : String(err)}`);
      return off(`.lanekeeper/sync.key: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  // Once this clone has synced hashed names, checking out a branch from before hashing doesn't send plain ones.
  if (!hasher && link.hashed)
    return off(
      "This clone syncs hashed names, but the checked-out .lanekeeper/config.yml doesn't turn hashing on (sync.hashedSymbols and .lanekeeper/sync.key). Sync stays off rather than send plain names; run lk sync plain to send plain names again.",
    );
  if (hasher && link.hashed !== hasher.fingerprint) {
    link = { ...link, hashed: hasher.fingerprint };
    try {
      writeLink(opts.commonDir, link);
    } catch (err) {
      return off(`could not record hashed sync in ${linkPath(opts.commonDir)}: ${String(err)}`);
    }
  }
  engine.setHashing(hasher);
  // Messages queued under another mode (plain before hashing was turned on, or an old key) are never sent.
  const keyMode = hasher?.fingerprint ?? "plain";
  if ((engine.store.getMeta("sync.mode") ?? "plain") !== keyMode) {
    if (engine.store.outboxSize())
      opts.log(`sync: dropping ${engine.store.outboxSize()} changes queued under the old sync key`);
    engine.store.clearOutbox();
  }
  engine.store.setMeta("sync.mode", keyMode);
  const client = new SyncClient({
    link,
    token,
    machineId: opts.machineId,
    clientVersion: opts.clientVersion,
    engine,
    store: engine.store,
    log: opts.log,
    shareIntents: shareIntents(engine.repoRoot, sync.shareIntents, link, opts.log),
    ...(hasher ? { hasher } : {}),
  });
  engine.onLocalChange = () => client.publish();
  engine.onUsage = () => client.uploadUsageSoon();
  engine.onBaseMoved = () => client.uploadSurfaceSoon();
  client.start();
  client.uploadUsageSoon();
  client.uploadSurfaceSoon();
  const current = link;
  return {
    status: () => ({
      enabled: true,
      state: client.state,
      message:
        client.lastError ??
        (client.state === "online"
          ? `Syncing with ${current.org}${hasher ? ", names and paths hashed" : ""}.${mismatchNote(client.otherKeyLanes, hasher)}`
          : `Connecting to ${current.apiUrl}.`),
      org: current.org,
      repoId: current.repoId,
      queued: engine.store.outboxSize(),
    }),
    stop: () => {
      engine.onLocalChange = null;
      engine.onUsage = null;
      client.stop();
      engine.setHashing(null);
      // Other machines' lanes, change sets and claims go with the connection.
      engine
        .setRemote({ lanes: [], changeSets: [], claims: [] })
        .catch((err: unknown) => opts.log(`sync: clearing other machines' state: ${String(err)}`));
    },
    mode,
  };
}

/** Repositories whose ignored `sync.shareIntents` was already logged by this daemon. */
const ignoredShareIntents = new Set<string>();

/**
 * Whether sessions' intents (the start of each prompt) are sent to the team: only when this developer opted in
 * on this machine (`shareIntents` in the clone's sync link, outside the repository). The committed config can't
 * turn it on: a merged change or a checked-out branch would otherwise start sending everyone's prompts.
 */
export function shareIntents(
  repoRoot: string,
  repoSetting: boolean,
  link: SyncLink,
  log: (m: string) => void,
): boolean {
  if (repoSetting && !link.shareIntents && !ignoredShareIntents.has(repoRoot)) {
    ignoredShareIntents.add(repoRoot);
    log(
      "sync: sync.shareIntents in .lanekeeper/config.yml is ignored; sharing your prompts' intents is your own choice, made on this machine (shareIntents in the sync link).",
    );
  }
  return link.shareIntents === true;
}

/** Says why some teammates' lanes are left out: they sync with another key, or with plain names. */
function mismatchNote(lanes: number, hasher: Hasher | null): string {
  if (!lanes) return "";
  const which = lanes === 1 ? "1 lane on another machine is" : `${lanes} lanes on other machines are`;
  const how = hasher ? "with another sync key or with plain names" : "with hashed names";
  return ` ${which} synced ${how}, so clashes with them can't be seen. Everyone needs the committed .lanekeeper/sync.key and sync.hashedSymbols setting; the daemon picks up a change within a minute.`;
}

/** The team's hashing key (`.lanekeeper/sync.key`, committed): hex on its own line; null when there is none. */
export function readSyncKey(repoRoot: string): string | null {
  try {
    return readFileSync(join(repoRoot, ".lanekeeper", "sync.key"), "utf8").trim() || null;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}
