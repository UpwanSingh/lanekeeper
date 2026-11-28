// /.well-known/security.txt (RFC 9116): where to report a vulnerability. Expires is a year after each build, so
// a deployed site never advertises a stale file; the contact is the one the security page names.
import type { APIRoute } from "astro";

export const GET: APIRoute = ({ site }) => {
  const expires = new Date(Date.now() + 365 * 86_400_000).toISOString().replace(/\.\d{3}Z$/, "Z");
  const body = [
    "Contact: mailto:security@lanekeeper.dev",
    `Expires: ${expires}`,
    `Policy: ${new URL("/security", site)}`,
    `Canonical: ${new URL("/.well-known/security.txt", site)}`,
    "Preferred-Languages: en",
    "",
  ].join("\n");
  return new Response(body, { headers: { "Content-Type": "text/plain; charset=utf-8" } });
};
