// The SSO guards that don't need the Worker: which hosts an org admin may point the server at, who may sign in,
// and how IdP requests fail (apps/cloud/src/sso.ts). The workerd tests always run in local development, so the
// production rule for internal hosts is proven here.
import { describe, expect, it, vi } from "vitest";
import { checkUrl, discover, emailAllowed, SsoError, verifyIdToken } from "../src/sso.ts";

describe("checkUrl", () => {
  it("refuses internal hosts outside local development, whatever the scheme", () => {
    for (const url of [
      "https://localhost/idp",
      "https://app.localhost",
      "https://127.0.0.1",
      "http://127.0.0.1:8080",
      "https://10.1.2.3",
      "https://172.20.0.1",
      "https://192.168.1.10",
      "https://169.254.169.254/latest/meta-data",
      "https://100.64.0.1",
      "https://0.0.0.0",
      "https://[::1]",
      "https://[fd00::1]",
      "https://[fe80::1]",
      "https://[::ffff:127.0.0.1]",
    ])
      expect(() => checkUrl(url, "The issuer", false), url).toThrow(/internal address/);
  });

  it("allows public https hosts, and loopback (http too) only in local development", () => {
    expect(checkUrl("https://login.example.com", "The issuer", false).hostname).toBe("login.example.com");
    expect(checkUrl("https://172.32.0.1", "The issuer", false).hostname).toBe("172.32.0.1");
    expect(() => checkUrl("http://login.example.com", "The issuer", false)).toThrow(/https/);
    expect(checkUrl("http://127.0.0.1:9000", "The issuer", true).port).toBe("9000");
    expect(() => checkUrl("http://login.example.com", "The issuer", true)).toThrow(/https/);
  });

  it("allows a query on endpoints but not on the issuer, and never a fragment", () => {
    expect(() => checkUrl("https://idp.example/?tenant=a", "The issuer", false)).toThrow(/query or fragment/);
    expect(checkUrl("https://idp.example/authorize?tenant=a", "The endpoint", false, true).search).toBe(
      "?tenant=a",
    );
    expect(() => checkUrl("https://idp.example/a#x", "The endpoint", false, true)).toThrow(
      /query or fragment/,
    );
  });
});

describe("emailAllowed", () => {
  const domains = ["acme.com", "acme.co.uk"];
  it("admits emails in a listed domain, case-insensitively, unless the IdP says they're unverified", () => {
    expect(emailAllowed({ email: "Dana@ACME.com", email_verified: true }, domains)).toBe(true);
    expect(emailAllowed({ email: "dana@acme.co.uk" }, domains)).toBe(true); // absent email_verified: accepted
    expect(emailAllowed({ email: "dana@acme.com", email_verified: false }, domains)).toBe(false);
  });
  it("refuses other domains, subdomains, lookalikes and missing emails", () => {
    expect(emailAllowed({ email: "x@evil.com" }, domains)).toBe(false);
    expect(emailAllowed({ email: "x@eng.acme.com" }, domains)).toBe(false);
    expect(emailAllowed({ email: "x@acme.com.evil.io" }, domains)).toBe(false);
    expect(emailAllowed({ email: "@acme.com" }, domains)).toBe(false);
    expect(emailAllowed({}, domains)).toBe(false);
  });
});

describe("requests to the IdP", () => {
  it("never follow a redirect: a discovery document that redirects is refused", async () => {
    let seen: RequestInit | undefined;
    const fake = (async (_url: string | URL, init?: RequestInit) => {
      seen = init;
      return new Response(null, { status: 302, headers: { Location: "http://127.0.0.1:6379/" } });
    }) as unknown as typeof fetch;
    await expect(discover("https://idp.example", false, fake)).rejects.toThrow(/refused the request/);
    expect(seen?.redirect).toBe("manual");
  });

  it("don't echo network errors back to the caller (no port-scanning oracle)", async () => {
    const fake = (async () => {
      throw new Error("connect ECONNREFUSED 10.0.0.7:5432");
    }) as unknown as typeof fetch;
    const err = await discover("https://idp.example", false, fake).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SsoError);
    expect((err as Error).message).not.toMatch(/ECONNREFUSED|10\.0\.0\.7|5432/);
  });

  it("report a malformed ID token as an SSO error, not a crash", async () => {
    const header = Buffer.from(JSON.stringify({ alg: "RS256", kid: "k1" })).toString("base64url");
    const payload = Buffer.from("{}").toString("base64url");
    const keys = (async () => Response.json({ keys: [] })) as unknown as typeof fetch;
    for (const token of ["not-a-jwt", `${header}.${payload}.a`, `!!.${payload}.sig`])
      await expect(
        verifyIdToken(
          token,
          { issuer: "https://i", clientId: "c", jwksUri: "https://i/jwks", nonce: "n" },
          keys,
        ),
      ).rejects.toBeInstanceOf(SsoError);
  });
});

describe("issuer signing keys", () => {
  const b64url = (bytes: Uint8Array | string) =>
    Buffer.from(typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes).toString("base64url");
  const key = async (kid: string) => {
    const pair = await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    );
    return { kid, pair, jwk: { ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid, use: "sig" } };
  };
  const sign = async (k: Awaited<ReturnType<typeof key>>) => {
    const now = Math.floor(Date.now() / 1000);
    const data = `${b64url(JSON.stringify({ alg: "RS256", kid: k.kid }))}.${b64url(
      JSON.stringify({
        iss: "https://idp.example",
        aud: "client",
        sub: "u-1",
        nonce: "n",
        iat: now,
        exp: now + 300,
      }),
    )}`;
    const sig = await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      k.pair.privateKey,
      new TextEncoder().encode(data),
    );
    return `${data}.${b64url(new Uint8Array(sig))}`;
  };
  const expected = {
    issuer: "https://idp.example",
    clientId: "client",
    jwksUri: "https://idp.example/jwks",
    nonce: "n",
  };

  it("reuses an issuer's keys, and fetches them again for a key it hasn't seen, at most once a minute", async () => {
    const [k1, k2] = [await key("k1"), await key("k2")];
    let published = [k1.jwk];
    let fetches = 0;
    const f = (async () => {
      fetches++;
      return new Response(JSON.stringify({ keys: published }), {
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    try {
      await verifyIdToken(await sign(k1), expected, f);
      await verifyIdToken(await sign(k1), expected, f);
      expect(fetches).toBe(1);
      // The issuer rotates to k2. Within a minute of the last fetch, an unknown key id fetches nothing (made-up
      // ids can't make us flood the issuer); after it, the first token signed with k2 triggers one fresh fetch.
      published = [k1.jwk, k2.jwk];
      await expect(verifyIdToken(await sign(k2), expected, f)).rejects.toThrow(/No signing key/);
      expect(fetches).toBe(1);
      clock.mockReturnValue(start + 61_000);
      expect((await verifyIdToken(await sign(k2), expected, f)).sub).toBe("u-1");
      expect(fetches).toBe(2);
      // A key id the issuer doesn't publish is refused, and doesn't fetch again within the minute.
      await expect(verifyIdToken(await sign(await key("k3")), expected, f)).rejects.toThrow(/No signing key/);
      expect(fetches).toBe(2);
    } finally {
      clock.mockRestore();
    }
  });
});
