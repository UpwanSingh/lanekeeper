// www.lanekeeper.dev: every request gets a permanent redirect to the same path and query on the apex domain, the
// site's canonical host (ADR 0022 amendment). Runs only for www requests; the site itself stays a script-free Worker.
const APEX = "https://lanekeeper.dev";

export default {
  fetch(request: Request): Response {
    const url = new URL(request.url);
    return Response.redirect(`${APEX}${url.pathname}${url.search}`, 301);
  },
};
