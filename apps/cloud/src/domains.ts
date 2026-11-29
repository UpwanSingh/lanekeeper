// Domain verification (PLAN.md §26; ADR 0018): an org proves it controls a domain by publishing a TXT record at
// `_lanekeeper.<domain>`, checked over DNS-over-HTTPS (Cloudflare's JSON API by default; DNS_RESOLVER_URL overrides).
// A verified domain routes SSO sign-ins by email address. Lookup failures are reported, never thrown.
import { z } from "zod";
import type { AppEnv } from "./auth.ts";
import { newSecret } from "./crypto.ts";
import type { Db } from "./db.ts";

export const RECORD_PREFIX = "_lanekeeper";
const VALUE_PREFIX = "lanekeeper-verification=";

export interface DomainRow {
  domain: string;
  token: string;
  created_at: string;
  verified_at: string | null;
}

export const recordFor = (d: DomainRow) => ({
  name: `${RECORD_PREFIX}.${d.domain}`,
  type: "TXT",
  value: `${VALUE_PREFIX}${d.token}`,
});

export async function addDomain(db: Db, orgId: string, domain: string, by: string): Promise<DomainRow> {
  const existing = await db.first<DomainRow>(
    "SELECT domain, token, created_at, verified_at FROM org_domains WHERE org_id = ? AND domain = ?",
    orgId,
    domain,
  );
  if (existing) return existing;
  const row: DomainRow = {
    domain,
    token: newSecret(32),
    created_at: new Date().toISOString(),
    verified_at: null,
  };
  await db.run(
    "INSERT INTO org_domains (org_id, domain, token, created_by, created_at) VALUES (?, ?, ?, ?, ?)",
    orgId,
    domain,
    row.token,
    by,
    row.created_at,
  );
  return row;
}

const DohAnswer = z.object({
  Status: z.number(),
  Answer: z.array(z.object({ type: z.number(), data: z.string() })).optional(),
});

/** TXT strings at `name`: quotes removed and split strings joined (`"a" "b"` → `ab`). */
export async function txtRecords(env: AppEnv, name: string): Promise<string[] | { error: string }> {
  const url = new URL(env.DNS_RESOLVER_URL ?? "https://cloudflare-dns.com/dns-query");
  url.searchParams.set("name", name);
  url.searchParams.set("type", "TXT");
  try {
    const res = await fetch(url, {
      headers: { Accept: "application/dns-json" },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return { error: `the DNS resolver answered ${res.status}` };
    const body = DohAnswer.parse(await res.json());
    if (body.Status === 3) return []; // NXDOMAIN: no such name yet
    if (body.Status !== 0) return { error: `the DNS lookup failed (rcode ${body.Status})` };
    return (body.Answer ?? [])
      .filter((a) => a.type === 16)
      .map((a) => [...a.data.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]!).join("") || a.data);
  } catch (err) {
    console.warn(`domains: TXT lookup for ${name}: ${String(err)}`);
    return { error: "the DNS lookup didn't answer" };
  }
}

export type VerifyResult = "verified" | "not_found" | "taken" | { error: string };

/** Checks the domain's TXT record and marks it verified; a domain another org verified first stays theirs. */
export async function verifyDomain(
  env: AppEnv,
  db: Db,
  orgId: string,
  row: DomainRow,
): Promise<VerifyResult> {
  const records = await txtRecords(env, recordFor(row).name);
  if (!Array.isArray(records)) return records;
  if (!records.includes(recordFor(row).value)) return "not_found";
  const other = await db.first(
    "SELECT 1 FROM org_domains WHERE domain = ? AND verified_at IS NOT NULL AND org_id <> ?",
    row.domain,
    orgId,
  );
  if (other) return "taken";
  await db.run(
    "UPDATE org_domains SET verified_at = ? WHERE org_id = ? AND domain = ?",
    new Date().toISOString(),
    orgId,
    row.domain,
  );
  return "verified";
}

/** The org that verified the domain of `email`, if any. */
export async function orgForEmail(db: Db, email: string): Promise<string | null> {
  const domain = email.split("@").at(-1)?.toLowerCase();
  if (!domain || !email.includes("@")) return null;
  const row = await db.first<{ org_id: string }>(
    "SELECT org_id FROM org_domains WHERE domain = ? AND verified_at IS NOT NULL",
    domain,
  );
  return row?.org_id ?? null;
}
