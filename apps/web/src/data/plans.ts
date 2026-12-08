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
    summary: "Everything on one machine, and the GitHub Action on any repository.",
    includes: [
      "CLI, daemon and clash rules",
      "Claude Code hooks and plugin, Cursor and Codex hooks, MCP server",
      "Claims and merge plan",
      "Blast radius of every lane and pull request",
      "Lane planner: which tasks can run in parallel, before agents start",
      "Repair briefs your own agent fixes from, checked before they count",
      "GitHub Action on any repository",
    ],
    cta: { label: "Install", href: "/docs/quick-start" },
  },
  {
    id: "team",
    name: "Team",
    price: "$24",
    per: "per active developer / month",
    annual: "$20 billed annually",
    summary: "Lanes on different machines see each other, live. 14 days free, no card needed.",
    includes: [
      "Everything in Free",
      "Cross-machine lane sync",
      "Landing queue: labelled pull requests land in a safe order, each built and tested on the current base",
      "Dashboard and Slack alerts",
      "Pull request checks and the weekly report in the dashboard",
      "Warnings when a change would break another of your repositories",
      "90 days of history",
    ],
    cta: { label: "Start the free trial", href: "https://app.lanekeeper.dev" },
  },
  {
    id: "enterprise",
    name: "Enterprise",
    price: "Custom",
    per: "annual contract",
    summary: "Control over what agents may touch, and proof of what they did.",
    includes: [
      "Everything in Team",
      "Org-level policies",
      "Audit log with export",
      "Cost per agent and task",
      "SSO and SCIM, self-hosting, hashed-metadata mode, SLA",
    ],
    cta: { label: "Talk to us", href: "mailto:sales@lanekeeper.dev" },
  },
];

/** "Active developer" as billed (PLAN.md §1). */
export const ACTIVE_DEVELOPER =
  "A distinct GitHub user whose machine synced at least one lane in the billing month. Developers who only use the free local tools are not counted.";
