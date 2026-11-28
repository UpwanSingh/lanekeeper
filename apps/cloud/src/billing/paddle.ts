// Paddle Billing (merchant of record) behind the BillingProvider interface. Contract: docs/decisions/0012.
// Webhooks: `Paddle-Signature: ts=…;h1=…` = HMAC-SHA256(secret, `${ts}:${rawBody}`), hex; several h1 during secret
// rotation. Delivery is at least once and unordered: deduplicate by event_id, order by occurred_at.
import { z } from "zod";
import { safeEqual } from "../crypto.ts";
import type { BillingEvent, Plan, SubStatus } from "./state.ts";

export interface PaddleConfig {
  apiUrl: string;
  apiKey: string;
  webhookSecret: string;
  /**
   * Price ids by plan and interval. Enterprise prices are listed explicitly (contracts are priced per customer); a
   * subscription with any other price is ignored, never classified as a paid plan.
   */
  prices: { teamMonth?: string | undefined; teamYear?: string | undefined; enterprise?: readonly string[] };
}

/** Whether webhooks can be classified at all: at least one Team price id is configured. */
export const pricesConfigured = (prices: PaddleConfig["prices"]) =>
  Boolean(prices.teamMonth || prices.teamYear);

/** What a webhook means for one org, or null when it isn't about an org's subscription. */
export interface TranslatedEvent {
  eventId: string;
  orgId: string;
  customerId: string | null;
  subscriptionId: string | null;
  /**
   * The transaction behind the event: for subscription.created the one whose checkout created the subscription,
   * for transaction.* events the transaction itself; null otherwise.
   */
  transactionId: string | null;
  /** True for subscription.created, the only event that can bind a new subscription to an org. */
  created: boolean;
  priceId?: string | undefined;
  event: BillingEvent;
}

const TOLERANCE_S = 300;

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Verifies a Paddle-Signature header over the raw body; `now` in seconds. */
export async function verifyPaddleSignature(
  header: string | undefined,
  rawBody: string,
  secret: string,
  now = Date.now() / 1000,
): Promise<boolean> {
  if (!header || !secret) return false;
  const parts = header.split(";").map((p) => p.split("=", 2) as [string, string | undefined]);
  const ts = parts.find(([k]) => k === "ts")?.[1];
  const signatures = parts.filter(([k]) => k === "h1").map(([, v]) => v ?? "");
  if (!ts || !/^\d+$/.test(ts) || Math.abs(now - Number(ts)) > TOLERANCE_S || signatures.length === 0)
    return false;
  const expected = await hmacHex(secret, `${ts}:${rawBody}`);
  return signatures.some((s) => safeEqual(s, expected));
}

const EventSchema = z.object({
  event_id: z.string(),
  event_type: z.string(),
  occurred_at: z.string(),
  data: z.looseObject({
    id: z.string(),
    status: z.string().optional(),
    customer_id: z.string().nullable().optional(),
    subscription_id: z.string().nullable().optional(),
    transaction_id: z.string().nullable().optional(),
    custom_data: z.record(z.string(), z.unknown()).nullable().optional(),
    items: z
      .array(
        z.looseObject({ quantity: z.number().int(), price: z.looseObject({ id: z.string() }).optional() }),
      )
      .optional(),
    current_billing_period: z.object({ ends_at: z.string() }).nullable().optional(),
  }),
});

const SUB_STATUSES: Record<string, SubStatus> = {
  trialing: "trialing",
  active: "active",
  past_due: "past_due",
  paused: "paused",
  canceled: "canceled",
};

