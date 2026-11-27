---
title: Single sign-on
description: Sign in through your identity provider with OpenID Connect, and require it for your organization.
availability: Team service, OpenID Connect; SAML and SCIM planned
---

An organization can let its people sign in to Lanekeeper through its own identity provider (Okta, Entra ID, Google
Workspace, Keycloak, or any OpenID Connect provider).

## Connect your identity provider

1. In your identity provider, create an OpenID Connect web application: authorization code flow, client
   authentication `client_secret_basic`, scopes `openid email profile`. Register the redirect URI shown in the
   dashboard under Settings → Single sign-on.
2. In Settings → Single sign-on, an owner or admin enters:
   - the **issuer URL** (https; its `/.well-known/openid-configuration` must name the same issuer)
   - the **client id** and **client secret**
   - the **email domains** allowed to join, for example `acme.com`
3. People choose "Single sign-on" on the sign-in page and enter the organization's short name.

The first time someone signs in, their Lanekeeper account is created and they join the organization as a member.
They can only sign in if their email is in one of your domains and your provider doesn't mark it unverified, even
when the provider lets anyone sign up. SSO accounts are never merged with existing GitHub accounts by email.

## Require SSO

With "Require SSO for admins and members", members reach the organization only through your identity provider:
in the browser, and with API tokens or `lk login` sign-ins created from an SSO session. Tokens made earlier from a
GitHub session stop working for them. Owners can always sign in with GitHub, so the organization can't be locked
out.

## How it's checked

Sign-in uses the authorization code flow with PKCE. Lanekeeper accepts an ID token only if:

- its signature verifies against your provider's published keys (RS256 or ES256; never unsigned)
- it was issued by your issuer, for Lanekeeper's client id
- it is current, and carries the one-time value from this sign-in

Sign-in can only start from the Lanekeeper sign-in page, so another site can't sign you in to an account that isn't
yours.

## Not yet

SAML, SCIM directory sync, DNS domain verification, and changing an SSO member's role. SSO members join as
members; owners manage the organization.
