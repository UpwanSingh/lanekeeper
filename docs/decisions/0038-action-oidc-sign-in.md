# 0038 — The Action signs in with GitHub's OIDC token (no stored cloud-token)

Status: proposed (2026-12-09)

## Context

To report pull request checks to the dashboard, run the landing queue, or read the org policy, the GitHub Action
needs a Lanekeeper API token today: someone creates it in Settings → API tokens, copies it, and pastes it into the
repository's secrets as `cloud-token`. It's the step trial teams are most likely to drop, and a long-lived secret
in every repository that has to be rotated by hand.

GitHub Actions can mint a short-lived OpenID Connect token for a run (`permissions: id-token: write`), signed by
`https://token.actions.githubusercontent.com` and naming the repository by stable numeric ids
(`repository_id`, `repository_owner_id`). Cloud providers accept it in place of stored keys. No GitHub App or
account setup is needed on our side: the issuer is GitHub's, the keys are published at its discovery document.

## Decision

The Action can exchange the run's OIDC token for a short-lived Lanekeeper token instead of using a stored
`cloud-token`.

- **Who may sign in.** A Lanekeeper org trusts a GitHub repository by its `repository_id` (and the
  `repository_owner_id` that came with it), never by name: names can be renamed or recycled. Trust is per org and
  per Lanekeeper repository, and only an owner or admin grants it.
- **How trust is granted (approve once).** The workflow names its org (`cloud-org: acme`). The first run from a
  repository the org hasn't approved is refused (`403 oidc_not_approved`, a notice in the run, never a failed job)
  and recorded as a pending request: repository name, its ids, the workflow, the time. The dashboard shows it under
  Settings ("acme/app's GitHub Actions asked to sign in. Allow?"), and the admin allows or dismisses it. The
  repository must already be linked to the org (by its remote, as today); the request names the linked repository it
  matched. Later runs sign in without anything stored.
- **Why this is safe.**
  - Only GitHub can mint a token naming `repository_id` 456, and only workflows in that repository can ask for one.
    Pull requests from forks get read-only permissions, so they can't request `id-token: write`, unless an admin
    turned on "Send write tokens to workflows from pull requests".
  - A run names the org it reports to, so another org approving the same repository receives nothing: the
    repository's own workflow file decides where its data goes.
  - An org can only be written to by repositories its own admin approved, exactly the trust a pasted token gives
    today.
- **What the server checks.**
  - The RS256 signature against GitHub's published keys (`jwks_uri` from
    `https://token.actions.githubusercontent.com/.well-known/openid-configuration`, cached by `kid`, refreshed on an
    unknown `kid`, at most once a minute).
  - `iss`; `aud` equal to `lanekeeper` (the Action asks for it; GitHub's default audience is the owner's URL, which
    we refuse); `exp` and `nbf` with 60 s of skew.
  - `event_name` among the events the Action runs on (`push`, `pull_request`, `pull_request_target`, `merge_group`,
    `workflow_dispatch`, `schedule`); Dependabot's `dynamic` is refused.
  - Both ids match an approval for the named org and the linked repository. Names in the token (`repository`) are
    only shown, never trusted.
- **What it returns.** `POST /v1/auth/github-oidc {org, token}` → a Lanekeeper token limited to that one
  repository, with the `ci` scope, valid for one hour, and not stored as a user's token. It acts as the org's
  CI identity: audit events name "GitHub Actions (acme/app)".
- **The Action.** With `cloud-org` set and no `cloud-token`, it asks GitHub for a token with audience `lanekeeper`
  (`ACTIONS_ID_TOKEN_REQUEST_URL`/`_TOKEN`) and exchanges it. Without `id-token: write` it says what to add, and goes
  on without the cloud. `cloud-token` keeps working, and wins when both are set. `lk init --ci` writes
  `id-token: write` and `cloud-org` instead of a secret.
- **Plans.** It's sign-in only: what the run may then do is gated by the org's plan, as with a token.
  Self-hosted servers accept GitHub.com tokens the same way. GitHub Enterprise Server uses another issuer and isn't
  supported yet.

## Consequences

- Setting up the Action becomes: link the repository, add two lines to the workflow, approve once in the dashboard.
  No secret to create, paste, rotate or leak.
- One more public endpoint, whose input is attacker-controlled. It's rate limited like sign-in, refuses anything that
  doesn't verify before touching the database, and never says whether an org or repository exists to an unverified
  caller.
- Pending requests are kept 30 days and only shown to the org's owners and admins.
