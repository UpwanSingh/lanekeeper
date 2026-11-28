// Paths and names in the sticky comment come from pull requests (forks included): they must render as text.
import type { Clash } from "@lanekeeper/protocol";
import { describe, expect, it } from "vitest";
import type { Analysis } from "../src/analyze.ts";
import type { Pull } from "../src/inputs.ts";
import { cell, code, commentBody } from "../src/report.ts";

const EVIL = "a`b[x](https://evil)!<img src=x>";

const pull: Pull = {
  number: 7,
  title: "t",
  draft: false,
  createdAt: "2026-11-25T00:00:00Z",
  author: "sam",
  headSha: "c".repeat(40),
  headRef: "b",
  baseRef: "main",
  sameRepo: false,
};

const clash: Clash = {
  id: "k1",
  rule: "R4",
  severity: "high",
  confidence: 1,
  lanes: ["pr-7", "pr-8"],
  symbols: [],
  files: [EVIL],
  summary: `Lanes #7 and #8 have conflicting edits in ${EVIL}; git cannot merge them.`,
  detail: "d",
  suggestion: `Keep your edit to ${EVIL} small | @octocat`,
  firstSeenAt: "t",
  lastSeenAt: "t",
  state: "open",
  locations: [{ laneId: "pr-7", file: EVIL, line: 3 }],
};

const analysis: Analysis = {
  clashes: [clash],
  plan: { order: [], edges: [], cycles: [], notes: [] },
  labels: { "pr-7": "#7", "pr-8": "#8" },
  combined: [],
};

describe("the sticky comment", () => {
  it("renders a hostile path as text: no link, image, HTML or broken code span", () => {
    const body = commentBody(analysis, pull, 1);
    const row = body.split("\n").find((l) => l.startsWith("| high |"))!;
    expect(row).toBe(
      "| high | **R4 TEXT_OVERLAP**: Lanes #7 and #8 have conflicting edits in a\\`b\\[x\\]\\(https:\\/\\/evil\\)\\!&lt;img src=x&gt;; git cannot merge them. | #8 | ``a`b[x](https://evil)!<img src=x>:3`` |",
    );
    expect(body).toContain(
      "- **R4** (#8): Keep your edit to a\\`b\\[x\\]\\(https:\\/\\/evil\\)\\!&lt;img src=x&gt; small \\| @​octocat",
    );
    // Outside code spans nothing can open a link, an image or a tag.
    const prose = body.replace(/``[^\n]*?``/g, "");
    expect(prose).not.toMatch(/(^|[^\\])\]\(|<img|https:\/\//);
  });
});

describe("code", () => {
  it("fences with more backticks than the text holds, and pads a leading or trailing one", () => {
    expect(code("plain")).toBe("`plain`");
    expect(code("a``b")).toBe("```a``b```");
    expect(code("`x")).toBe("`` `x ``");
    expect(code("a|b", true)).toBe("`a\\|b`");
    expect(code("line\nbreak")).toBe("`line break`");
  });
});

describe("cell", () => {
  it("escapes emphasis, HTML entities and autolinks", () => {
    expect(cell("*a* _b_ ~c~ &amp; www.evil.example")).toBe(
      "\\*a\\* \\_b\\_ \\~c\\~ &amp;amp; www\\.evil.example",
    );
  });
});
