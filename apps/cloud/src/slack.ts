// Slack (PLAN.md §21): an org installs the app (OAuth v2, `chat:write` + `channels:read`), picks a channel, and
// gets Block Kit alerts for new high clashes, pull requests that break, and the landing queue's landings and
// removals. Messages carry names and links, never code. Contract: docs/decisions/0012.
import {
  LANDING_REMOVED_TEXT,
  type LandingEntry,
  landingFailureText,
  TRIAGE_TIER_TEXT,
} from "@lanekeeper/protocol";
import { z } from "zod";
import type { AppEnv } from "./auth.ts";
import { decryptSecret, newId, secretsKey } from "./crypto.ts";
import { d1 } from "./db.ts";
import { orgPlanAllows } from "./plans.ts";
import type { WeeklyReport } from "./report.ts";
import type { TrialSummary } from "./trial.ts";

export const SLACK_SCOPES = ["chat:write", "channels:read"];

export interface SlackMessage {
  text: string;
  blocks: unknown[];
}

/** Escapes the three characters Slack's mrkdwn treats as control characters. */
export function mrkdwn(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

const severityMark = { high: "Breaks", warn: "Needs a look", info: "Info" } as const;

/** A new high-severity clash: what, where, what to do, and a link to the live view. */
export function clashMessage(
  c: {
    rule: string;
    severity: "high" | "warn" | "info";
    summary: string;
    suggestion: string;
    files: string[];
  },
  repo: { displayName: string },
  link: string,
): SlackMessage {
  const files = c.files
    .slice(0, 5)
    .map((f) => `\`${mrkdwn(f)}\``)
    .join(", ");
  return {
    text: `${severityMark[c.severity]} in ${repo.displayName}: ${c.summary}`.slice(0, 3000),
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: `*${severityMark[c.severity]}* in *${mrkdwn(repo.displayName)}*\n${mrkdwn(c.summary)}`.slice(
            0,
            3000,
          ),
        },
      },
      {
        type: "section",
        text: { type: "mrkdwn", text: `*Do this:* ${mrkdwn(c.suggestion)}`.slice(0, 3000) },
      },
      {
        type: "context",
        elements: [{ type: "mrkdwn", text: `${mrkdwn(c.rule)}${files ? ` · ${files}` : ""}`.slice(0, 3000) }],
      },
      {
        type: "actions",
        elements: [
          {
            type: "button",
            text: { type: "plain_text", text: "Open the live view" },
            url: link,
            action_id: "open_live_view",
          },
        ],
      },
    ],
  };
}

/** A pull request whose Lanekeeper verdict turned to "breaks". */
export function ciBreakMessage(
  repo: { displayName: string },
  pr: number,
  summary: string,
  link: string,
): SlackMessage {
  return {
    text: `Pull request #${pr} in ${repo.displayName} breaks with another pull request: ${summary}`.slice(
      0,
      3000,
    ),
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: `*Pull request #${pr}* in *${mrkdwn(repo.displayName)}* breaks with another open pull request.\n${mrkdwn(summary)}`.slice(
            0,
            3000,
          ),
        },
      },
      {
        type: "actions",
        elements: [
          {
            type: "button",
            text: { type: "plain_text", text: "See the checks" },
            url: link,
            action_id: "open_checks",
          },
        ],
      },
    ],
  };
}

/**
 * Which queue moves the channel hears about: every landing, and removals nobody chose (a failed run, a conflict, a
 * fork). A person taking a pull request out, or closing it, already knows.
 */
export function landingNotifies(e: LandingEntry): boolean {
  if (e.state === "landed") return true;
  return (
    e.state === "removed" &&
    (e.removedBecause === "failed_together" ||
      e.removedBecause === "conflicts" ||
      e.removedBecause === "rejected")
  );
}

