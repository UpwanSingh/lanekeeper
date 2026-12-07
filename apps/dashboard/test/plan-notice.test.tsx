// A feature outside the org's plan (the API's 403 plan_required) shows what it needs and how to get it, not an error.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, api, Ok } from "../src/api.ts";
import { PlanNotice } from "../src/ui/states.tsx";

afterEach(() => vi.unstubAllGlobals());

describe("PlanNotice", () => {
  it("sends Team features to the org's billing settings", () => {
    const html = renderToStaticMarkup(
      <PlanNotice plan="team" message="Slack alerts need the Team plan." orgSlug="acme" />,
    );
    expect(html).toContain("Slack alerts need the Team plan.");
    expect(html).toContain('href="/acme/settings#billing"');
    expect(html).not.toContain('role="alert"');
  });

  it("sends Enterprise features to sales", () => {
    const html = renderToStaticMarkup(
      <PlanNotice plan="enterprise" message="Single sign-on needs the Enterprise plan." orgSlug="acme" />,
    );
    expect(html).toContain('href="mailto:sales@lanekeeper.dev"');
    expect(html).not.toContain("settings#billing");
  });
});

describe("api errors", () => {
  const answer = (body: unknown) =>
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify(body), { status: 403 }));
  const failure = async () => {
    try {
      await api(Ok, "/orgs/acme/sso");
    } catch (err) {
      return err as ApiError;
    }
    throw new Error("expected the call to fail");
  };

  it("carries the plan a plan_required refusal names", async () => {
    answer({ error: { code: "plan_required", message: "Needs Enterprise.", plan: "enterprise" } });
    const err = await failure();
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 403, code: "plan_required", plan: "enterprise" });
  });

  it("ignores a plan it doesn't know rather than failing the error", async () => {
    answer({ error: { code: "plan_required", message: "Needs something.", plan: "platinum" } });
    expect(await failure()).toMatchObject({ code: "plan_required", plan: undefined });
  });
});
