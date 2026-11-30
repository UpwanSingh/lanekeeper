// Issues a self-host license (ADR 0029): signs the payload with the owner's Ed25519 key and prints the license, which
// the customer sets as LANEKEEPER_LICENSE or saves as license.key beside the server's database. The private key
// stays on the owner's machine (SETUP.md, "Self-host licenses"); the server holds only the public half.
//
//   node scripts/license/issue.ts --licensee "Acme Corp" --seats 50 --expires 2027-12-31 [--key <pem>]
import { createPrivateKey, randomBytes, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { LICENSE_PUBLIC_KEY, LicensePayloadSchema, verifyLicense } from "../../apps/server/src/license.ts";

const { values } = parseArgs({
  options: {
    licensee: { type: "string" },
    seats: { type: "string" },
    expires: { type: "string" },
    key: { type: "string", default: join(homedir(), ".config", "lanekeeper", "license-signing.pem") },
  },
});
const payload = LicensePayloadSchema.parse({
  id: `lic_${randomBytes(6).toString("hex")}`,
  licensee: values.licensee,
  seats: Number(values.seats),
  issued: new Date().toISOString().slice(0, 10),
  expires: values.expires,
});
const body = `LK1.${Buffer.from(JSON.stringify(payload)).toString("base64url")}`;
const signature = sign(null, Buffer.from(body), createPrivateKey(readFileSync(values.key, "utf8")));
const license = `${body}.${signature.toString("base64url")}`;
// The same check the server runs, against the key it ships with: a license from the wrong key never goes out.
verifyLicense(license, LICENSE_PUBLIC_KEY);
console.error(`${payload.id}: ${payload.licensee}, ${payload.seats} users, until ${payload.expires}`);
console.log(license);
