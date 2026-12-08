// The live view when the room refuses the dashboard: a plan refusal is the plan notice with its way to upgrade;
// anything else is an error.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ApiError } from "../src/api.ts";
import { partyName, RoomGate } from "../src/pages/live.tsx";
import type { LiveRoom } from "../src/room.ts";

const denied = (problem: ApiError | null): LiveRoom => ({
  status: "denied",
  state: null,
  problem,
  ack: async () => null,
});

describe("RoomGate", () => {
  it("shows the Team plan notice, linking billing, when the trial has ended", () => {
    const html = renderToStaticMarkup(
      <RoomGate
        room={denied(
          new ApiError(403, "plan_required", "Team sync needs the Team plan (the trial has ended).", "team"),
        )}
        orgSlug="acme"
      >
        {() => null}
      </RoomGate>,
    );
    expect(html).toContain("Team sync needs the Team plan (the trial has ended).");
    expect(html).toContain('href="/acme/settings#billing"');
    expect(html).not.toContain('role="alert"');
  });

  it("shows any other refusal as an error", () => {
    const html = renderToStaticMarkup(
      <RoomGate room={denied(new ApiError(404, "not_found", "No such repository."))} orgSlug="acme">
        {() => null}
      </RoomGate>,
    );
    expect(html).toContain('role="alert"');
    expect(html).toContain("No such repository.");
    expect(html).not.toContain("settings#billing");
  });
});

describe("partyName", () => {
  const lanes = [{ id: "L1", label: "moscow" }] as unknown as Parameters<typeof partyName>[1];
  const repos = new Map([["r-web", "acme/web"]]);

  it("names a lane by its label, and R11's other repository by the org's name for it", () => {
    expect(partyName("L1", lanes, repos)).toBe("moscow");
    expect(partyName("repo:r-web", lanes, repos)).toBe("acme/web");
  });

  it("falls back for a lane that left and a repository it can't name", () => {
    expect(partyName("L9", lanes, repos)).toBe("a lane that left");
    expect(partyName("repo:r-gone", lanes, repos)).toBe("another repository");
  });
});
