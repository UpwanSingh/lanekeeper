// Single sign-on over OpenID Connect (PLAN.md §26; ADR 0015): discovery, PKCE, and ID token validation per OIDC
// Core 3.1.3.7 — signature against the issuer's JWKS (RS256 or ES256, never `none` or MACs), exact `iss`, our
// client id in `aud` (and `azp` when there are several audiences), `exp`, `iat`, and the `nonce` we sent.
import { z } from "zod";
import { newSecret } from "./crypto.ts";

export class SsoError extends Error {}

/**
 * Hosts a server must not be pointed at by an org admin: loopback, private, link-local, CGNAT and unspecified IP
 * literals, and localhost. On Cloudflare these are unreachable anyway; on a self-hosted server they'd be its own
 * network. Names that merely resolve to private addresses can't be checked without DNS (see SETUP.md: restrict the
 * self-host's egress).
 */
function internalHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    );
  }
  if (h.includes(":"))
    return (
      h === "::" ||
      h === "::1" ||
      /^f[cd][0-9a-f]{2}:/.test(h) ||
      /^fe[89ab][0-9a-f]:/.test(h) ||
      h.startsWith("::ffff:")
    );
  return false;
}

/**
 * Issuers and endpoints must be https (Discovery §3); an issuer also has no query (OAuth 2.0 §3.1 lets endpoints
 * carry one) and nothing has a fragment. Internal hosts are refused unless `localDev` (DEV_LOGIN=1 on a local
 * server), which also allows plain http to loopback for local development and tests.
 */
export function checkUrl(value: string, what: string, localDev: boolean, allowQuery = false): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new SsoError(`${what} isn't a URL.`);
  }
  if (url.hash || (url.search && !allowQuery))
    throw new SsoError(`${what} has a part it may not have (query or fragment).`);
  const internal = internalHost(url.hostname);
  if (internal && !localDev) throw new SsoError(`${what} points at an internal address.`);
  if (url.protocol !== "https:" && !(localDev && internal && url.protocol === "http:"))
    throw new SsoError(`${what} must use https.`);
  return url;
}

/** Every request to an IdP: never follows redirects (they could lead anywhere), and failures are reported plainly. */
export async function idpFetch(
  f: typeof fetch,
  url: string,
  init: RequestInit,
  what: string,
): Promise<unknown> {
  let res: Response;
  try {
    res = await f(url, { ...init, redirect: "manual" });
  } catch {
    throw new SsoError(`Couldn't reach ${what}.`);
  }
  const body: unknown = await res.json().catch(() => null);
  if (!res.ok) throw new SsoError(`${what} refused the request.`);
  return body;
}

const Discovery = z.object({
  issuer: z.string(),
  authorization_endpoint: z.string(),
  token_endpoint: z.string(),
  jwks_uri: z.string(),
  /** Okta lists `groups` here when it can put a groups claim in the ID token (ADR 0039). */
  scopes_supported: z.array(z.string()).optional(),
});
export type Discovery = z.infer<typeof Discovery>;

/** Fetches and validates `<issuer>/.well-known/openid-configuration` (Discovery §4). */
export async function discover(
  issuer: string,
  localDev: boolean,
  f: typeof fetch = fetch,
): Promise<Discovery> {
  checkUrl(issuer, "The issuer", localDev);
  const doc = await idpFetch(
    f,
    `${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`,
    { headers: { Accept: "application/json" } },
    "The issuer's discovery document",
  );
  const parsed = Discovery.safeParse(doc);
  if (!parsed.success) throw new SsoError("The issuer's discovery document is missing required fields.");
  const d = parsed.data;
  // Discovery §4.3: the issuer in the document must be identical to the one used to fetch it.
  if (d.issuer !== issuer)
    throw new SsoError(`The discovery document names a different issuer (${d.issuer}).`);
  for (const [what, value] of [
    ["The authorization endpoint", d.authorization_endpoint],
    ["The token endpoint", d.token_endpoint],
    ["The JWKS URI", d.jwks_uri],
  ] as const)
    checkUrl(value, what, localDev, true);
  return d;
}

