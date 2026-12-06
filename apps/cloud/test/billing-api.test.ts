// Billing through the real Worker: signed Paddle webhooks drive the subscription state machine; checkout and
// portal URLs come from a mock Paddle API.
import { createHmac } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Cloud, type Session, startCloud } from "./harness.ts";

// The events below were written for late November 2026, and the billing state compares grace periods and renewals
// with the real clock, so fixed dates age out (the past-due grace of 2026-12-02 did). They are moved by whole days so
// the past-due event lands about a day before now, keeping its seven-day grace ahead; times of day and the order and
// spacing of events stay as written.
const DAY = 24 * 60 * 60 * 1000;
const SHIFT = Math.max(0, Math.floor((Date.now() - Date.parse("2026-11-25T12:00:00Z")) / DAY) - 1) * DAY;
const at = (iso: string) => new Date(Date.parse(iso) + SHIFT).toISOString();

import { type MockServer, mockServer } from "./mock-server.ts";

const SECRET = "pdl_ntfset_test_secret";
let cloud: Cloud;
let paddleApi: MockServer;
let owner: Session;
let orgId: string;

beforeAll(async () => {
  paddleApi = await mockServer((r) => {
    if (r.path === "/transactions")
      return {
        status: 201,
        body: { data: { id: "txn_1", checkout: { url: "https://pay.example.com/?_ptxn=txn_1" } } },
      };
    if (r.path.endsWith("/portal-sessions"))
      return {
        status: 201,
        body: { data: { urls: { general: { overview: "https://customer.paddle.com/portal/x" } } } },
      };
    return { status: 404, body: {} };
  });
  cloud = await startCloud({
    PADDLE_API_URL: paddleApi.url,
    PADDLE_API_KEY: "pdl_sdbx_apikey_test",
    PADDLE_WEBHOOK_SECRET: SECRET,
    PADDLE_PRICE_TEAM_MONTH: "pri_team_month",
    PADDLE_PRICE_TEAM_YEAR: "pri_team_year",
  });
  owner = await cloud.signIn(6001, "bea");
  orgId = (
    (await (await owner.call("POST", "/v1/orgs", { slug: "bills", name: "Bills" })).json()) as {
      org: { id: string };
    }
  ).org.id;
}, 120_000);
afterAll(async () => {
  await cloud?.close();
  await paddleApi?.close();
});

let n = 0;
function webhook(
  eventType: string,
  occurredAt: string,
  data: Record<string, unknown>,
  opts: { secret?: string; eventId?: string } = {},
) {
  const body = JSON.stringify({
    event_id: opts.eventId ?? `evt_${++n}`,
    event_type: eventType,
    occurred_at: occurredAt,
    notification_id: `ntf_${n}`,
    data,
  });
  const ts = Math.floor(Date.now() / 1000);
  const h1 = createHmac("sha256", opts.secret ?? SECRET)
    .update(`${ts}:${body}`)
    .digest("hex");
  return fetch(`${cloud.url}/v1/webhooks/paddle`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Paddle-Signature": `ts=${ts};h1=${h1}` },
    body,
  });
}
const subscription = (status: string, quantity = 3) => ({
  id: "sub_1",
  status,
  customer_id: "ctm_1",
  custom_data: { org_id: orgId },
  items: [{ quantity, price: { id: "pri_team_month" } }],
  current_billing_period: { ends_at: at("2026-12-25T00:00:00Z") },
});
const billing = async () =>
  (
    (await (await owner.call("GET", "/v1/orgs/bills/billing")).json()) as {
      billing: { status: string; effectivePlan: string; seats: number; graceUntil: string | null };
    }
  ).billing;

