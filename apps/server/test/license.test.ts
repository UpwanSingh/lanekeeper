import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { EVALUATION, LicenseError, resolveLicense, verifyLicense } from "../src/license.ts";

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const PUB = publicKey.export({ type: "spki", format: "pem" }).toString();
const NOW = new Date("2027-01-15T12:00:00Z");
const b64 = (s: string | Buffer) => Buffer.from(s).toString("base64url");

/** A license the way scripts/license/issue.ts writes one, with an optional raw payload for malformed cases. */
function issue(payload: Record<string, unknown>, key = privateKey): string {
  const body = `LK1.${b64(JSON.stringify(payload))}`;
  return `${body}.${b64(sign(null, Buffer.from(body), key))}`;
}
const valid = { id: "lic_1", licensee: "Acme Corp", seats: 25, issued: "2027-01-01", expires: "2027-12-31" };

describe("verifyLicense", () => {
  it("accepts a license signed by the owner's key", () => {
    expect(verifyLicense(issue(valid), PUB, NOW)).toEqual({ ...valid, state: "valid" });
  });

  it("refuses a license whose payload was edited after signing (more seats)", () => {
    const [, , sig] = issue(valid).split(".");
    const forged = `LK1.${b64(JSON.stringify({ ...valid, seats: 5000 }))}.${sig}`;
    expect(() => verifyLicense(forged, PUB, NOW)).toThrow(LicenseError);
  });

  it("refuses a license signed by another key", () => {
    const other = generateKeyPairSync("ed25519").privateKey;
    expect(() => verifyLicense(issue(valid, other), PUB, NOW)).toThrow(/signature/);
  });

  it("refuses malformed text and payloads that don't match the schema", () => {
    for (const text of ["", "hello", "LK1.abc", "LK2.a.b", `LK1.${b64("not json")}.${b64("x")}`])
      expect(() => verifyLicense(text, PUB, NOW)).toThrow(LicenseError);
    expect(() => verifyLicense(issue({ ...valid, seats: 0 }), PUB, NOW)).toThrow(LicenseError);
    expect(() => verifyLicense(issue({ ...valid, expires: "soon" }), PUB, NOW)).toThrow(LicenseError);
  });

  it("keeps working for 14 days after the expiry date, then refuses", () => {
    const expired = { ...valid, expires: "2027-01-10" };
    expect(verifyLicense(issue(expired), PUB, NOW).state).toBe("grace");
    expect(() => verifyLicense(issue(expired), PUB, new Date("2027-01-25T00:00:01Z"))).toThrow(/expired/);
  });

  it("ignores whitespace around the text (a file with a trailing newline)", () => {
    expect(verifyLicense(`\n  ${issue(valid)}\n`, PUB, NOW).licensee).toBe("Acme Corp");
  });
});

describe("resolveLicense", () => {
  it("runs as a 3-seat evaluation without a license", () => {
    expect(resolveLicense(undefined, PUB, NOW)).toEqual(EVALUATION);
    expect(EVALUATION.seats).toBe(3);
  });

  it("verifies a license when one is given, and refuses to start on a bad one", () => {
    expect(resolveLicense(issue(valid), PUB, NOW).seats).toBe(25);
    expect(() => resolveLicense("LK1.bad.bad", PUB, NOW)).toThrow(LicenseError);
  });
});
