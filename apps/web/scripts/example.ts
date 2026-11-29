// The login() clash on the home page, produced by the real engine and rendered with the real agent message
// formatter, so the site shows exactly what an agent sees (not a hand-written imitation).
import { Engine } from "@lanekeeper/daemon";
import { clashMessage } from "@lanekeeper/hooks/messages";
import { makeRepo } from "../../../e2e/fixtures/make-repo.ts";

export const BASE_AUTH = `export interface User {
  id: string;
}

export function login(user: User): boolean {
  return user.id.length > 0;
}
`;
export const MOSCOW_AUTH = BASE_AUTH.replace(
  "login(user: User)",
  "login(user: User, opts: { remember: boolean })",
);
export const BERLIN_REPORT = `import { login, type User } from "./auth";

export function weeklyReport(admin: User) {
  if (!login(admin)) throw new Error("not signed in");
}
`;

export async function loginExample(): Promise<{ message: string; summary: string }> {
  const repo = makeRepo({ "src/auth.ts": BASE_AUTH });
  try {
    repo.addWorktree("moscow").write({ "src/auth.ts": MOSCOW_AUTH });
    repo.addWorktree("berlin").write({ "src/report.ts": BERLIN_REPORT });
    const engine = await Engine.open({ repoRoot: repo.dir, machineId: "website" });
    try {
      await engine.refresh();
      const status = engine.status();
      const clash = status.clashes.find((c) => c.rule === "R2");
      if (!clash) throw new Error("the engine reported no R2 clash for the login() example");
      const labels = Object.fromEntries(status.lanes.map((l) => [l.id, l.label]));
      return { message: clashMessage(clash, labels), summary: clash.summary };
    } finally {
      engine.close();
    }
  } finally {
    repo.cleanup();
  }
}