describe("billing", () => {
  it("rejects webhooks with a bad signature", async () => {
    expect(
      (
        await webhook("subscription.created", at("2026-11-25T10:00:00Z"), subscription("active"), {
          secret: "wrong",
        })
      ).status,
    ).toBe(401);
  });

  it("follows the subscription through Paddle's events, once each, in occurred_at order", async () => {
    // The org opens a checkout here (transaction txn_1); the subscription it creates is bound to the org.
    expect((await owner.call("POST", "/v1/orgs/bills/billing/checkout", { interval: "month" })).status).toBe(
      200,
    );
    expect(
      (
        await webhook(
          "subscription.created",
          at("2026-11-25T10:00:00Z"),
          { ...subscription("active"), transaction_id: "txn_1" },
          { eventId: "evt_created" },
        )
      ).status,
    ).toBe(200);
    expect(await billing()).toMatchObject({ status: "active", effectivePlan: "team", seats: 3 });
    // A redelivery changes nothing; an older event arriving late is ignored.
    expect(
      await (
        await webhook(
          "subscription.created",
          at("2026-11-25T10:00:00Z"),
          { ...subscription("active"), transaction_id: "txn_1" },
          { eventId: "evt_created" },
        )
      ).json(),
    ).toMatchObject({ duplicate: true });
    await webhook("subscription.updated", at("2026-11-25T12:00:00Z"), subscription("past_due"));
    // An older update (different price) is stale: it must not revert status, seats, or the stored price id.
    const stale = await webhook("subscription.updated", at("2026-11-25T11:00:00Z"), {
      ...subscription("active", 9),
      items: [{ quantity: 9, price: { id: "pri_team_year" } }],
    });
    expect(await stale.json()).toMatchObject({ stale: true });
    const db = (await cloud.env()).DB as unknown as {
      prepare(sql: string): { bind(v: string): { first(): Promise<{ price_id: string } | null> } };
    };
    const row = await db.prepare("SELECT price_id FROM subscriptions WHERE org_id = ?").bind(orgId).first();
    expect(row).toMatchObject({ price_id: "pri_team_month" });
    const pastDue = await billing();
    expect(pastDue).toMatchObject({ status: "past_due", effectivePlan: "team", seats: 3 });
    expect(pastDue.graceUntil).toBe(at("2026-12-02T12:00:00.000Z"));
    await webhook("transaction.completed", at("2026-11-26T09:00:00Z"), {
      id: "txn_2",
      subscription_id: "sub_1",
      custom_data: { org_id: orgId },
    });
    expect(await billing()).toMatchObject({ status: "active", graceUntil: null });
    await webhook("subscription.canceled", at("2026-11-27T09:00:00Z"), subscription("canceled"));
    expect(await billing()).toMatchObject({ status: "canceled", effectivePlan: "free" });
  });

  it("applies Paddle's retry of an event whose billing write failed", async () => {
    const db = (await cloud.env()).DB;
    // Make the billing write fail once: the subscriptions table is briefly missing.
    await db.prepare("ALTER TABLE subscriptions RENAME TO subscriptions_off").run();
    const send = () =>
      webhook("subscription.updated", at("2026-11-28T09:00:00Z"), subscription("active", 5), {
        eventId: "evt_retried",
      });
    try {
      expect((await send()).status).toBe(500);
    } finally {
      await db.prepare("ALTER TABLE subscriptions_off RENAME TO subscriptions").run();
    }
    const retry = await send();
    expect(await retry.json()).toEqual({ ok: true });
    expect(await billing()).toMatchObject({ status: "active", seats: 5 });
  });

  it("ignores events that aren't about an org", async () => {
    const r = await webhook("subscription.created", at("2026-11-25T10:00:00Z"), {
      ...subscription("active"),
      custom_data: null,
    });
    expect(await r.json()).toMatchObject({ ignored: true });
  });

  it("binds a subscription to the org whose checkout created it, whatever custom_data names", async () => {
    const other = await cloud.signIn(6002, "cy");
    const otherId = (
      (await (await other.call("POST", "/v1/orgs", { slug: "victim", name: "Victim" })).json()) as {
        org: { id: string };
      }
    ).org.id;
    const victim = async () =>
      (
        (await (await other.call("GET", "/v1/orgs/victim/billing")).json()) as {
          billing: { status: string; effectivePlan: string };
        }
      ).billing;
    const named = (id: string, status: string, extra: Record<string, unknown> = {}) => ({
      ...subscription(status),
      id,
      custom_data: { org_id: otherId },
      ...extra,
    });
    // A subscription paid for outside this server's checkout (no transaction of ours) can't attach to the org...
    const foreign = await webhook(
      "subscription.created",
      at("2026-11-29T10:00:00Z"),
      named("sub_foreign", "active", { transaction_id: "txn_elsewhere" }),
    );
    expect(await foreign.json()).toMatchObject({ ignored: true });
    // ...and its later events (say, a cancellation meant to downgrade the org) aren't applied either.
    expect(
      (await webhook("subscription.canceled", at("2026-11-30T10:00:00Z"), named("sub_foreign", "canceled")))
        .status,
    ).toBe(409);
    // Another org's subscription can't be redirected at it.
    const redirected = await webhook(
      "subscription.canceled",
      at("2026-11-30T11:00:00Z"),
      named("sub_1", "canceled"),
    );
    expect(await redirected.json()).toMatchObject({ ignored: true });
    expect(await victim()).toMatchObject({ status: "trialing", effectivePlan: "team" });
    expect(await billing()).toMatchObject({ status: "active", effectivePlan: "team" });
  });

  it("never turns a price it doesn't know into a paid plan", async () => {
    const r = await webhook("subscription.updated", at("2026-12-01T10:00:00Z"), {
      ...subscription("active"),
      items: [{ quantity: 1, price: { id: "pri_some_addon" } }],
    });
    expect(await r.json()).toMatchObject({ ignored: true });
    expect(await billing()).toMatchObject({ status: "active", effectivePlan: "team" });
  });

  it("opens a checkout and the customer portal through Paddle", async () => {
    const checkout = await owner.call("POST", "/v1/orgs/bills/billing/checkout", { interval: "month" });
    expect(await checkout.json()).toEqual({ url: "https://pay.example.com/?_ptxn=txn_1" });
    const sent = JSON.parse(paddleApi.requests.filter((r) => r.path === "/transactions").at(-1)!.body);
    expect(sent).toMatchObject({
      items: [{ price_id: "pri_team_month", quantity: 1 }],
      custom_data: { org_id: orgId },
      customer_id: "ctm_1",
    });
    expect(paddleApi.requests[0]?.headers.authorization).toBe("Bearer pdl_sdbx_apikey_test");
    const portal = await owner.call("POST", "/v1/orgs/bills/billing/portal");
    expect(await portal.json()).toEqual({ url: "https://customer.paddle.com/portal/x" });
  });
});

