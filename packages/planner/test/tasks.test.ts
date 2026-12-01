import { TaskSchema } from "@lanekeeper/protocol";
import { describe, expect, it } from "vitest";
import { PlanInputError, parseTasks } from "../src/tasks.ts";

describe("parseTasks", () => {
  it("takes each top-level list item as a task, with its nested lines as the text", () => {
    const tasks = parseTasks(
      [
        "- Add a remember-me option to `login`",
        "  Keep the old one-argument form working.",
        "- [ ] Weekly report of logins in src/report.ts",
        "1. Fix a typo in the README",
      ].join("\n"),
    );
    expect(tasks.map((t) => t.id)).toEqual([
      "add-a-remember-me-option-to-login",
      "weekly-report-of-logins-in-src-report-ts",
      "fix-a-typo-in-the-readme",
    ]);
    expect(tasks[0]!.title).toBe("Add a remember-me option to `login`");
    expect(tasks[0]!.text).toBe(
      "Add a remember-me option to `login`\nKeep the old one-argument form working.",
    );
    expect(tasks[1]!.title).toBe("Weekly report of logins in src/report.ts");
    for (const t of tasks) expect(TaskSchema.safeParse(t).success).toBe(true);
  });

  it("takes headings as tasks when there are any, ignoring a single top-level title", () => {
    const tasks = parseTasks(
      [
        "# Sprint 12",
        "",
        "## Login options",
        "Add `opts` to login.",
        "- also update the docs",
        "",
        "## Weekly report",
        "Uses login.",
      ].join("\n"),
    );
    expect(tasks.map((t) => t.title)).toEqual(["Login options", "Weekly report"]);
    expect(tasks[0]!.text).toBe("Login options\nAdd `opts` to login.\n- also update the docs");
  });

  it("takes the list items under a lone title heading as the tasks", () => {
    expect(parseTasks("# Sprint\n\n- task one\n- task two\n- task three").map((t) => t.title)).toEqual([
      "task one",
      "task two",
      "task three",
    ]);
    // A lone heading with no list under it is the one task.
    expect(parseTasks("# Make it faster\nProfile the hot path.").map((t) => t.text)).toEqual([
      "Make it faster\nProfile the hot path.",
    ]);
  });

  it("gives every task a distinct slug, even when titles repeat or have no letters", () => {
    const tasks = parseTasks("- Refactor auth\n- Refactor auth\n- ???\n");
    expect(tasks.map((t) => t.id)).toEqual(["refactor-auth", "refactor-auth-2", "task-3"]);
    // An empty item still gets a name.
    expect(parseTasks("- \n- Real task\n").map((t) => [t.id, t.title])).toEqual([
      ["task-1", "Task 1"],
      ["real-task", "Real task"],
    ]);
  });

  it("keeps titles to one bounded line and slugs to 64 characters", () => {
    const [t] = parseTasks(`- ${"word ".repeat(80)}\u0007bell`);
    expect(t!.id.length).toBeLessThanOrEqual(64);
    expect(t!.title.length).toBeLessThanOrEqual(200);
    expect(TaskSchema.safeParse(t).success).toBe(true);
  });

  it("refuses an empty list and more tasks than one plan takes", () => {
    expect(() => parseTasks("Just some prose.\n")).toThrow(PlanInputError);
    expect(() => parseTasks(Array.from({ length: 51 }, (_, i) => `- task ${i}`).join("\n"))).toThrow(
      /at most 50 tasks/,
    );
  });
});