/** A pull request landed or left the landing queue: what happened, why, and links to the queue and its run. */
export function landingMessage(
  repo: { displayName: string },
  baseRef: string,
  e: LandingEntry,
  link: string,
): SlackMessage {
  const landed = e.state === "landed";
  const why = e.failure
    ? landingFailureText(e.failure)
    : e.removedBecause
      ? LANDING_REMOVED_TEXT[e.removedBecause]
      : "";
  const head = landed
    ? `#${e.pr} landed on ${baseRef} in ${repo.displayName}`
    : `#${e.pr} left the landing queue for ${baseRef} in ${repo.displayName}${why ? `: ${why}` : ""}`;
  const headMd = landed
    ? `*#${e.pr}* landed on \`${mrkdwn(baseRef)}\` in *${mrkdwn(repo.displayName)}*`
    : `*#${e.pr}* left the landing queue for \`${mrkdwn(baseRef)}\` in *${mrkdwn(repo.displayName)}*`;
  const detail = landed
    ? [
        e.tier ? `Blast radius: ${TRIAGE_TIER_TEXT[e.tier]}` : "",
        e.approvedBy ? `approved by @${e.approvedBy}` : "",
        e.attempts > 1 ? `${e.attempts} combined runs` : "",
      ]
    : [
        e.removedBecause ? LANDING_REMOVED_TEXT[e.removedBecause] : "",
        e.failure ? landingFailureText(e.failure) : "",
      ];
  const context = detail.filter(Boolean).map(mrkdwn).join(" · ");
  const buttons: unknown[] = [
    {
      type: "button",
      text: { type: "plain_text", text: "Open the landing queue" },
      url: link,
      action_id: "open_landing",
    },
  ];
  if (e.runUrl)
    buttons.push({
      type: "button",
      text: { type: "plain_text", text: "See the workflow run" },
      url: e.runUrl,
      action_id: "open_run",
    });
  return {
    text: head.slice(0, 3000),
    blocks: [
      { type: "section", text: { type: "mrkdwn", text: headMd.slice(0, 3000) } },
      ...(context ? [{ type: "context", elements: [{ type: "mrkdwn", text: context.slice(0, 3000) }] }] : []),
      { type: "actions", elements: buttons },
    ],
  };
}

/**
 * A pull request waits for an approval before it can land. The button opens the dashboard's approve step (a URL
 * button: Slack users aren't linked to Lanekeeper accounts, so the dashboard, not the channel, decides who may approve).
 */
export function approvalMessage(
  repo: { displayName: string },
  baseRef: string,
  e: LandingEntry,
  link: string,
): SlackMessage {
  const why =
    e.tier === "needs_human"
      ? "its blast radius needs a human"
      : "its blast radius hasn't been worked out yet";
  return {
    text: `#${e.pr} waits for an approval to land on ${baseRef} in ${repo.displayName}: ${why}`.slice(
      0,
      3000,
    ),
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: `*#${e.pr}* waits for an approval to land on \`${mrkdwn(baseRef)}\` in *${mrkdwn(repo.displayName)}*: ${why}.`.slice(
            0,
            3000,
          ),
        },
      },
      {
        type: "context",
        elements: [
          {
            type: "mrkdwn",
            text: "Anyone with write access can approve its current head on GitHub; owners and admins can approve on the dashboard.",
          },
        ],
      },
      {
        type: "actions",
        elements: [
          {
            type: "button",
            text: { type: "plain_text", text: `Approve #${e.pr}` },
            url: `${link}?pr=${e.pr}&action=approve`,
            action_id: "open_approve",
          },
          {
            type: "button",
            text: { type: "plain_text", text: "Open the landing queue" },
            url: link,
            action_id: "open_landing",
          },
        ],
      },
    ],
  };
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * The weekly digest (M19): one week's numbers from the team report, the busy repositories, and the hours-saved
 * estimate next to its formula. Null for a week with nothing in it, so a quiet team isn't sent noise.
 */
