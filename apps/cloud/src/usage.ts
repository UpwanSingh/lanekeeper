// Team cost (PLAN.md §25): daily usage per machine, model and agent uploaded by daemons, rolled up per repository,
// developer, model, day and agent, and monthly budgets for the org or a repository with Slack alerts at 80% and
// 100%. Costs are the clients' estimates (their configured rates); nothing here is a bill.
import { z } from "zod";
import type { AppEnv } from "./auth.ts";
import { type Db, d1 } from "./db.ts";
import { mrkdwn, notify, type SlackMessage } from "./slack.ts";

const TOKENS = z.number().int().min(0).max(1e12);
export const UsageDaySchema = z.strictObject({
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD"),
  model: z.string().min(1).max(100),
  agent: z.string().min(1).max(30),
  inputTokens: TOKENS,
  outputTokens: TOKENS,
  cacheRead: TOKENS,
  cacheWrite: TOKENS,
  costUsd: z.number().min(0).max(10_000_000),
});
export const UsageUploadSchema = z.strictObject({
  machineId: z.string().min(1).max(100),
  days: z.array(UsageDaySchema).max(2000),
});
export type UsageUpload = z.infer<typeof UsageUploadSchema>;

export const USAGE_GROUPS = ["repo", "user", "model", "day", "agent"] as const;
export type UsageGroup = (typeof USAGE_GROUPS)[number];

/** Stores a machine's rows, replacing the same user's rows for the same machine, day, model and agent. */
export async function storeUsage(
  db: Db,
  repo: { id: string; org_id: string },
  userId: string,
  upload: UsageUpload,
): Promise<void> {
  const now = new Date().toISOString();
  await db.batch(
    upload.days.map((d) => ({
      sql: `INSERT INTO usage_daily (repo_id, org_id, user_id, machine_id, day, model, agent, input_tokens, output_tokens,
              cache_read, cache_write, cost_usd, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT (repo_id, user_id, machine_id, day, model, agent) DO UPDATE SET input_tokens = excluded.input_tokens,
              output_tokens = excluded.output_tokens, cache_read = excluded.cache_read, cache_write = excluded.cache_write,
              cost_usd = excluded.cost_usd, updated_at = excluded.updated_at`,
      params: [
        repo.id,
        repo.org_id,
        userId,
        upload.machineId,
        d.day,
        d.model,
        d.agent,
        d.inputTokens,
        d.outputTokens,
        d.cacheRead,
        d.cacheWrite,
        d.costUsd,
        now,
      ],
    })),
  );
}

export interface UsageRow {
  key: string;
  label: string;
  inputTokens: number;
  outputTokens: number;
  cacheRead: number;
  cacheWrite: number;
  costUsd: number;
}

const GROUP_SQL: Record<UsageGroup, { key: string; label: string; join: string }> = {
  repo: { key: "u.repo_id", label: "r.display_name", join: "JOIN repos r ON r.id = u.repo_id" },
  user: { key: "u.user_id", label: "us.login", join: "JOIN users us ON us.id = u.user_id" },
  model: { key: "u.model", label: "u.model", join: "" },
  day: { key: "u.day", label: "u.day", join: "" },
  agent: { key: "u.agent", label: "u.agent", join: "" },
};

/** One month's usage for an org, grouped; rows by key (days in order, everything else by label). */
export async function usageReport(db: Db, orgId: string, month: string, by: UsageGroup): Promise<UsageRow[]> {
  const g = GROUP_SQL[by];
  const rows = await db.all<Record<string, string | number>>(
    `SELECT ${g.key} AS key, ${g.label} AS label, SUM(u.input_tokens) AS input, SUM(u.output_tokens) AS output,
            SUM(u.cache_read) AS cache_read, SUM(u.cache_write) AS cache_write, SUM(u.cost_usd) AS cost
       FROM usage_daily u ${g.join}
      WHERE u.org_id = ? AND u.day LIKE ?
      GROUP BY ${g.key}, ${g.label}
      ORDER BY ${by === "day" ? "key" : "label"}`,
    orgId,
    `${month}-%`,
  );
  return rows.map((r) => ({
    key: String(r.key),
    label: String(r.label ?? r.key),
    inputTokens: Number(r.input),
    outputTokens: Number(r.output),
    cacheRead: Number(r.cache_read),
    cacheWrite: Number(r.cache_write),
    costUsd: round(Number(r.cost)),
  }));
}

