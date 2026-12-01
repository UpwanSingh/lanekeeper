// Order of the docs sidebar. Slugs are file names in src/content/docs (without .md).
export const DOCS_NAV: { heading: string; items: string[] }[] = [
  { heading: "Start", items: ["quick-start", "concepts"] },
  { heading: "Reference", items: ["rules", "cli", "config"] },
  { heading: "Agents and CI", items: ["claude-code", "mcp", "github-action", "triage", "repair", "plan"] },
  { heading: "Team and company", items: ["team-sync", "policies", "audit", "cost", "sso", "self-host"] },
  { heading: "More", items: ["privacy", "troubleshooting", "changelog"] },
];