const toB64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");

function fromB64url(s: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) throw new SsoError("The ID token isn't base64url.");
  const b64 = s.replaceAll("-", "+").replaceAll("_", "/");
  let bin: string;
  try {
    bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
  } catch {
    throw new SsoError("The ID token isn't base64url.");
  }
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** RFC 7636: a high-entropy verifier and its S256 challenge. */
export async function pkce(): Promise<{ verifier: string; challenge: string }> {
  const verifier = newSecret(64);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return { verifier, challenge: toB64url(new Uint8Array(digest)) };
}

const Header = z.object({ alg: z.string(), kid: z.string().optional() });
const Claims = z.object({
  iss: z.string(),
  sub: z.string().min(1).max(255),
  aud: z.union([z.string(), z.array(z.string()).min(1)]),
  exp: z.number(),
  iat: z.number(),
  nonce: z.string().optional(),
  azp: z.string().optional(),
  email: z.string().max(320).optional(),
  email_verified: z.boolean().optional(),
  name: z.string().max(200).optional(),
});
export type IdClaims = z.infer<typeof Claims>;

const Jwks = z.object({
  keys: z.array(z.looseObject({ kty: z.string(), kid: z.string().optional(), use: z.string().optional() })),
});

const ALGS = {
  RS256: {
    kty: "RSA",
    key: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    verify: { name: "RSASSA-PKCS1-v1_5" },
  },
  ES256: {
    kty: "EC",
    key: { name: "ECDSA", namedCurve: "P-256" },
    verify: { name: "ECDSA", hash: "SHA-256" },
  },
} as const;

/** Allowed clock difference between us and the issuer, in seconds. */
const SKEW_S = 60;

/** How long an issuer's signing keys are reused before fetching them again. */
const JWKS_TTL_MS = 10 * 60_000;
/** A key the cached set doesn't have fetches the set again at most this often, so made-up `kid`s can't flood the issuer. */
const JWKS_REFRESH_MS = 60_000;
type JwkSet = z.infer<typeof Jwks>;
/** Signing keys per fetch implementation and JWKS URI (so stubbed fetches in tests never share a cache). */
const jwksCache = new WeakMap<typeof fetch, Map<string, { keys: JwkSet; at: number }>>();

async function signingKeys(f: typeof fetch, uri: string, fresh: boolean): Promise<JwkSet> {
  let byUri = jwksCache.get(f);
  if (!byUri) {
    byUri = new Map();
    jwksCache.set(f, byUri);
  }
  const hit = byUri.get(uri);
  const age = hit ? Date.now() - hit.at : Number.POSITIVE_INFINITY;
  if (hit && age < (fresh ? JWKS_REFRESH_MS : JWKS_TTL_MS)) return hit.keys;
  const parsed = Jwks.safeParse(
    await idpFetch(f, uri, { headers: { Accept: "application/json" } }, "The issuer's signing keys"),
  );
  if (!parsed.success) throw new SsoError("The issuer's signing keys are malformed.");
  byUri.set(uri, { keys: parsed.data, at: Date.now() });
  return parsed.data;
}

/**
 * A JWT's payload once its signature verifies against the issuer's keys at `jwksUri` (RS256 or ES256; a key it
 * doesn't know triggers a fresh fetch for rotation, at most once a minute). Claims are the caller's to check.
 */
