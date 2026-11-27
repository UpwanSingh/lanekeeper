# 0015 — Single sign-on over OpenID Connect

- Status: accepted
- Date: 2026-11-26
- Milestone: M13 (SSO, self-host, hardening — v2)

## Context

PLAN.md §26 names WorkOS (SAML + OIDC, domain verification, enforced SSO, optional SCIM). The M13 gate (§33) is
"SSO login works against a test IdP (mock SAML/OIDC)". There is no WorkOS account in this build, and SAML needs
XML-dsig both to implement and to mock faithfully. OIDC can be implemented from the spec and tested end to end
against a mock IdP with real RSA signatures.

Docs read 2026-11-26 (openid.net): OpenID Connect Core 1.0 §3.1.2.1 (authentication request: `state`, `nonce`),
§3.1.3.7 (ID token validation), §9 (client authentication); OpenID Connect Discovery 1.0 §3 (provider metadata)
and §4 / §4.3 (configuration location and issuer validation). RFC 7636 (PKCE, S256). RFC 6749 §2.3.1 (client
credentials in HTTP Basic are form-encoded first). The Core sections came back as a summary rather than verbatim
text; the rules below follow the summary and the verbatim claim definitions in Core §2.

## Contract (as documented)

- Discovery: `<issuer>/.well-known/openid-configuration` (trailing slash removed); `issuer`, `authorization_endpoint`,
  `token_endpoint`, `jwks_uri` are required; the document's `issuer` MUST be identical to the issuer used to fetch
  it, or the document MUST NOT be used. `issuer` is https with no query or fragment.
- ID token (Code flow): `iss` MUST exactly match; `aud` MUST contain our client id; with several audiences `azp`
  SHOULD be checked, and when present MUST be our client id; signature over the issuer's keys (RS256 is the
  default; `none` is never valid for an ID token); the current time MUST be before `exp`; `nonce` MUST equal the
  value sent.
- Client authentication defaults to `client_secret_basic`.

## Decision

- **Generic per-org OIDC** instead of WorkOS: an org's owner or admin saves an issuer, client id and client secret
  (`PUT /v1/orgs/:org/sso`, validated by fetching discovery; the secret is AES-GCM-encrypted under `SECRETS_KEY`).
  WorkOS remains a possible provider behind the same routes later; any OIDC IdP (Okta, Entra ID, Google Workspace,
  Keycloak, WorkOS itself) works today.
- **Flow**: the dashboard's sign-in form POSTs `org` to `/v1/auth/sso/start`, which accepts it only with
  `Origin` = the dashboard. A cross-site page can't start a sign-in in a visitor's browser to an org and IdP that
  it controls (login CSRF); the callback is useless without the cookie start sets. Start redirects to the IdP with
  `response_type=code`, `scope=openid email profile`, a random `state`, a random `nonce` and a PKCE S256 challenge.
  The org id, state, nonce and verifier sit in an HttpOnly, SameSite=Lax cookie signed with `SECRETS_KEY` (10
  minutes). `GET /v1/auth/sso/callback` checks the state against the cookie in constant time, clears the cookie,
  exchanges the code (client_secret_basic + `code_verifier`), and validates the ID token per the contract above.
  It always checks the signature against the JWKS (stricter than required for tokens fetched straight from the
  token endpoint), accepts only RS256 and ES256, and allows 60 s of clock skew. Then it starts a browser session
  that records the org it signed in through.
- **Who may join**: each connection lists its allowed email domains, and saving one requires at least one. A
  sign-in needs an email whose domain is listed (exact match). An email the IdP marks `email_verified: false` is
  refused; an absent claim is accepted, because Entra ID and others omit it. This stops an IdP with open sign-up
  (a public Google OAuth app, self-registration in Auth0 or Keycloak) from admitting anyone who knows the org's
  short name.
- **Identities**: `sso_identities(org, issuer, subject) → user`. They are **never matched to an existing account by
  email**. There is no domain verification, so an org's IdP could assert anyone's address. On first sign-in a user
  is created and added to the org as a member (just-in-time provisioning). A returning identity whose membership
  was removed is refused.
- **Users without GitHub**: `users.github_id` is `INTEGER UNIQUE NOT NULL`. Making it nullable needs a table
  rebuild. Under D1's always-on foreign keys, the `DROP TABLE` in a rebuild would cascade-delete memberships,
  sessions and tokens. So SSO users get a random negative id, up to 52 bits: GitHub ids are positive, and dev
  sign-in now accepts positive ids only. Their email is their `login`. A GitHub login can't contain `@`, so an
  invite addressed to a GitHub login never matches an SSO user. Recorded as schema debt.
- **Enforced SSO**: a principal reaches an org's routes (`memberOrg`/`memberRepo`, which cover every org- and
  repo-scoped route, including the room) only if it came through that org's SSO. Otherwise it gets
  `403 sso_required`, and the dashboard then offers "Sign in with SSO". For a browser session, that means it signed
  in through the org's SSO. For an API token, it means the session that minted it, or approved its CLI device
  code, did: tokens and device codes record the minting session's SSO org. So a member blocked in the browser
  can't mint a token and use that instead, and tokens minted before enforcement stop working for non-owners.
  Owners are exempt, so enforcement can't lock an org out.