export function digestMessage(r: WeeklyReport, reportLink: string): SlackMessage | null {
  if (!r.clashes.caught && !r.landing.landed && !r.landing.removed && !r.checks.prsChecked) return null;
  const from = new Date(`${r.from}T00:00:00Z`);
  const when = `${from.getUTCDate()} ${MONTHS[from.getUTCMonth()]}`;
  const h = r.hoursSaved.inputs;
  const head = `Lanekeeper, week of ${when}: ${count(r.clashes.caught, "clash", "clashes")} caught (${r.clashes.high} high), ${count(r.landing.landed, "pull request")} landed, about ${r.hoursSaved.hours} hours saved`;
  const lines = [
    `*${count(r.clashes.caught, "clash", "clashes")} caught*, ${r.clashes.high} high, ${r.clashes.resolved} resolved`,
    `*${count(r.landing.landed, "pull request")} landed* by the queue${r.landing.removed ? `, ${r.landing.removed} taken out of the queue` : ""}`,
    `${count(r.checks.prsChecked, "pull request")} checked, ${r.checks.breaks} broke another`,
  ];
  const busy = r.repos
    .filter((x) => x.caught || x.landed)
    .slice(0, 10)
    .map((x) => `${mrkdwn(x.displayName)}: ${x.caught} caught, ${x.landed} landed`);
  return {
    text: head.slice(0, 3000),
    blocks: [
      {
        type: "section",
        text: { type: "mrkdwn", text: `*Lanekeeper, week of ${when}*\n${lines.join("\n")}`.slice(0, 3000) },
      },
      ...(busy.length
        ? [{ type: "section", text: { type: "mrkdwn", text: busy.join("\n").slice(0, 3000) } }]
        : []),
      {
        type: "context",
        elements: [
          {
            type: "mrkdwn",
            text: `About ${r.hoursSaved.hours} hours saved, estimated: ${count(h.highClashes, "high clash", "high clashes")} × ${h.minutesPerHighClash} min + ${count(h.landed, "landing")} × ${h.minutesPerLanding} min`,
          },
        ],
      },
      {
        type: "actions",
        elements: [
          {
            type: "button",
            text: { type: "plain_text", text: "Open the weekly report" },
            url: reportLink,
            action_id: "open_report",
          },
        ],
      },
    ],
  };
}

/** What stops when a Team trial ends without a subscription (PLAN.md §22; plans.ts). */
const TRIAL_STOPS =
  "When it ends, team sync, Slack alerts, the landing queue, the dashboard's pull request checks and weekly report, and history beyond 7 days stop. Local tools keep working.";

/**
 * The trial reminder (trial.ts): when the trial ends and what Lanekeeper did since it began, from the weekly report's
 * numbers, with a button to subscribe. With nothing synced yet it says how to start instead of showing zeros.
 */
export function trialMessage(t: TrialSummary, links: { subscribe: string; start: string }): SlackMessage {
  const end = new Date(t.endsAt);
  const when =
    t.daysLeft <= 1
      ? `within a day (${end.getUTCDate()} ${MONTHS[end.getUTCMonth()]})`
      : `in ${t.daysLeft} days (${end.getUTCDate()} ${MONTHS[end.getUTCMonth()]})`;
  const start = new Date(`${t.since}T00:00:00Z`);
  const since = `${start.getUTCDate()} ${MONTHS[start.getUTCMonth()]}`;
  const r = t.report;
  const active = r.clashes.caught || r.landing.landed || r.checks.prsChecked;
  const head = active
    ? `Your Lanekeeper Team trial ends ${when}. So far: ${count(r.clashes.caught, "clash", "clashes")} caught (${r.clashes.high} high), ${count(r.landing.landed, "pull request")} landed, about ${r.hoursSaved.hours} hours saved.`
    : `Your Lanekeeper Team trial ends ${when}, and no repository has synced yet.`;
  const body = active
    ? [
        `*Your Team trial ends ${when}*`,
        `*${count(r.clashes.caught, "clash", "clashes")} caught* since ${since}, ${r.clashes.high} high, ${r.clashes.resolved} resolved`,
        `*${count(r.landing.landed, "pull request")} landed* by the queue`,
        `${count(r.checks.prsChecked, "pull request")} checked, ${r.checks.breaks} broke another`,
      ].join("\n")
    : `*Your Team trial ends ${when}*\nLink a repository and run \`lk sync on\` on two machines to see what Lanekeeper catches between them.`;
  const h = r.hoursSaved.inputs;
  return {
    text: head.slice(0, 3000),
    blocks: [
      { type: "section", text: { type: "mrkdwn", text: body.slice(0, 3000) } },
      {
        type: "context",
        elements: [
          {
            type: "mrkdwn",
            text: (active
              ? `About ${r.hoursSaved.hours} hours saved, estimated: ${count(h.highClashes, "high clash", "high clashes")} × ${h.minutesPerHighClash} min + ${count(h.landed, "landing")} × ${h.minutesPerLanding} min. ${TRIAL_STOPS}`
              : TRIAL_STOPS
            ).slice(0, 3000),
          },
        ],
      },
      {
        type: "actions",
        elements: [
          active
            ? {
                type: "button",
                text: { type: "plain_text", text: "Subscribe" },
                url: links.subscribe,
                action_id: "subscribe",
                style: "primary",
              }
            : {
                type: "button",
                text: { type: "plain_text", text: "Link a repository" },
                url: links.start,
                action_id: "link_repository",
              },
        ],
      },
    ],
  };
}

