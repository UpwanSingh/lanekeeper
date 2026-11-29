// /.well-known/security.txt (RFC 9116): where to report a vulnerability. Expires is a year after each build, so
// a deployed site never advertises a stale file; the contact is the one the security page names (GitHub's private
// vulnerability reporting, until the project has a domain with mailboxes).
import type { APIRoute } from "astro";
import { SITE } from "../../data/site.ts";

export const GET: APIRoute = ({ site }) => {
  const expires = new Date(Date.now() + 365 * 86_400_000).toISOString().replace(/\.\d{3}Z$/, "Z");
  const body = [
    `Contact: mailto:${SITE.email.security}`,
    `Contact: ${SITE.securityAdvisories}`,
    `Expires: ${expires}`,
    `Policy: ${new URL("/security", site)}`,
    `Canonical: ${new URL("/.well-known/security.txt", site)}`,
    "Preferred-Languages: en",
    "",
  ].join("\n");
  return new Response(body, { headers: { "Content-Type": "text/plain; charset=utf-8" } });
};
