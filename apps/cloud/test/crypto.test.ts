// SECRETS_KEY handling (ADR 0024): a weak key turns the features that need it off, and each purpose (stored secrets,
// Slack's OAuth state, the SSO cookie) gets its own key derived with HKDF, so nothing signed for one verifies in another.
import { describe, expect, it } from "vitest";
import { decryptSecret, encryptSecret, secretsKey, signState, verifyState } from "../src/crypto.ts";

const KEY = "Zm9vYmFyLWJhei0wMTIzNDU2Nzg5LWFiY2RlZmdoaWprbG0=";

describe("SECRETS_KEY", () => {
  it("is used only when it is long and not a short phrase repeated", () => {
    expect(secretsKey(undefined)).toBeNull();
    expect(secretsKey("")).toBeNull();
    expect(secretsKey("changeme")).toBeNull();
    expect(secretsKey("changemechangemechangemechangeme")).toBeNull();
    expect(secretsKey("a".repeat(64))).toBeNull();
    expect(secretsKey(KEY)).toBe(KEY);
    // 32 bytes as hex (openssl rand -hex 32) is fine too.
    expect(secretsKey("9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08")).not.toBeNull();
  });

  it("signs each flow's state with its own key", async () => {
    const slack = await signState(KEY, "slack-state", "org:user:nonce");
    expect(await verifyState(KEY, "slack-state", slack)).toBe("org:user:nonce");
    expect(await verifyState(KEY, "sso-state", slack)).toBeNull();
    expect(await verifyState(`${KEY}x`, "slack-state", slack)).toBeNull();
    const sso = await signState(KEY, "sso-state", "org:state:nonce:verifier");
    expect(await verifyState(KEY, "slack-state", sso)).toBeNull();
    expect(await verifyState(KEY, "sso-state", sso)).toBe("org:state:nonce:verifier");
  });

  it("encrypts stored secrets with a derived key, not the raw one", async () => {
    const stored = await encryptSecret(KEY, "xoxb-bot-token");
    expect(await decryptSecret(KEY, stored)).toBe("xoxb-bot-token");
    // The AES key is no longer SHA-256(SECRETS_KEY): a ciphertext under that old scheme doesn't decrypt.
    const raw = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(KEY));
    const legacy = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt"]);
    const iv = new Uint8Array(12);
    const ct = new Uint8Array(
      await crypto.subtle.encrypt({ name: "AES-GCM", iv }, legacy, new TextEncoder().encode("x")),
    );
    const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
    await expect(decryptSecret(KEY, `${b64(iv)}.${b64(ct)}`)).rejects.toThrow();
  });
});
