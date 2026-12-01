// A task list (`lk plan tasks.md`) as tasks: the headings when there are any (a single top-level title is the
// document's, not a task), else each top-level list item. A task's text is its title line and what follows it.
import { MAX_PLAN_TASKS, type Task } from "@lanekeeper/protocol";

/** A task list the planner can't use; the message says why. */
export class PlanInputError extends Error {}

const MAX_TITLE = 200;
const MAX_TEXT = 4000;

/** One line without control characters, cut to `max`. */
const plain = (s: string, max: number) =>
  s
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this removes.
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);

function slug(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/, "");
}

interface Section {
  title: string;
  lines: string[];
}

const HEADING = /^(#{1,6})\s+(.*)$/;
const ITEM = /^(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.*)$/;

function sections(markdown: string): Section[] {
  const lines = markdown.split(/\r?\n/);
  const levels = lines.flatMap((l) => {
    const m = HEADING.exec(l);
    return m ? [m[1]!.length] : [];
  });
  // A lone top-level title names the document: the tasks are the headings under it, else its list items, and only
  // a title with neither is a task itself.
  const lone = levels.filter((n) => n === 1).length === 1;
  const below = lone ? levels.filter((n) => n > 1) : levels;
  const items = lines.some((l) => ITEM.test(l));
  const level = below.length ? Math.min(...below) : lone && !items ? 1 : 0;
  const out: Section[] = [];
  for (const line of lines) {
    const start = level
      ? HEADING.exec(line)?.[1]?.length === level
        ? HEADING.exec(line)![2]!
        : undefined
      : ITEM.exec(line)?.[1];
    if (start !== undefined) out.push({ title: start, lines: [start] });
    else if (out.length && !(level && HEADING.exec(line))) {
      const text = level ? line.trim() : line.replace(/^\s+/, "");
      if (text) out.at(-1)!.lines.push(text);
    }
  }
  return out;
}

/** The tasks in a markdown task list, each with a distinct slug id. */
export function parseTasks(markdown: string): Task[] {
  const found = sections(markdown);
  if (!found.length)
    throw new PlanInputError("No tasks found: write one task per heading or per top-level list item.");
  if (found.length > MAX_PLAN_TASKS)
    throw new PlanInputError(`A plan takes at most ${MAX_PLAN_TASKS} tasks; this list has ${found.length}.`);
  const used = new Set<string>();
  return found.map((s, i) => {
    const title = plain(s.title, MAX_TITLE) || `Task ${i + 1}`;
    const base = slug(title) || `task-${i + 1}`;
    let id = base;
    for (let n = 2; used.has(id); n++) id = `${base.slice(0, 60)}-${n}`;
    used.add(id);
    return { id, title, text: s.lines.join("\n").slice(0, MAX_TEXT) };
  });
}
