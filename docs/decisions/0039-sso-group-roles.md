# 0039 — Roles from the identity provider's groups (SSO)

Status: accepted (2026-12-10)

## Context

Enterprise orgs that sign in with SSO still set each person's role (admin or member) by hand in Lanekeeper. Their
security reviews ask for the opposite: access comes from the directory, so adding someone to the "eng-leads" group
makes them an admin and removing them takes it away. ADR 0018 left groups → roles out.

How identity providers send groups (read 2026-12-10):

- Okta puts a `groups` claim in the ID token only when the app's authorization server defines it and the request
  asks for the `groups` scope (authorization-code flow; [Okta guide][okta]).
- Microsoft Entra ID sends group object IDs (GUIDs) in `groups`. Past 200 groups (150 in SAML) it drops the list and
  sends an overage marker in `_claim_names.groups`; the full list then needs a Microsoft Graph call with extra
  permissions ([Microsoft Learn][entra-overage], [group claims][entra-groups]).
- WorkOS returns the groups (and its own role mapping) in the SSO profile; Google's OIDC sends no groups
  ([WorkOS][workos]).

[okta]: https://developer.okta.com/docs/guides/customize-tokens-groups-claim/main
[entra-overage]: https://learn.microsoft.com/en-us/security/zero-trust/develop/configure-tokens-group-claims-app-roles
[entra-groups]: https://learn.microsoft.com/azure/active-directory/hybrid/how-to-connect-fed-group-claims
[workos]: https://workos.com/docs/sso/identity-provider-role-assignment

## Decision

An org on Enterprise can map identity-provider groups to roles. On each SSO sign-in through the org's own
connection, the mapping sets the person's role.

- **Configuration** (owners only, like the SSO connection itself; Enterprise to change it, removable on any plan): the claim that holds
  the groups (default `groups`), up to 100 mappings `group → admin | member` (the group as the IdP sends it: a name
  for Okta, an object ID for Entra), and whether the groups are **authoritative**. One row per org
  (`sso_role_config`), replaced as a whole and audited (`sso.roles_update`, `sso.roles_remove`).
- **Rule:** the most privileged matching group wins (admin over member). Without a match the person keeps their
  role, unless the groups are authoritative, in which case they become a member. Not authoritative, a mapping only
  ever promotes: an admin made by hand isn't silently demoted by a group nobody mapped.
- **Owners are never changed**, and an IdP can't grant `owner`: the roles are admin and member only. Ownership is
  billing and recovery, not access.
- **No groups, no change.** A missing claim, Entra's overage marker, or a value that isn't a list of strings means
  "groups unknown": the role stays and the server logs why. An IdP misconfiguration never demotes everyone.
- **Trust:** groups count only from the sign-in that verified against the org's own connection: its issuer and
  client for OIDC, its WorkOS organization for WorkOS. Nothing else sets roles from groups.
- **Okta's scope:** when a mapping exists and the issuer's discovery document lists `groups` in `scopes_supported`,
  the sign-in asks for it too. Issuers that don't list it aren't sent an unknown scope.
- **Plan:** below Enterprise the mapping stops applying and roles stay as they last were, like SSO enforcement
  after a downgrade (#116).
- **Effect:** a change is written before the session starts and audited as `member.role` by `system`, with the old
  and new role, `via: "sso_groups"` and the group that decided it. Org routes read the role from memberships on
  every request, so a demotion reaches the person's sessions and their tokens (an `admin`-scope token included) at
  once. Group names stay out of Slack.
- **SCIM** provisions people as members and never changes roles, so it doesn't compete: the sign-in mapping is the
  only source of roles from the directory. SCIM `Groups` stays an empty list (a later phase could feed the same
  mapping between sign-ins).

## Consequences

- A role follows the directory at the next sign-in, not the moment the group changes. Removing someone from the
  directory still ends access at once through SCIM deactivation; a role change waits for their next sign-in.
- Entra customers with more than 200 groups must filter the groups claim (groups assigned to the application)
  for the mapping to apply. Fetching overage groups from Graph would need extra permissions; not done.
- Not done: mapping SAML attributes directly (SAML arrives through WorkOS), and roles beyond admin and member.