/** Turns a verified webhook body into a billing event for an org. */
export function translatePaddleEvent(
  body: unknown,
  cfg: Pick<PaddleConfig, "prices">,
): TranslatedEvent | null {
  const e = EventSchema.parse(body);
  const orgId = typeof e.data.custom_data?.org_id === "string" ? e.data.custom_data.org_id : null;
  if (!orgId) return null;
  const base = { eventId: e.event_id, orgId, customerId: e.data.customer_id ?? null, created: false };
  if (e.event_type.startsWith("subscription.")) {
    const status = SUB_STATUSES[e.data.status ?? ""];
    if (!status) return null;
    const teamPrices = new Set([cfg.prices.teamMonth, cfg.prices.teamYear].filter(Boolean));
    const enterprisePrices = new Set(cfg.prices.enterprise ?? []);
    const items = e.data.items ?? [];
    const teamItems = items.filter((i) => i.price && teamPrices.has(i.price.id));
    const enterpriseItems = items.filter((i) => i.price && enterprisePrices.has(i.price.id));
    // Fail closed: Team when every line is a Team price, Enterprise when every line is a listed Enterprise price
    // (or Team), and nothing for any other price (a test product, an add-on): never a paid plan by default.
    const plan: Plan | null =
      items.length === 0 || teamItems.length + enterpriseItems.length < items.length
        ? null
        : enterpriseItems.length > 0
          ? "enterprise"
          : "team";
    if (!plan) {
      console.error(
        `paddle: event ${e.event_id} (subscription ${e.data.id}) has prices that aren't configured: ${items.map((i) => i.price?.id ?? "?").join(", ")}; ignored`,
      );
      return null;
    }
    // Seats are the Team line's quantity (the seat price Paddle meters); Enterprise sums whatever it carries.
    const seats = (plan === "team" ? teamItems : items).reduce((n, i) => n + i.quantity, 0);
    return {
      ...base,
      subscriptionId: e.data.id,
      transactionId: e.data.transaction_id ?? null,
      created: e.event_type === "subscription.created",
      priceId: (teamItems[0] ?? items[0])?.price?.id,
      event: {
        kind: "subscription",
        occurredAt: e.occurred_at,
        status,
        plan,
        seats,
        currentPeriodEnd: e.data.current_billing_period?.ends_at ?? null,
      },
    };
  }
  if (e.event_type === "transaction.payment_failed")
    return {
      ...base,
      subscriptionId: e.data.subscription_id ?? null,
      transactionId: e.data.id,
      event: { kind: "payment_failed", occurredAt: e.occurred_at },
    };
  if (e.event_type === "transaction.completed")
    return {
      ...base,
      subscriptionId: e.data.subscription_id ?? null,
      transactionId: e.data.id,
      event: { kind: "payment_succeeded", occurredAt: e.occurred_at },
    };
  return null;
}

/** The billing provider the API uses (Paddle by default; a Stripe adapter would implement the same). */
export interface BillingProvider {
  /** Opens a checkout; returns its URL and the provider's transaction id (recorded to bind the subscription). */
  createCheckout(
    org: { id: string; customerId: string | null },
    plan: "team",
    interval: "month" | "year",
    seats: number,
  ): Promise<{ url: string; transactionId: string }>;
  portalUrl(customerId: string, subscriptionId: string | null): Promise<string>;
  reportSeats(subscriptionId: string, priceId: string, seats: number): Promise<void>;
}

export function paddle(cfg: PaddleConfig, fetcher: typeof fetch = fetch): BillingProvider {
  const call = async <T>(method: string, path: string, body: unknown, schema: z.ZodType<T>): Promise<T> => {
    const res = await fetcher(`${cfg.apiUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        "Content-Type": "application/json",
        "Paddle-Version": "1",
      },
      body: JSON.stringify(body),
    });
    if (!res.ok)
      throw new Error(`Paddle ${method} ${path}: ${res.status} ${(await res.text()).slice(0, 300)}`);
    return schema.parse(await res.json());
  };
  return {
    async createCheckout(org, _plan, interval, seats) {
      const priceId = interval === "year" ? cfg.prices.teamYear : cfg.prices.teamMonth;
      if (!priceId) throw new Error(`no Paddle price configured for team/${interval}`);
      const r = await call(
        "POST",
        "/transactions",
        {
          items: [{ price_id: priceId, quantity: Math.max(1, seats) }],
          custom_data: { org_id: org.id },
          ...(org.customerId ? { customer_id: org.customerId } : {}),
        },
        z.object({
          data: z.object({ id: z.string(), checkout: z.object({ url: z.string().url() }).nullable() }),
        }),
      );
      if (!r.data.checkout)
        throw new Error("Paddle returned no checkout URL (is a default payment link approved?)");
      return { url: r.data.checkout.url, transactionId: r.data.id };
    },
    async portalUrl(customerId, subscriptionId) {
      const r = await call(
        "POST",
        `/customers/${encodeURIComponent(customerId)}/portal-sessions`,
        subscriptionId ? { subscription_ids: [subscriptionId] } : {},
        z.object({
          data: z.object({ urls: z.object({ general: z.object({ overview: z.string().url() }) }) }),
        }),
      );
      return r.data.urls.general.overview;
    },
    async reportSeats(subscriptionId, priceId, seats) {
      await call(
        "PATCH",
        `/subscriptions/${encodeURIComponent(subscriptionId)}`,
        {
          items: [{ price_id: priceId, quantity: Math.max(1, seats) }],
          proration_billing_mode: "prorated_next_billing_period",
        },
        z.unknown(),
      );
    },
  };
}
