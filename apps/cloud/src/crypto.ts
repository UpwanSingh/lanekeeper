// Tokens and hashes with WebCrypto only (runs in Workers and Node).
const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
/** User codes avoid look-alike characters (no 0/O, 1/I/L). */
const USER_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

function randomString(length: number, alphabet: string): string {
  // Rejection sampling keeps the distribution uniform.
  const limit = 256 - (256 % alphabet.length);
  let out = "";
  while (out.length < length) {
    for (const b of crypto.getRandomValues(new Uint8Array(length * 2))) {
      if (b < limit && out.length < length) out += alphabet[b % alphabet.length];
    }
  }
  return out;
}

/** API token shown to the user once: `lk_live_` + 32 base62 characters (~190 bits). */
export function newApiToken(): string {
  return `lk_live_${randomString(32, BASE62)}`;
}

export function newSecret(length = 32): string {
  return randomString(length, BASE62);
}

/** Device-flow user code like `WDJB-MJHT` (RFC 8628 §6.1). */
export function newUserCode(): string {
  const raw = randomString(8, USER_CODE_ALPHABET);
  return `${raw.slice(0, 4)}-${raw.slice(4)}`;
}

export function newId(): string {
  return randomString(20, BASE62);
}

/** HMAC-SHA-256 of `message` under `key`, hex. */
export async function hmacHex(key: string, message: string): Promise<string> {
  const k = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(message));
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Constant-time string comparison for secrets (CSRF tokens). */
export function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Fewest characters SECRETS_KEY may have (`openssl rand -base64 32` gives 44). */
export const MIN_SECRETS_KEY_LENGTH = 32;

let weakKeyLogged = false;

/**
 * SECRETS_KEY when it is strong enough to use, else null: the features that need it (Slack, SSO) then answer "not
 * configured", as they do without one. Strong means 32+ characters and not a short phrase repeated (fewer than 8
 * distinct characters, like "changemechangeme…"). A weak key is logged once per isolate.
 */
export function secretsKey(raw: string | undefined): string | null {
  if (!raw) return null;
  if (raw.length >= MIN_SECRETS_KEY_LENGTH && new Set(raw).size >= 8) return raw;
  if (!weakKeyLogged) {
    weakKeyLogged = true;
    console.error(
      `SECRETS_KEY is too weak (it needs ${MIN_SECRETS_KEY_LENGTH}+ random characters, e.g. openssl rand -base64 32): Slack and SSO stay off until it is replaced`,
    );
  }
  return null;
}

/** What a key derived from SECRETS_KEY is for: one derived key never serves two purposes. */
export type KeyPurpose = "secrets" | "slack-state" | "sso-state" | "oidc-token";

/** The purpose's own key, derived from SECRETS_KEY with HKDF-SHA256 (the purpose is in the HKDF info). */
async function subkey(secret: string, purpose: KeyPurpose, usage: "aes" | "hmac"): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), "HKDF", false, [
    "deriveKey",
  ]);
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new TextEncoder().encode("lanekeeper"),
      info: new TextEncoder().encode(`lanekeeper ${purpose} v1`),
    },
    base,
    usage === "aes" ? { name: "AES-GCM", length: 256 } : { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    usage === "aes" ? ["encrypt", "decrypt"] : ["sign"],
  );
}

const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

/** Encrypts a third-party secret for storage: `iv.ciphertext`, base64. */
export async function encryptSecret(secret: string, plaintext: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    await subkey(secret, "secrets", "aes"),
    new TextEncoder().encode(plaintext),
  );
  return `${b64(iv)}.${b64(new Uint8Array(ct))}`;
}

export async function decryptSecret(secret: string, stored: string): Promise<string> {
  const [iv, ct] = stored.split(".");
  if (!iv || !ct) throw new Error("malformed encrypted secret");
  const pt = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: unb64(iv) },
    await subkey(secret, "secrets", "aes"),
    unb64(ct),
  );
  return new TextDecoder().decode(pt);
}

/** An HMAC of `message` under the purpose's own key, base64url. */
export async function hmac(secret: string, purpose: KeyPurpose, message: string): Promise<string> {
  const sig = await crypto.subtle.sign(
    "HMAC",
    await subkey(secret, purpose, "hmac"),
    new TextEncoder().encode(message),
  );
  return b64(new Uint8Array(sig)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/**
 * A tamper-proof, expiring value (OAuth `state`): `payload.expiry.signature`. Each purpose signs with its own key,
 * so a value signed for one flow (Slack's state) never verifies in another (the SSO cookie).
 */
export async function signState(
  secret: string,
  purpose: KeyPurpose,
  payload: string,
  ttlSeconds = 600,
): Promise<string> {
  const body = `${payload}.${Math.floor(Date.now() / 1000) + ttlSeconds}`;
  return `${body}.${await hmac(secret, purpose, body)}`;
}

/** The payload of a signed state, or null when it is forged, expired, or signed for another purpose. */
export async function verifyState(
  secret: string,
  purpose: KeyPurpose,
  state: string,
): Promise<string | null> {
  const i = state.lastIndexOf(".");
  if (i < 0) return null;
  const body = state.slice(0, i);
  if (!safeEqual(state.slice(i + 1), await hmac(secret, purpose, body))) return null;
  const j = body.lastIndexOf(".");
  if (Number(body.slice(j + 1)) < Date.now() / 1000) return null;
  return body.slice(0, j);
}
