// Where the project lives, in one place for everything the CLI writes or prints (ADR 0023): the GitHub owner the
// repository, the published Action and the plugin marketplace sit under, and the website. Only an owned namespace
// may appear here: a workflow `lk init` writes runs whatever `uses:` names, so a name anyone can register would
// hand them every user's CI.
export const GITHUB_OWNER = "UpwanSingh";
/** The main repository (releases, plugin marketplace, issues). */
export const REPO = `${GITHUB_OWNER}/lanekeeper`;
/** The repository the release workflow publishes the built GitHub Action to (moving `v1` tag). */
export const ACTION_REPO = `${GITHUB_OWNER}/lanekeeper-action`;
/** The website (apps/web/scripts/site-url.ts has the same default; the docs are under /docs). */
export const SITE_URL = "https://getlanekeeper.pages.dev";