export interface BudgetStatus {
  repoId: string | null;
  repoName: string | null;
  monthlyUsd: number;
  spentUsd: number;
}

/** Each budget of the org with what its scope spent this month: the org-wide one first, then repositories. */
export async function budgetStatus(db: Db, orgId: string, month: string): Promise<BudgetStatus[]> {
  const rows = await db.all<{
    repo_id: string;
    monthly_usd: number;
    name: string | null;
    spent: number | null;
  }>(
    `SELECT b.repo_id, b.monthly_usd, r.display_name AS name,
            (SELECT SUM(cost_usd) FROM usage_daily u
              WHERE u.org_id = b.org_id AND u.day LIKE ? AND (b.repo_id = '' OR u.repo_id = b.repo_id)) AS spent
       FROM budgets b LEFT JOIN repos r ON r.id = b.repo_id
      WHERE b.org_id = ?
      ORDER BY b.repo_id <> '', r.display_name`,
    `${month}-%`,
    orgId,
  );
  return rows.map((r) => ({
    repoId: r.repo_id || null,
    repoName: r.repo_id ? r.name : null,
    monthlyUsd: r.monthly_usd,
    spentUsd: round(r.spent ?? 0),
  }));
}

/** Sets (or, with null, removes) the org's or a repository's monthly budget. */
export async function setBudget(
  db: Db,
  orgId: string,
  repoId: string | null,
  monthlyUsd: number | null,
  userId: string,
): Promise<void> {
  if (monthlyUsd === null) {
    await db.run("DELETE FROM budgets WHERE org_id = ? AND repo_id = ?", orgId, repoId ?? "");
    return;
  }
  await db.run(
    `INSERT INTO budgets (org_id, repo_id, monthly_usd, updated_by, updated_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (org_id, repo_id) DO UPDATE SET monthly_usd = excluded.monthly_usd, updated_by = excluded.updated_by,
       updated_at = excluded.updated_at`,
    orgId,
    repoId ?? "",
    monthlyUsd,
    userId,
    new Date().toISOString(),
  );
}

/**
 * After an upload: alerts the org's Slack channel the first time a budget passes 80% and 100% in a month (a jump
 * straight past 100% sends only that one). Repository budgets are checked before the org's.
 */
export async function checkBudgets(
  env: AppEnv,
  org: { id: string; name: string; slug: string },
  month: string,
): Promise<void> {
  const db = d1(env.DB);
  const statuses = await budgetStatus(db, org.id, month);
  for (const b of [...statuses.filter((s) => s.repoId), ...statuses.filter((s) => !s.repoId)]) {
    if (b.monthlyUsd <= 0) continue;
    const share = b.spentUsd / b.monthlyUsd;
    const level = share >= 1 ? 100 : share >= 0.8 ? 80 : 0;
    if (!level) continue;
    const scope = b.repoName ?? org.name;
    const link = `${env.APP_URL}/${org.slug}/usage`;
    await notify(
      env,
      org.id,
      "budgets",
      `budget:${b.repoId ?? "org"}:${month}:${level}`,
      budgetMessage(scope, b.spentUsd, b.monthlyUsd, month, link),
    );
    // Past 100% the 80% alert is moot: claim it so it never follows late.
    if (level === 100)
      await db.run(
        "INSERT OR IGNORE INTO notifications (id, org_id, kind, dedupe_key, sent_at) VALUES (?, ?, 'budgets', ?, ?)",
        crypto.randomUUID(),
        org.id,
        `budget:${b.repoId ?? "org"}:${month}:80`,
        new Date().toISOString(),
      );
  }
}

export function budgetMessage(
  scope: string,
  spent: number,
  budget: number,
  month: string,
  link: string,
): SlackMessage {
  const pct = Math.round((spent / budget) * 100);
  const text = `${scope} has used $${spent.toFixed(2)} of its $${budget.toFixed(2)} monthly budget (${pct}%) in ${month}, estimated from agents' token usage.`;
  return {
    text,
    blocks: [
      { type: "section", text: { type: "mrkdwn", text: mrkdwn(text) } },
      {
        type: "actions",
        elements: [
          {
            type: "button",
            text: { type: "plain_text", text: "See usage" },
            url: link,
            action_id: "open_usage",
          },
        ],
      },
    ],
  };
}

const round = (n: number) => Math.round(n * 100) / 100;
