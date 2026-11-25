// v2 pages (PLAN.md §20 items 7–9): visible in the navigation, honestly marked as not built yet.
const WHAT = {
  policies: {
    title: "Policies",
    text: "Write rules for your organization in YAML (for example, which paths need a claim or who reviews migrations), test them against the current lanes, and keep their history.",
  },
  audit: {
    title: "Audit log",
    text: "A filterable, exportable record of claims, acknowledgements, policy decisions and membership changes, with a check that the log hasn't been altered.",
  },
  usage: {
    title: "Usage and cost",
    text: "Agent usage and spend by agent, model, repository, developer and day, with budget alerts.",
  },
} as const;

export function InDevelopment({ what }: { what: keyof typeof WHAT }) {
  const w = WHAT[what];
  return (
    <>
      <div className="page-head">
        <div>
          <h1>{w.title}</h1>
          <p className="muted">In development for Lanekeeper v2.</p>
        </div>
      </div>
      <p style={{ maxWidth: "var(--measure)" }}>{w.text}</p>
    </>
  );
}
