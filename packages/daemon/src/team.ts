// Team sync setup shared by the CLI and the daemon: the signed-in token per server, this machine's link of a
// repository to an org, and starting the sync client when both exist and the repository's config enables sync.
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { runGit } from "@lanekeeper/analysis/git";
import { sha256Hex } from "@lanekeeper/protocol/hash";
import { normalizeRemote, repoIdFromRemote } from "@lanekeeper/protocol/ids";
import { z } from "zod";
import type { Engine } from "./engine.ts";
import { daemonPaths } from "./paths.ts";
import { SyncClient, type SyncLink } from "./sync.ts";

export const DEFAULT_API_URL = "https://api.lanekeeper.dev";

export function apiUrl(override?: string): string {
  return (override ?? process.env.LANEKEEPER_API_URL ?? DEFAULT_API_URL).replace(/\/+$/, "");
}

function home(): string {
  return process.env.LANEKEEPER_HOME ?? join(homedir(), ".lanekeeper");
}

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

const LinkSchema = z.object({ apiUrl: z.string().url(), org: z.string(), repoId: z.string() });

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
}

/** Starts team sync when this machine is linked, signed in, and the repository's config enables sync. */
export function startTeamSync(
  engine: Engine,
  opts: { commonDir: string; machineId: string; clientVersion: string; log: (m: string) => void },
): TeamSync {
  const off = (message: string): TeamSync => ({
    status: () => ({ enabled: false, state: "off", message, queued: 0 }),
    stop: () => {},
  });
  let link: SyncLink | null;
  let token: string | undefined;
  try {
    link = readLink(opts.commonDir);
    token = link ? readCredentials().servers[link.apiUrl]?.token : undefined;
  } catch (err) {
    opts.log(`sync: ${err instanceof Error ? err.message : String(err)}`);
    return off(err instanceof Error ? err.message : String(err));
  }
  if (!engine.config.sync.enabled)
    return off("Team sync is off for this repository (sync.enabled in .lanekeeper/config.yml).");
  if (!link) return off("This machine isn't linked to a team: run lk sync on --org <org>.");
  if (!token) return off(`Not signed in to ${link.apiUrl}: run lk login.`);
  // Privacy settings fail closed: sending plain names while hashing was asked for would break a promise.
  if (engine.config.sync.hashedSymbols)
    return off(
      "sync.hashedSymbols isn't supported by this version yet, so sync stays off rather than send plain names.",
    );
  const client = new SyncClient({
    link,
    token,
    machineId: opts.machineId,
    clientVersion: opts.clientVersion,
    engine,
    store: engine.store,
    log: opts.log,
    shareIntents: engine.config.sync.shareIntents,
  });
  engine.onLocalChange = () => client.publish();
  engine.onUsage = () => client.uploadUsageSoon();
  client.start();
  client.uploadUsageSoon();
  const current = link;
  return {
    status: () => ({
      enabled: true,
      state: client.state,
      message:
        client.lastError ??
        (client.state === "online" ? `Syncing with ${current.org}.` : `Connecting to ${current.apiUrl}.`),
      org: current.org,
      repoId: current.repoId,
      queued: engine.store.outboxSize(),
    }),
    stop: () => {
      engine.onLocalChange = null;
      engine.onUsage = null;
      client.stop();
    },
  };
}
