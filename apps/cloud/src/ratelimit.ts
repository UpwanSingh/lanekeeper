// Rate limiting (PLAN.md §28/§30). A token bucket per key in memory, enforced before heavy work on the abuse
// surfaces: the device flow and token minting. In-memory is consistent within one Worker isolate or one
// self-hosted process; a cross-node store is a v2.2 follow-up.
import type { Context, MiddlewareHandler } from "hono";
import { type App, apiError } from "./auth.ts";

interface Bucket {
  tokens: number;
  updatedAt: number;
}

export interface Limiter {
  /** Spend 1 unit for `key`; returns the seconds to wait when empty (0 = allowed). */
  allow(key: string, now?: number): number;
  /** Buckets held (for tests and memory checks). */
  size(): number;
}

/** Most keys a limiter keeps; beyond it, full buckets are swept and then the oldest evicted. */
const MAX_KEYS = 10_000;

/** A token bucket: `capacity` burst, `refillPerSec` sustained. */
export function tokenBucket(capacity: number, refillPerSec: number): Limiter {
  const buckets = new Map<string, Bucket>();
  const level = (b: Bucket, now: number) =>
    Math.min(capacity, b.tokens + ((now - b.updatedAt) / 1000) * refillPerSec);
  return {
    allow(key, now = Date.now()) {
      let b = buckets.get(key);
      if (!b) {
        // A new key: keep the map bounded however many distinct keys an attacker brings (IPv6 makes many cheap).
        if (buckets.size >= MAX_KEYS) {
          for (const [k, v] of buckets) if (level(v, now) >= capacity) buckets.delete(k);
          for (const k of buckets.keys()) {
            if (buckets.size < MAX_KEYS) break;
            buckets.delete(k);
          }
        }
        b = { tokens: capacity, updatedAt: now };
        buckets.set(key, b);
      }
      b.tokens = level(b, now);
      b.updatedAt = now;
      if (b.tokens >= 1) {
        b.tokens -= 1;
        return 0;
      }
      return Math.ceil((1 - b.tokens) / refillPerSec);
    },
    size: () => buckets.size,
  };
}

/**
 * The caller's IP, from a source the host vouches for: the self-hosted server sets `CLIENT_IP` per request from
 * the socket (or its trusted proxy); on Cloudflare it is `cf-connecting-ip`, which Cloudflare overwrites. Never
 * `x-forwarded-for` from the request itself: without a proxy the client writes it, and could pick a fresh
 * bucket per request.
 */
export function clientKey(c: Context<App>): string {
  return ipBucket(c.env.CLIENT_IP ?? c.req.header("cf-connecting-ip") ?? "unknown");
}

/** Whether an address is loopback (IPv4, IPv6, or IPv4-mapped IPv6); dev sign-in answers only these. */
export function isLoopback(ip: string): boolean {
  return /^(127\.\d+\.\d+\.\d+|::1|::ffff:127\.\d+\.\d+\.\d+)$/i.test(ip);
}

/**
 * The rate-limit bucket for an address: IPv4 as is, IPv6 by its /64 prefix (one host or customer usually owns a
 * whole /64, so per-address buckets would let it rotate through 2^64 of them). IPv4-mapped IPv6 counts as IPv4.
 */
export function ipBucket(ip: string): string {
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (mapped) return mapped[1]!;
  if (!ip.includes(":")) return ip;
  const [head = "", tail = ""] = ip.toLowerCase().split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = ip.includes("::")
    ? [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right]
    : left;
  const prefix = groups.slice(0, 4).map((g) => (Number.parseInt(g, 16) || 0).toString(16));
  return `${prefix.join(":")}::/64`;
}

/** Middleware that enforces one limiter against a key derived from the request. */
export function rateLimit(limiter: Limiter, key: (c: Context<App>) => string): MiddlewareHandler<App> {
  return async (c, next) => {
    const retry = limiter.allow(key(c));
    if (retry > 0) {
      c.header("Retry-After", String(retry));
      return apiError(
        c,
        429,
        "rate_limited",
        `Too many requests. Try again in ${retry} ${retry === 1 ? "second" : "seconds"}.`,
      );
    }
    await next();
  };
}

/** Requests one address may make per minute in each Cloudflare location (wrangler.jsonc `ratelimits`). */
export const EDGE_LIMIT_PER_MINUTE = 600;

/** The one route the edge limit skips. */
export const PADDLE_WEBHOOK_PATH = "/v1/webhooks/paddle";

/**
 * The API-wide limit on Cloudflare (ADR 0021): the rate limiting binding counts per location across every
 * isolate, which the in-memory buckets above can't. It is a flood guard sized far above any person or office
 * (the dashboard and a team's daemons stay well under it); the per-route buckets still pace the sensitive
 * routes. Paddle's webhook (exactly `POST /v1/webhooks/paddle`) is exempt: all customers' events arrive from
 * Paddle's few addresses. When the binding is missing or fails the request goes through: the limiter must never
 * take the API down itself.
 */
export function edgeRateLimit(): MiddlewareHandler<App> {
  return async (c, next) => {
    const limiter = c.env.EDGE_LIMITER;
    const paddleWebhook = c.req.method === "POST" && c.req.path === PADDLE_WEBHOOK_PATH;
    if (limiter && !paddleWebhook) {
      let allowed = true;
      try {
        allowed = (await limiter.limit({ key: clientKey(c) })).success;
      } catch (err) {
        console.error(`edge rate limit unavailable, allowing the request: ${String(err)}`);
      }
      if (!allowed) {
        c.header("Retry-After", "60");
        return apiError(
          c,
          429,
          "rate_limited",
          "Too many requests from this address. Try again in a minute.",
        );
      }
    }
    await next();
  };
}
