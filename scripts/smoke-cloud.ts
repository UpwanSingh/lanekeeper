// What a stranger can reach on a deployed team service, checked from outside (no account needed): health and
// security headers, sign-in methods, CORS for the dashboard only, dev sign-in refused, unsigned webhooks refused,
// the body limit, signed-out API and room requests refused, the device flow, and the dashboard's own headers.
//
//   node scripts/smoke-cloud.ts https://api.staging.lanekeeper.dev https://app.staging.lanekeeper.dev
const [api, app] = process.argv.slice(2);
if (!api || !app) {
  console.error("usage: node scripts/smoke-cloud.ts <api-url> <app-url>");
  process.exit(2);
}
const failures: string[] = [];
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` (${detail})` : ""}`);
  if (!ok) failures.push(name);
};

const health = await fetch(`${api}/v1/health`);
check("health answers 200 {ok:true}", health.status === 200 && (await health.json()).ok === true);
const h = (name: string) => health.headers.get(name) ?? "";
check("HSTS", /max-age=\d{7,}/.test(h("strict-transport-security")), h("strict-transport-security"));
check("API CSP forbids everything", h("content-security-policy").startsWith("default-src 'none'"));
check("nosniff and no framing", h("x-content-type-options") === "nosniff" && h("x-frame-options") === "DENY");

const config = (await (await fetch(`${api}/v1/auth/config`)).json()) as Record<string, boolean>;
check("dev sign-in is off", config.devLogin === false, JSON.stringify(config));

const preflight = (origin: string) =>
  fetch(`${api}/v1/orgs`, {
    method: "OPTIONS",
    headers: { Origin: origin, "Access-Control-Request-Method": "GET" },
  });
check("CORS allows the dashboard", (await preflight(app)).headers.get("access-control-allow-origin") === app);
const evil = (await preflight("https://evil.example")).headers.get("access-control-allow-origin");
check("CORS refuses other origins", evil !== "https://evil.example" && evil !== "*", String(evil));

const dev = await fetch(`${api}/v1/auth/dev-login`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ githubId: 1, login: "intruder" }),
});
check("dev sign-in refused", dev.status >= 400 && !dev.headers.get("set-cookie"), String(dev.status));

const hook = await fetch(`${api}/v1/webhooks/paddle`, {
  method: "POST",
  headers: { "Content-Type": "application/json", "Paddle-Signature": "ts=1;h1=forged" },
  body: JSON.stringify({ event_type: "subscription.created", data: {} }),
});
check("unsigned Paddle webhook refused", hook.status >= 400, String(hook.status));

const big = await fetch(`${api}/v1/auth/device/start`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: `{"pad":"${"x".repeat(1024 * 1024 + 10)}"}`,
});
check("bodies over 1 MiB refused with 413", big.status === 413, String(big.status));

check("signed-out API request refused", (await fetch(`${api}/v1/orgs`)).status === 401);
// The room route authenticates before any WebSocket upgrade (fetch can't send Upgrade itself).
const room = await fetch(`${api}/v1/repos/r_test/room`);
check("signed-out room refused", room.status === 401, String(room.status));

const start = await fetch(`${api}/v1/auth/device/start`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ clientName: "lanekeeper smoke test" }),
});
const device = (await start.json()) as { device_code?: string; user_code?: string };
check(
  "device flow starts",
  start.status === 200 && !!device.device_code && !!device.user_code,
  String(start.status),
);
if (device.device_code) {
  const poll = await fetch(`${api}/v1/auth/device/poll`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ deviceCode: device.device_code }),
  });
  const body = await poll.text();
  check(
    "device flow waits for approval (no token yet)",
    body.includes("authorization_pending") && !body.includes('"token"'),
    `${poll.status} ${body.slice(0, 80)}`,
  );
}

const page = await fetch(`${app}/`);
const csp = page.headers.get("content-security-policy") ?? "";
check("dashboard serves 200", page.status === 200);
check("dashboard CSP connects only to its API", csp.includes(`connect-src 'self' ${api}`), csp.slice(0, 80));
check(
  "dashboard can't be framed or indexed",
  csp.includes("frame-ancestors 'none'") && /noindex/.test(page.headers.get("x-robots-tag") ?? ""),
);
check("dashboard routes fall back to the app", (await fetch(`${app}/orgs/acme/settings`)).status === 200);

console.log(failures.length ? `\n${failures.length} check(s) failed` : "\nall checks passed");
process.exit(failures.length ? 1 : 0);
