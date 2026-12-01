// A pull request's blast radius (M15, PLAN-V3.md F1): its tier, why, which API changes others can feel and where
// they're still used, and its special changes. The same words as the Action's comment (protocol TRIAGE_* text).
import {
  type SpecialChange,
  TRIAGE_REASON_TEXT,
  TRIAGE_TIER_MEANS,
  type TriageReasonCode,
  type TriageReport,
  type TriageUserRef,
} from "@lanekeeper/protocol";
import type { ReactNode } from "react";
import { TierLine } from "./marks.tsx";

const CHANGE_TEXT: Record<string, string> = {
  added: "added",
  removed: "removed",
  body_changed: "body changed",
  signature_changed: "signature changed",
  renamed: "renamed",
  moved: "moved",
};
const MAX_USERS_SHOWN = 5;

/** "pr-8" (a pull request's lane in CI) reads as "#8". */
const laneName = (id: string) => (id.startsWith("pr-") ? `#${id.slice(3)}` : id);

function special(c: SpecialChange): ReactNode {
  switch (c.kind) {
    case "migration":
      return (
        <>
          Migration <code>{c.file}</code>
        </>
      );
    case "route":
      return (
        <>
          Route <code>{`${c.method} ${c.path}`}</code> in <code>{c.file}</code>
        </>
      );
    case "env":
      return (
        <>
          Environment variable <code>{c.name}</code> in <code>{c.file}</code>
        </>
      );
    case "dependency":
      return (
        <>
          Dependency <code>{c.name}</code>
          {c.before || c.after ? (
            <>
              {" "}
              <code>{c.before ?? "none"}</code> → <code>{c.after ?? "removed"}</code>
            </>
          ) : null}
        </>
      );
    case "lockfile":
      return (
        <>
          Lockfile <code>{c.file}</code>
        </>
      );
  }
}

function users(list: readonly TriageUserRef[], total: number): ReactNode {
  const shown = list.slice(0, MAX_USERS_SHOWN);
  const more = total - shown.length;
  if (!shown.length) return more > 0 ? `${more} uses` : "—";
  return (
    <>
      {shown.map((u, i) => (
        <span key={`${u.file}:${u.line}:${u.laneId ?? ""}`}>
          {i ? ", " : ""}
          <code>{`${u.file}:${u.line}`}</code>{" "}
          <span className="muted">({u.where === "base" ? "base" : laneName(u.laneId ?? "")})</span>
        </span>
      ))}
      {more > 0 ? ` and ${more} more` : ""}
    </>
  );
}

export function TriagePanel({ triage }: { triage: TriageReport }) {
  const byCode = new Map<TriageReasonCode, string[]>();
  for (const r of triage.reasons) {
    const subjects = byCode.get(r.code) ?? [];
    if (r.symbolId) subjects.push(r.symbolId);
    if (r.detail) subjects.push(r.detail);
    byCode.set(r.code, subjects);
  }
  return (
    <section aria-label="Blast radius" style={{ display: "grid", gap: 12 }}>
      <p style={{ margin: 0, display: "flex", gap: 12, alignItems: "baseline", flexWrap: "wrap" }}>
        <TierLine tier={triage.tier} />
        <span className="muted">{TRIAGE_TIER_MEANS[triage.tier]}</span>
      </p>
      <ul style={{ margin: 0, paddingLeft: 18, display: "grid", gap: 4 }}>
        {[...byCode].map(([code, subjects]) => (
          <li key={code}>
            {subjects.length ? TRIAGE_REASON_TEXT[code].replace(/\.$/, "") : TRIAGE_REASON_TEXT[code]}
            {subjects.length ? ": " : ""}
            {subjects.map((s, i) => (
              <span key={s}>
                {i ? ", " : ""}
                <code>{s}</code>
              </span>
            ))}
          </li>
        ))}
        {triage.policyTags.length ? <li>Policy tags: {triage.policyTags.join(", ")}</li> : null}
      </ul>
      {triage.apiChanges.length ? (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th scope="col">Symbol</th>
                <th scope="col">Change</th>
                <th scope="col">Updated here</th>
                <th scope="col">Still used in</th>
              </tr>
            </thead>
            <tbody>
              {triage.apiChanges.map((c) => (
                <tr key={c.symbolId}>
                  <td>
                    <code>{c.symbolId}</code>
                  </td>
                  <td>{CHANGE_TEXT[c.changeType] ?? c.changeType}</td>
                  <td className="mono">{c.usersUpdatedHere}</td>
                  <td className="small">{users(c.usersElsewhere, c.usersElsewhereTotal)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      {triage.special.length ? (
        <ul style={{ margin: 0, paddingLeft: 18, display: "grid", gap: 4 }} aria-label="Special changes">
          {triage.special.map((c) => (
            <li key={`${c.kind}:${"file" in c ? c.file : ""}:${"name" in c ? c.name : ""}`}>{special(c)}</li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
