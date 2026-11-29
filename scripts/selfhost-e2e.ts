// Self-host end to end (the M13 gate, PLAN.md §33): starts docker-compose.yml, signs two machines in with the
// real CLI (`lk login`, device flow, approved from a local dev session), links the same repository on each
// (`lk sync on`), and expects each machine's `lk status` to show the other's lane and the R2 clash through the
// self-hosted room. Needs Docker; removes the containers, volume and temporary files it made.
//
//   node scripts/selfhost-e2e.ts            (PORT=18080 by default)
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const BIN = join(root, "packages/cli/src/bin.ts");
// biome-ignore lint/suspicious/noUndeclaredEnvVars: run directly with node, not through turbo
const port = Number(process.env.PORT ?? 18080);
const api = `http://localhost:${port}`;
const project = "lk-selfhost-e2e";
const work = realpathSync(mkdtempSync(join(tmpdir(), "lk-selfhost-e2e-")));
const AUTH = "export function login(user: string): boolean {\n  return user.length > 0;\n}\n";

const composeEnv = {
  ...process.env,
  PORT: String(port),
  API_URL: api,
  APP_URL: "http://localhost:4321",
  DEV_LOGIN: "1",
};
const compose = (...args: string[]) =>
  execFileSync("docker", ["compose", "-p", project, ...args], {
    cwd: root,
    env: composeEnv,
    stdio: "inherit",
  });
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: "pipe" }).trim();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** One developer machine: its own LANEKEEPER_HOME (machine id, credentials). */
function machine(name: string) {
  const home = join(work, `${name}-home`);
  const env = { ...process.env, LANEKEEPER_HOME: home, LANEKEEPER_API_URL: api, NO_COLOR: "1" };
  const lk = (cwd: string, ...args: string[]) =>
    execFileSync(process.execPath, [BIN, ...args], { cwd, env, encoding: "utf8", stdio: "pipe" });
  return { name, home, env, lk };
}

