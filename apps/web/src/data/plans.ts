// Plans shown on the pricing page and home teaser. Prices are configuration (PLAN.md §1), not code paths.
export interface Plan {
  id: "free" | "team" | "enterprise";
  name: string;
  price: string;
  per: string;
  annual?: string;
  summary: string;
  includes: string[];
  cta: { label: string; href: string };
}

export const PLANS: Plan[] = [
  {
    id: "free",
    name: "Free",
    price: "$0",
    per: "forever",
    summary: "Everything on one machine, and the GitHub Action on public repositories.",
    includes: [
      "CLI, daemon and clash rules",
      "Claude Code hooks and plugin, MCP server for Cursor and Codex",
      "Claims and merge plan",
      "GitHub Action on public repositories",
    ],
    cta: { label: "Install", href: "/docs/quick-start" },
  },
  {
    id: "team",
    name: "Team",
    price: "$24",
    per: "per active developer / month",
    annual: "$20 billed annually",
    summary: "Lanes on different machines see each other, live. The hosted service isn't open yet.",
    includes: [
      "Everything in Free",
      "Cross-machine lane sync",
      "Dashboard and Slack alerts",
      "GitHub Action on private repositories",
      "90 days of history",
    ],
    cta: { label: "Read about Team sync", href: "/docs/team-sync" },
  },
  {
    id: "enterprise",
    name: "Enterprise",
    price: "Custom",
    per: "annual contract",
    summary: "Control over what agents may touch, and proof of what they did. Parts are still being built.",
    includes: [
      "Everything in Team",
      "Org-level policies",
      "Audit log with export",
      "Cost per agent and task",
      "SSO and SCIM, self-hosting, hashed-metadata mode, SLA",
    ],
    cta: { label: "Talk to us", href: "https://github.com/UpwanSingh/lanekeeper/issues/new" },
  },
];

/** "Active developer" as billed (PLAN.md §1). */
export const ACTIVE_DEVELOPER =
  "A distinct GitHub user whose machine synced at least one lane in the billing month. Developers who only use the free local tools are not counted.";
