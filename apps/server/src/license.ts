// Self-host license keys (PLAN.md §27, ADR 0029). A license is `LK1.<payload>.<signature>`: the payload is base64url
// JSON (licensee, seats, issue and expiry dates), signed with the owner's Ed25519 key by scripts/license/issue.ts.
// The server verifies it offline at start-up against the public key below; no network call, no phone-home.
import { createPublicKey, verify } from "node:crypto";
import { z } from "zod";

/** The owner's license-signing public key; the private half never leaves the owner's machine (SETUP.md). */
export const LICENSE_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEA2Yb8GYGcgJWvDM1fKLIMod9nurC2mF5wvteMWaNRGFI=
-----END PUBLIC KEY-----`;

/** Days a server keeps starting after its license's expiry date, so a renewal has time to arrive. */
export const GRACE_DAYS = 14;

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "a YYYY-MM-DD date");
export const LicensePayloadSchema = z.strictObject({
  id: z.string().min(1).max(64),
  licensee: z.string().min(1).max(200),
  seats: z.number().int().min(1).max(100_000),
  issued: day,
  expires: day,
});
export type LicensePayload = z.infer<typeof LicensePayloadSchema>;

export interface License extends LicensePayload {
  /** `grace`: past the expiry date but within GRACE_DAYS; `evaluation`: no license given. */
  state: "valid" | "grace" | "evaluation";
}

/** Without a license the server runs as an evaluation: every feature, at most three users. */
export const EVALUATION: License = {
  id: "evaluation",
  licensee: "Evaluation",
  seats: 3,
  issued: "",
  expires: "",
  state: "evaluation",
};

export class LicenseError extends Error {
  override name = "LicenseError";
}

/** Verifies a license's signature, shape and expiry; throws LicenseError with the reason otherwise. */
export function verifyLicense(text: string, publicKeyPem: string, now = new Date()): License {
  const parts = text.trim().split(".");
  if (parts.length !== 3 || parts[0] !== "LK1" || !parts[1] || !parts[2])
    throw new LicenseError("the license isn't in the LK1.<payload>.<signature> form");
  const [, payload, signature] = parts as [string, string, string];
  const signed = verify(
    null,
    Buffer.from(`LK1.${payload}`),
    createPublicKey(publicKeyPem),
    Buffer.from(signature, "base64url"),
  );
  if (!signed)
    throw new LicenseError("the license signature doesn't match; it was edited or not issued by Lanekeeper");
  let json: unknown;
  try {
    json = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    throw new LicenseError("the license payload isn't valid JSON");
  }
  const parsed = LicensePayloadSchema.safeParse(json);
  if (!parsed.success)
    throw new LicenseError(`the license payload is invalid: ${parsed.error.issues[0]?.message}`);
  const lic = parsed.data;
  // The license is good through the whole expiry day (UTC), then for GRACE_DAYS more.
  const endOfDay = Date.parse(`${lic.expires}T23:59:59.999Z`);
  if (Number.isNaN(endOfDay)) throw new LicenseError(`the license expiry ${lic.expires} isn't a date`);
  const graceEnd = endOfDay + GRACE_DAYS * 24 * 60 * 60 * 1000;
  if (now.getTime() > graceEnd) throw new LicenseError(`the license expired on ${lic.expires}`);
  return { ...lic, state: now.getTime() > endOfDay ? "grace" : "valid" };
}

/** The license the server runs under: the evaluation without one, the verified license otherwise. */
export function resolveLicense(
  text: string | undefined,
  publicKeyPem = LICENSE_PUBLIC_KEY,
  now = new Date(),
): License {
  if (text === undefined || text.trim() === "") return EVALUATION;
  return verifyLicense(text, publicKeyPem, now);
}
