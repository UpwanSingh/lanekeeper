// Deleting an organization or an account asks for its name to be typed first (privacy policy §6–7).
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { TypedConfirm } from "../src/ui/typed-confirm.tsx";

describe("TypedConfirm", () => {
  it("shows the name to type and keeps the button disabled until it matches", () => {
    const html = renderToStaticMarkup(
      <TypedConfirm
        expected="acme"
        prompt="To confirm, type the organization's short name"
        label="Delete organization"
        run={async () => undefined}
      />,
    );
    expect(html).toMatch(/type the organization(&#x27;|')s short name <code>acme<\/code>/);
    expect(html).toMatch(
      /<button class="btn btn-danger" type="submit" disabled="">Delete organization<\/button>/,
    );
  });
});