export async function verifySignedJwt(
  token: string,
  jwksUri: string,
  f: typeof fetch = fetch,
): Promise<unknown> {
  const parts = token.split(".");
  if (parts.length !== 3) throw new SsoError("The ID token isn't a signed JWT.");
  const [h, p, s] = parts as [string, string, string];
  const decode = (part: string) => {
    try {
      return JSON.parse(new TextDecoder().decode(fromB64url(part))) as unknown;
    } catch (err) {
      if (err instanceof SsoError) throw err;
      throw new SsoError("The ID token isn't valid JSON.");
    }
  };
  const header = Header.safeParse(decode(h));
  if (!header.success) throw new SsoError("The ID token header is malformed.");
  const alg = header.data.alg;
  if (alg !== "RS256" && alg !== "ES256") throw new SsoError(`ID tokens signed with ${alg} aren't accepted.`);
  const spec = ALGS[alg];

  const pick = (jwks: JwkSet) => {
    const candidates = jwks.keys.filter(
      (k) => k.kty === spec.kty && (k.use === undefined || k.use === "sig"),
    );
    return header.data.kid
      ? candidates.find((k) => k.kid === header.data.kid)
      : candidates.length === 1
        ? candidates[0]
        : undefined;
  };
  // Cached keys first; an unknown key id means the issuer rotated, so fetch once more.
  const jwk = pick(await signingKeys(f, jwksUri, false)) ?? pick(await signingKeys(f, jwksUri, true));
  if (!jwk) throw new SsoError("No signing key of the issuer matches the ID token.");
  let key: CryptoKey;
  try {
    // `alg` and `key_ops` on a JWK can conflict with the algorithm and usage we import it for; drop them.
    const { alg: _a, key_ops: _o, ...material } = jwk;
    // `as never`: the JWK type is a global on Workers but lives under node:crypto's webcrypto on Node, and this file
    // compiles for both hosts; the shape was validated by the Jwks schema above.
    key = await crypto.subtle.importKey("jwk", { ...material, kty: jwk.kty } as never, spec.key, false, [
      "verify",
    ]);
  } catch {
    throw new SsoError("The issuer's signing key couldn't be used.");
  }
  const ok = await crypto.subtle.verify(
    spec.verify,
    key,
    fromB64url(s),
    new TextEncoder().encode(`${h}.${p}`),
  );
  if (!ok) throw new SsoError("The ID token's signature doesn't verify.");
  return decode(p);
}

/** The verified claims, and the whole payload for claims an org configures (its groups claim, ADR 0039). */
export async function verifyIdToken(
  token: string,
  expect: { issuer: string; clientId: string; jwksUri: string; nonce: string; now?: number },
  f: typeof fetch = fetch,
): Promise<IdClaims & { payload: unknown }> {
  const payload = await verifySignedJwt(token, expect.jwksUri, f);
  const claims = Claims.safeParse(payload);
  if (!claims.success) throw new SsoError("The ID token is missing required claims.");
  const c = claims.data;
  const now = expect.now ?? Math.floor(Date.now() / 1000);
  if (c.iss !== expect.issuer) throw new SsoError("The ID token comes from a different issuer.");
  const aud = Array.isArray(c.aud) ? c.aud : [c.aud];
  if (!aud.includes(expect.clientId)) throw new SsoError("The ID token isn't meant for this application.");
  if (aud.length > 1 && c.azp !== expect.clientId)
    throw new SsoError("The ID token's authorized party is wrong.");
  if (c.azp !== undefined && c.azp !== expect.clientId)
    throw new SsoError("The ID token's authorized party is wrong.");
  if (c.exp <= now - SKEW_S) throw new SsoError("The ID token has expired.");
  if (c.iat > now + SKEW_S) throw new SsoError("The ID token was issued in the future.");
  if (c.nonce !== expect.nonce)
    throw new SsoError("The sign-in response doesn't match this sign-in attempt.");
  return { ...c, payload };
}

/** Exchanges the authorization code at the token endpoint (client_secret_basic, the OIDC default) for an ID token. */
export async function exchangeCode(
  d: Discovery,
  p: { code: string; redirectUri: string; verifier: string; clientId: string; clientSecret: string },
  f: typeof fetch = fetch,
): Promise<string> {
  // RFC 6749 §2.3.1: the client id and secret are form-encoded before they're joined for Basic.
  const basic = btoa(`${encodeURIComponent(p.clientId)}:${encodeURIComponent(p.clientSecret)}`);
  const response = await idpFetch(
    f,
    d.token_endpoint,
    {
      method: "POST",
      headers: {
        Authorization: `Basic ${basic}`,
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: p.code,
        redirect_uri: p.redirectUri,
        code_verifier: p.verifier,
      }),
    },
    "The token endpoint",
  );
  const body = z.object({ id_token: z.string() }).safeParse(response);
  if (!body.success) throw new SsoError("The token endpoint returned no ID token.");
  return body.data.id_token;
}

