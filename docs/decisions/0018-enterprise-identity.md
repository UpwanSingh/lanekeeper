# 0018 — Enterprise identity: SCIM, verified domains, SAML through WorkOS, roles

- Status: accepted
- Date: 2026-11-27
- Milestone: M14 (follow-up to M13 / ADR 0015)

## Context

PLAN.md §26: SAML + OIDC, domain verification, enforced SSO, SCIM directory sync, an admin page. ADR 0015 shipped
per-org OpenID Connect and deferred the rest. Sources (retrieved 2026-11-27): RFC 7644; Okta's SCIM 2.0 guide
(developer.okta.com/docs/api/openapi/okta-scim/guides/scim-20); Microsoft Entra's SCIM guide and its known
compatibility issues page; WorkOS SSO reference (Get authorization URL; Get profile and token); Cloudflare's
DNS-over-HTTPS JSON API.

## Contract

- **SCIM.** `application/scim+json`; ListResponse `{schemas, totalResults, startIndex, itemsPerPage, Resources}`
  with integer counts, 1-based `startIndex`; Error `{schemas, status: "<code>", detail, scimType?}`; 409 `uniqueness`
  on duplicates. Okta looks users up with `filter=userName eq "…"` (`startIndex`, `count=100`), POSTs users with a
  placeholder `password`, updates with PUT, deactivates with a path-less `{op:"replace", value:{active:false}}`, and
  never DELETEs. Entra filters on `userName` and `externalId`, sends `op` as `Add`/`Replace`/`Remove` (match
  case-insensitively), deactivates with `path:"active"` and often the string `"False"`, and does DELETE (204).
  Deactivated users must still be returned.
- **WorkOS.** `GET https://api.workos.com/sso/authorize?client_id&redirect_uri&response_type=code&state&organization`
  (+ `code_challenge`); `POST /sso/token` JSON `{client_id, client_secret: <API key>, grant_type:
  "authorization_code", code, code_verifier}` → `{access_token, profile: {id, email, organization_id,
  connection_id, connection_type, …}}`. WorkOS doesn't verify emails.
- **DoH.** `GET https://cloudflare-dns.com/dns-query?name=…&type=TXT` with `Accept: application/dns-json` →
  `{Status, Answer[{type: 16, data}]}` (Status 0 NOERROR, 3 NXDOMAIN). TXT `data` quoting isn't documented: quotes
  are stripped and split strings joined.

## Decision

- **SCIM** (`apps/cloud/src/scim.ts`, migration 0008) at `/v1/scim/v2` with one bearer token per org
  (`lk_scim_` + 40 base62, stored as SHA-256; owners/admins create, rotate, disable). Users: list with `userName` /
  `externalId eq` filters and paging, create, get, PUT, PATCH, DELETE; Groups returns an empty list and
  ServiceProviderConfig answers probes. Active ⇒ membership (role member); inactive or deleted ⇒ membership removed
  (never the last owner). Only the attributes used are stored (never `password`). Audited (`scim.*`).
- **SSO ↔ SCIM:** an SSO sign-in whose email matches a provisioned user *in the same org* attaches to that user;
  one the directory deactivated is refused. This links by email only within one org and its own directory, so
  ADR 0015's rule (never merge identities across accounts by email) still holds.
- **Verified domains** (`domains.ts`, migration 0009): TXT `_lanekeeper.<domain>` =
  `lanekeeper-verification=<token>`, checked over DoH (`DNS_RESOLVER_URL` overrides); one org per verified domain
  (partial unique index). The SSO start form takes a work email; its domain picks the org.
- **WorkOS** (`sso.ts`, migration 0010: `kind`, `provider_org`): a connection of kind `workos` stores the WorkOS
  client id, API key (encrypted with SECRETS_KEY) and organization. Start redirects to WorkOS with state and PKCE
  (the same signed cookie as OIDC); the callback redeems the code and requires `profile.organization_id` to be the
  configured organization, then the allowed domains. Identities are keyed `(org, "workos:<org_id>", profile.id)`.
  `WORKOS_API_URL` overrides the base for tests.
- **Roles:** `PATCH /v1/orgs/:org/members/:userId` (owners any role; admins member↔admin; an owner always remains);
  audited `member.role`; a role selector in the dashboard.

## Consequences

- Groups → roles mapping and SCIM Bulk aren't implemented; SSO isn't plan-gated (PLAN.md lists it under Enterprise).
- Tested against mocks only: Okta- and Entra-shaped SCIM requests, a mock WorkOS that checks the client, API key and
  PKCE verifier, a mock DoH resolver. Not verified with real Okta, Entra or WorkOS accounts.