async function devSession(): Promise<(method: string, path: string, body?: unknown) => Promise<Response>> {
  // Dev sign-in only answers loopback clients, and through Docker's port mapping the server sees the bridge
  // address, so sign in from inside the container; the session cookie then works from here.
  const script = `fetch("http://127.0.0.1:8080/v1/auth/dev-login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ githubId: 9001, login: "dana" }) }).then(async (r) => { if (!r.ok) { console.error("dev-login: " + r.status + " " + (await r.text())); process.exit(1); } console.log(JSON.stringify({ cookie: (r.headers.get("set-cookie") ?? "").split(";")[0], body: await r.json() })); })`;
  const out = execFileSync(
    "docker",
    ["compose", "-p", project, "exec", "-T", "server", "node", "-e", script],
    {
      cwd: root,
      env: composeEnv,
      encoding: "utf8",
    },
  );
  const signedIn = JSON.parse(out) as { cookie: string; body: { csrf: string } };
  const cookie = signedIn.cookie;
  const { csrf } = signedIn.body;
  return (method, path, body) =>
    fetch(`${api}${path}`, {
      method,
      headers: { Cookie: cookie, "X-CSRF-Token": csrf, "Content-Type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
}

/** `lk login` on a machine, approving its device code from the browser session. */
async function login(m: ReturnType<typeof machine>, session: Awaited<ReturnType<typeof devSession>>) {
  const child: ChildProcess = spawn(process.execPath, [BIN, "login"], {
    env: m.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout?.on("data", (d: Buffer) => (out += d.toString()));
  child.stderr?.on("data", (d: Buffer) => (out += d.toString()));
  for (let i = 0; i < 200 && !/code [A-Z2-9]{4}-[A-Z2-9]{4}/.test(out); i++) await sleep(50);
  const code = /code ([A-Z2-9]{4}-[A-Z2-9]{4})/.exec(out)?.[1];
  if (!code) throw new Error(`${m.name}: lk login printed no code:\n${out}`);
  const approved = await session("POST", "/v1/auth/device/approve", { userCode: code });
  if (!approved.ok) throw new Error(`approve: ${approved.status} ${await approved.text()}`);
  const exit = await new Promise<number | null>((resolve) => child.on("close", resolve));
  if (exit !== 0) throw new Error(`${m.name}: lk login exited ${exit}:\n${out}`);
}

async function until(what: string, check: () => boolean, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await sleep(250);
  }
}

const machines = [machine("mac-a"), machine("mac-b")];
const repos: string[] = [];
try {
  compose("up", "-d", "--build", "--wait");
  console.log(`self-host up at ${api}`);
  const session = await devSession();
  const org = await session("POST", "/v1/orgs", { slug: "acme", name: "Acme" });
  if (!org.ok) throw new Error(`create org: ${org.status} ${await org.text()}`);

  // The shared repository: machine A's clone is the origin of machine B's; both name the same remote.
  const a = join(work, "mac-a"),
    b = join(work, "mac-b");
  execFileSync("git", ["init", "-q", "-b", "main", a]);
  execFileSync("sh", ["-c", `mkdir -p src .lanekeeper && cat > src/auth.ts`], { cwd: a, input: AUTH });
  writeFileSync(join(a, ".lanekeeper/config.yml"), "base: main\n");
  git(a, "add", "-A");
  git(a, "-c", "user.name=e2e", "-c", "user.email=e2e@lanekeeper.dev", "commit", "-qm", "init");
  git(work, "clone", "-q", a, b);
  git(a, "remote", "add", "origin", "git@github.com:acme/app.git");
  git(b, "remote", "set-url", "origin", "git@github.com:acme/app.git");
  git(a, "worktree", "add", "-q", "-b", "moscow", join(work, "mac-a-moscow"));
  git(b, "worktree", "add", "-q", "-b", "berlin", join(work, "mac-b-berlin"));
  writeFileSync(
    join(work, "mac-a-moscow/src/auth.ts"),
    AUTH.replace("login(user: string)", "login(user: string, remember: boolean)"),
  );
  writeFileSync(
    join(work, "mac-b-berlin/src/report.ts"),
    'import { login } from "./auth";\nexport const r = () => login("x");\n',
  );
  repos.push(a, b);

  for (const [m, repo] of [
    [machines[0]!, a],
    [machines[1]!, b],
  ] as const) {
    await login(m, session);
    console.log(`${m.name}: ${m.lk(repo, "whoami").trim()}`);
    console.log(`${m.name}: ${m.lk(repo, "sync", "on", "--org", "acme").trim()}`);
    m.lk(repo, "status");
  }
  for (const [m, repo] of [
    [machines[0]!, a],
    [machines[1]!, b],
  ] as const)
    await until(`${m.name} online`, () => m.lk(repo, "sync", "status").startsWith("online"));

  // Each machine sees the other's lane and the R2 clash, through the self-hosted room only.
  const [ma, mb] = machines as [ReturnType<typeof machine>, ReturnType<typeof machine>];
  let statusB = "",
    statusA = "";
  await until("machine B sees moscow's signature break", () => {
    statusB = mb.lk(join(work, "mac-b-berlin"), "status");
    return /R2 SIGNATURE_BREAK/.test(statusB) && /moscow \(dana\)/.test(statusB);
  });
  await until("machine A sees the clash too", () => {
    statusA = ma.lk(join(work, "mac-a-moscow"), "status");
    return /R2 SIGNATURE_BREAK/.test(statusA) && /berlin \(dana\)/.test(statusA);
  });
  console.log(`--- mac-b lk status\n${statusB}--- mac-a lk status\n${statusA}`);
  const overview = (await (await session("GET", "/v1/orgs/acme/overview")).json()) as {
    repos: { display_name: string; live: unknown }[];
  };
  console.log(`dashboard overview: ${JSON.stringify(overview.repos.map((r) => [r.display_name, r.live]))}`);
  console.log("self-host e2e: ok");
} finally {
  for (const [i, repo] of repos.entries()) {
    try {
      machines[i]!.lk(repo, "daemon", "stop");
    } catch (err) {
      console.warn(`daemon stop in ${repo}: ${String(err)}`);
    }
  }
  try {
    compose("down", "-v");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