const SlackOk = z.looseObject({ ok: z.boolean(), error: z.string().optional() });

/** Calls a Slack Web API method with the bot token; throws on `ok: false`. */
export async function slackApi<T extends z.ZodType>(
  env: AppEnv,
  token: string,
  method: string,
  body: Record<string, unknown>,
  schema: T,
): Promise<z.infer<T>> {
  const res = await fetch(`${env.SLACK_API_URL ?? "https://slack.com/api"}/${method}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify(body),
  });
  const json: unknown = await res.json();
  const ok = SlackOk.parse(json);
  if (!ok.ok) throw new Error(`Slack ${method}: ${ok.error ?? res.status}`);
  return schema.parse(json);
}

interface Install {
  bot_token_enc: string;
  channel_id: string | null;
  settings_json: string;
}

const SettingsSchema = z.object({
  highClashes: z.boolean().default(true),
  ciBreaks: z.boolean().default(true),
  budgets: z.boolean().default(true),
  landing: z.boolean().default(true),
  digest: z.boolean().default(true),
});
export type SlackSettings = z.infer<typeof SettingsSchema>;

export function parseSettings(json: string): SlackSettings {
  return SettingsSchema.parse(JSON.parse(json));
}

/**
 * Sends an alert to the org's channel unless it was already sent (dedupe key) or Slack isn't set up. Never throws:
 * a notification failing must not break the room or the API.
 */
export async function notify(
  env: AppEnv,
  orgId: string,
  kind: keyof SlackSettings,
  dedupeKey: string,
  message: SlackMessage,
): Promise<boolean> {
  try {
    const db = d1(env.DB);
    const install = await db.first<Install>(
      "SELECT bot_token_enc, channel_id, settings_json FROM slack_installs WHERE org_id = ?",
      orgId,
    );
    const key = secretsKey(env.SECRETS_KEY);
    if (!install?.channel_id || !key || !parseSettings(install.settings_json)[kind]) return false;
    // Slack is a Team feature: nothing is posted for an org below it (a trial counts).
    if (!(await orgPlanAllows(env, db, orgId, "team"))) return false;
    const claimed = await db.run(
      "INSERT OR IGNORE INTO notifications (id, org_id, kind, dedupe_key, sent_at) VALUES (?, ?, ?, ?, ?)",
      newId(),
      orgId,
      kind,
      dedupeKey,
      new Date().toISOString(),
    );
    if (claimed.changes === 0) return false;
    try {
      const token = await decryptSecret(key, install.bot_token_enc);
      await slackApi(
        env,
        token,
        "chat.postMessage",
        { channel: install.channel_id, ...message, unfurl_links: false },
        SlackOk,
      );
      return true;
    } catch (err) {
      // The send failed (Slack down, token expired): release the dedupe claim so the alert can be retried.
      await db
        .run(
          "DELETE FROM notifications WHERE org_id = ? AND kind = ? AND dedupe_key = ?",
          orgId,
          kind,
          dedupeKey,
        )
        .catch((e) =>
          console.error(
            `slack: could not release dedupe claim ${kind}/${dedupeKey} for org ${orgId}: ${e instanceof Error ? e.message : String(e)}`,
          ),
        );
      throw err;
    }
  } catch (err) {
    console.error(`slack: ${kind} for org ${orgId}: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}
