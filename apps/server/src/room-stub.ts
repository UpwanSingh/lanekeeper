// A stub room namespace for the self-hosted server. The cloud's RepoRoom Durable Object uses Workers-specific
// APIs (hibernatable WebSockets, per-DO SQLite, alarms); porting it to Node is a v2.1 follow-up. Until then, a
// self-hosted server refuses WebSocket upgrades with 503 and reports zero live counts in the overview, so every
// other API route behaves as it does in the cloud.
export const SELF_HOST_ROOM_UNSUPPORTED =
  "Team sync is hosted-only in this release. Point your clients at Lanekeeper Cloud, or wait for self-host v2.1.";

/** Matches the subset of `c.env.ROOM` the Hono app touches: `.getByName(id).fetch(req)` and `.summary()`. */
export const ROOM_STUB = {
  getByName(_id: string) {
    return {
      fetch: async (): Promise<Response> =>
        new Response(
          JSON.stringify({ error: { code: "not_supported", message: SELF_HOST_ROOM_UNSUPPORTED } }),
          {
            status: 503,
            headers: { "Content-Type": "application/json" },
          },
        ),
      summary: async () => ({ lanes: 0, agents: 0, openHigh: 0, openWarn: 0 }) as const,
    };
  },
};
