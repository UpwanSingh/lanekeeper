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

/** AES-GCM key from the SECRETS_KEY Worker secret (SHA-256 of it, so any long random string works). */
async function aesKey(secret: string): Promise<CryptoKey> {
  const raw = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

/** Encrypts a third-party secret for storage: `iv.ciphertext`, base64. */
export async function encryptSecret(secret: string, plaintext: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    await aesKey(secret),
    new TextEncoder().encode(plaintext),
  );
  return `${b64(iv)}.${b64(new Uint8Array(ct))}`;
}

export async function decryptSecret(secret: string, stored: string): Promise<string> {
  const [iv, ct] = stored.split(".");
  if (!iv || !ct) throw new Error("malformed encrypted secret");
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(iv) }, await aesKey(secret), unb64(ct));
  return new TextDecoder().decode(pt);
}

async function hmac(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return b64(new Uint8Array(sig)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/** A tamper-proof, expiring value (OAuth `state`): `payload.expiry.signature`. */
export async function signState(secret: string, payload: string, ttlSeconds = 600): Promise<string> {
  const body = `${payload}.${Math.floor(Date.now() / 1000) + ttlSeconds}`;
  return `${body}.${await hmac(secret, body)}`;
}

/** The payload of a signed state, or null when it is forged or expired. */
export async function verifyState(secret: string, state: string): Promise<string | null> {
  const i = state.lastIndexOf(".");
  if (i < 0) return null;
  const body = state.slice(0, i);
  if (!safeEqual(state.slice(i + 1), await hmac(secret, body))) return null;
  const j = body.lastIndexOf(".");
  if (Number(body.slice(j + 1)) < Date.now() / 1000) return null;
  return body.slice(0, j);
}