- **Where the server may be sent** (SSRF): the issuer and every endpoint must be https, and IP literals in
  loopback, private, link-local, CGNAT and unspecified ranges are refused, as are `localhost` names. Outside local
  development (`DEV_LOGIN=1` on a local `API_URL`), that leaves an org admin no way to aim the server at its own
  network. Requests to the IdP never follow redirects, and failures are reported without the network error or the
  status code, so they can't be used as a port scanner. On Cloudflare, Workers can't reach private networks
  anyway. On a self-hosted server, a public DNS name that resolves to an internal address isn't caught (no DNS
  check), so SETUP.md asks operators to restrict the server's outbound traffic.
- **Dashboard**: sign-in gains "Single sign-on" (org short name → a form POST to start). Settings gains a "Single
  sign-on" section (issuer, client id, secret, allowed email domains, require-SSO, remove). It shows the exact
  redirect URI the server uses, which the API returns, so the two can't drift. The API's CORS allows `PUT` for the
  save.

## Deviations from PLAN.md

- **No SAML, no WorkOS, no SCIM, no domain verification** (§26). OIDC covers the gate's "mock SAML/OIDC". SAML,
  SCIM directory sync and DNS domain verification are v2.1; domain verification is also what could later allow
  safe email-based account linking.
- **No role management for SSO users**: they join as members, and there's no route to change roles yet. Owners
  keep managing the org from GitHub sign-in. A role-change route is a follow-up.

## Security review (M13)

A review agent went over the first version of this feature and found eight problems; all are fixed, with tests:

1. **High**: a member blocked by enforcement could mint an API token, or approve a CLI device code, from the same
   GitHub session and use that instead. Tokens and device codes now carry the minting session's SSO org, and
   enforcement applies to them.
2. **High**: CORS didn't allow `PUT`, so the dashboard could never save SSO settings (the API-level tests didn't
   go through a browser). Now allowed, with a preflight test.
3. **Medium**: login CSRF. An attacker's page could start a sign-in, through a plain GET, to the attacker's own org
   and IdP, and the victim would be silently signed in to the attacker's account. Start is now a POST that requires
   the dashboard's `Origin`.
4. **Medium**: SSRF. Only plain-http loopback was refused, fetches followed redirects, and network errors were
   echoed back. Fixed as described above.
5. **Medium**: anyone the IdP authenticated became a member, and unverified emails became display names. Allowed
   domains are now required, and `email_verified: false` is refused.
6. **Medium**: the "members can't change SSO" test was refused on CSRF, not on the role. It now sends a valid CSRF
   token and checks the error code.
7. **Low**: a signature that isn't base64url, or two first sign-ins for the same subject at once, gave a 500. Both
   are now clean outcomes.
8. **Low**: test gaps (ES256, unknown `kid`, wrong `azp`, future `iat`, missing `nonce`, internal hosts outside
   local dev, redirects, error echo). All are now covered.

Residual risks: none for state replay since M14: the callback records each state id in `sso_used_states`
(migration 0004) and refuses a second use. A self-hosted
server can still be pointed at an internal service through a public DNS name (see above). SSO isn't
plan-gated yet (PLAN.md lists it under Enterprise).

## Consequences

- Verified in workerd against a mock IdP with real RSA (RS256) and EC (ES256) keys:
  - Sign-in with PKCE works, and the same subject returns as the same user.
  - ID tokens are refused, each for its own stated reason: another key's signature, `alg: none`, an unknown
    `kid`, a signature that isn't base64url, another audience, several audiences without `azp`, the wrong `azp`,
    another issuer, expired, issued in the future, the wrong nonce, no nonce.
  - Start is refused without the dashboard's Origin and over GET. A mismatched or missing state cookie and an IdP
    error are refused.
  - Emails outside the allowed domains, unverified emails and missing emails are refused. There is no email
    linking to an existing account.
  - On save, discovery naming another issuer, plain http and malformed domains are refused. The CORS preflight
    allows `PUT`. A member with a valid CSRF token can't change SSO.
  - Enforcement blocks a GitHub-session member and their tokens, both old and new, and their CLI sign-in. The
    owner, an SSO session and its tokens and CLI sign-in get through.
  - A removed member stays out. An SSO user can't accept a GitHub-addressed invite.
- Node unit tests cover the internal-host rules outside local development, the email rule, never following
  redirects, not echoing network errors, and malformed tokens. The dashboard's SSO sign-in form and settings
  section pass axe in light and dark.
- **Unverified**: no real IdP (Okta, Entra, Google, Keycloak) has been tried. Since M14 the JWKS is cached for
  10 minutes per issuer, and a token naming an unknown `kid` triggers one fresh fetch (key rotation).
