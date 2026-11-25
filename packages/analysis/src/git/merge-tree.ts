import { runGit } from "./exec.js";

export interface MergeTreeResult {
  clean: boolean;
  /** Tree oid of the (possibly conflicted, with conflict markers) merge result. */
  treeOid: string;
  conflictedPaths: string[];
  /** Informational messages from git (CONFLICT lines etc.). */
  messages: string[];
}

/** Parse `git merge-tree --write-tree --name-only --messages` text output. */
export function parseMergeTreeOutput(stdout: string, code: number): MergeTreeResult {
  const lines = stdout.split("\n");
  const treeOid = (lines[0] ?? "").trim();
  const conflictedPaths: string[] = [];
  const messages: string[] = [];
  if (code === 0) return { clean: true, treeOid, conflictedPaths, messages };
  let i = 1;
  for (; i < lines.length; i++) {
    const l = lines[i] ?? "";
    if (l === "") break;
    conflictedPaths.push(l);
  }
  for (i += 1; i < lines.length; i++) {
    const l = lines[i] ?? "";
    if (l.trim() !== "") messages.push(l);
  }
  return { clean: false, treeOid, conflictedPaths, messages };
}

/**
 * In-memory three-way merge of two commits (PLAN §7). Never touches the working tree or index.
 * Requires git ≥ 2.38. Exit 0 = clean, 1 = conflicts; anything else throws.
 */
export async function mergeTree(cwd: string, a: string, b: string): Promise<MergeTreeResult> {
  const r = await runGit(["merge-tree", "--write-tree", "--name-only", "--messages", a, b], {
    cwd,
    okCodes: [0, 1],
    timeoutMs: 120_000,
  });
  return parseMergeTreeOutput(r.stdout, r.code);
}