describe("billing without full configuration", () => {
  let bare: Cloud;
  beforeAll(async () => {
    // Keys and secret, but no PADDLE_API_URL (no sandbox default) and no price ids.
    bare = await startCloud({ PADDLE_API_KEY: "pdl_live_apikey_test", PADDLE_WEBHOOK_SECRET: SECRET });
  }, 120_000);
  afterAll(() => bare?.close());

  it("reports billing as not configured rather than defaulting to Paddle's sandbox", async () => {
    const o = await bare.signIn(6101, "dee");
    await o.call("POST", "/v1/orgs", { slug: "bare", name: "Bare" });
    const checkout = await o.call("POST", "/v1/orgs/bare/billing/checkout", { interval: "month" });
    expect(checkout.status).toBe(500);
    expect(await checkout.json()).toMatchObject({ error: { code: "not_configured" } });
  });

  it("answers webhooks 500 (so Paddle retries) while no price ids are configured", async () => {
    const body = JSON.stringify({
      event_id: "evt_bare",
      event_type: "subscription.created",
      occurred_at: at("2026-11-25T10:00:00Z"),
      data: { ...subscription("active"), custom_data: { org_id: "anything" } },
    });
    const ts = Math.floor(Date.now() / 1000);
    const h1 = createHmac("sha256", SECRET).update(`${ts}:${body}`).digest("hex");
    const r = await fetch(`${bare.url}/v1/webhooks/paddle`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Paddle-Signature": `ts=${ts};h1=${h1}` },
      body,
    });
    expect(r.status).toBe(500);
    expect(await r.json()).toMatchObject({ error: { code: "not_configured" } });
  });
});
