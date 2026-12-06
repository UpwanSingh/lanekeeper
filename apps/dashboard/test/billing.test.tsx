// The billing section's terms (Paddle's site review): next to the buttons, who sells the subscription and links to
// the terms of service and the refund policy.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { BillingTerms } from "../src/pages/settings.tsx";

describe("BillingTerms", () => {
  it("before subscribing: Paddle as reseller, and what subscribing accepts, with both links", () => {
    const html = renderToStaticMarkup(<BillingTerms paid={false} />);
    expect(html).toContain("Paddle sells the subscription as our reseller");
    expect(html).toContain('href="https://lanekeeper.dev/terms"');
    expect(html).toContain('href="https://lanekeeper.dev/refunds"');
  });

  it("once paying: how cancelling works, with both links", () => {
    const html = renderToStaticMarkup(<BillingTerms paid />);
    expect(html).toContain("Team stays on until the end of the period you paid for");
    expect(html).toContain('href="https://lanekeeper.dev/refunds"');
    expect(html).toContain('href="https://lanekeeper.dev/terms"');
  });
});