/** An email domain as admins type it: lowercase labels, at least one dot. */
export const DOMAIN_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/**
 * Who may join or return through SSO: the email's domain must be one the org lists (exactly, no subdomains), and an
 * email the IdP says is unverified is refused. An absent `email_verified` is accepted: several IdPs (Entra ID among
 * them) omit it, and the IdP is the org's own. This stops IdPs with open sign-up from admitting anyone.
 */
export function emailAllowed(
  claims: Pick<IdClaims, "email" | "email_verified">,
  domains: readonly string[],
): boolean {
  const email = claims.email?.toLowerCase();
  const at = email?.lastIndexOf("@") ?? -1;
  if (!email || at < 1 || claims.email_verified === false) return false;
  return domains.includes(email.slice(at + 1));
}

// ---- WorkOS (SAML and other IdP protocols; ADR 0018). The org's WorkOS connection signs people in; we redeem the
// code at WorkOS's API with the org's WorkOS API key and accept only profiles of the configured WorkOS organization.

export const WORKOS_API = "https://api.workos.com";

/** WorkOS's authorize URL for one WorkOS organization, with state and a PKCE challenge. */
export function workosAuthorizeUrl(
  base: string,
  p: { clientId: string; redirectUri: string; state: string; organization: string; challenge: string },
): string {
  const u = new URL(`${base.replace(/\/$/, "")}/sso/authorize`);
  for (const [k, v] of Object.entries({
    client_id: p.clientId,
    redirect_uri: p.redirectUri,
    response_type: "code",
    state: p.state,
    organization: p.organization,
    code_challenge: p.challenge,
    code_challenge_method: "S256",
  }))
    u.searchParams.set(k, v);
  return u.toString();
}

const WorkosToken = z.object({
  profile: z.looseObject({
    id: z.string().min(1),
    email: z.string().optional(),
    first_name: z.string().nullable().optional(),
    last_name: z.string().nullable().optional(),
    name: z.string().nullable().optional(),
    organization_id: z.string().nullable().optional(),
    connection_id: z.string(),
    connection_type: z.string(),
    /** The IdP groups WorkOS maps for SSO users, when the connection sends them (ADR 0039). */
    groups: z.array(z.string()).optional(),
  }),
});

/**
 * Redeems a WorkOS code for the signed-in profile. The profile must belong to `organization`: any WorkOS customer
 * can create codes for their own users, and those must not reach this org. WorkOS doesn't verify emails, so the
 * caller still applies the allowed domains.
 */
export async function workosProfile(
  f: typeof fetch,
  base: string,
  p: { clientId: string; apiKey: string; code: string; verifier: string; organization: string },
): Promise<{ sub: string; email?: string; name?: string; connectionType: string; groups?: string[] }> {
  let res: Response;
  try {
    res = await f(`${base.replace(/\/$/, "")}/sso/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        client_id: p.clientId,
        client_secret: p.apiKey,
        grant_type: "authorization_code",
        code: p.code,
        code_verifier: p.verifier,
      }),
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err) {
    console.warn(`sso: WorkOS token request failed: ${String(err)}`);
    throw new SsoError("WorkOS couldn't be reached. Try again shortly.");
  }
  if (!res.ok) throw new SsoError(`WorkOS refused the sign-in (${res.status}). Start again.`);
  const parsed = WorkosToken.safeParse(await res.json().catch(() => null));
  if (!parsed.success) throw new SsoError("WorkOS sent an unexpected answer.");
  const profile = parsed.data.profile;
  if (profile.organization_id !== p.organization)
    throw new SsoError("This sign-in belongs to a different organization's connection.");
  const name =
    profile.name ?? ([profile.first_name, profile.last_name].filter(Boolean).join(" ") || undefined);
  return {
    sub: profile.id,
    ...(profile.email ? { email: profile.email } : {}),
    ...(name ? { name } : {}),
    connectionType: profile.connection_type,
    ...(profile.groups ? { groups: profile.groups } : {}),
  };
}
