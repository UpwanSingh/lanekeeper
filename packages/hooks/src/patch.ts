// Codex edits files with `apply_patch` (ADR 0030): the hook gets the patch text, not a path and content. This reads
// it, as codex-rs/apply-patch/src/parser.rs defines the format, into the edits the daemon already checks: an added
// file is its whole content, an updated file's chunks are string replacements. A hunk this can't place (a chunk
// with no context or removed lines, a move, a delete) is left out, and the hook says nothing about it (fail open).
import { isAbsolute, resolve } from "node:path";

export type PatchEdit =
  | { file: string; content: string }
  | { file: string; edits: { oldString: string; newString: string; replaceAll: boolean }[] };

const ADD = "*** Add File: ";
const UPDATE = "*** Update File: ";
const DELETE = "*** Delete File: ";
const MOVE = "*** Move to: ";

/** The file edits in an apply_patch text, paths resolved against `cwd`; [] for anything that isn't a patch. */
export function patchEdits(text: string, cwd: string): PatchEdit[] {
  // A patch written on Windows may use CRLF line endings.
  const lines = text.trim().split(/\r?\n/);
  if (lines[0]?.trim() !== "*** Begin Patch") return [];
  const out: PatchEdit[] = [];
  const at = (path: string) => (isAbsolute(path) ? path : resolve(cwd, path));
  let i = 1;
  while (i < lines.length) {
    const line = lines[i]!.trim();
    if (line.startsWith(ADD)) {
      const file = at(line.slice(ADD.length).trim());
      const body: string[] = [];
      for (i++; i < lines.length && lines[i]!.startsWith("+"); i++) body.push(lines[i]!.slice(1));
      out.push({ file, content: body.length ? `${body.join("\n")}\n` : "" });
      continue;
    }
    if (line.startsWith(UPDATE)) {
      const file = at(line.slice(UPDATE.length).trim());
      i++;
      const moved = lines[i]?.trim().startsWith(MOVE) ?? false;
      if (moved) i++;
      const edits: { oldString: string; newString: string; replaceAll: boolean }[] = [];
      let before: string[] = [];
      let after: string[] = [];
      let removes = false;
      const flush = () => {
        // A chunk is placed by its context and removed lines; one with neither can't be found in the file.
        if (before.length && (removes || after.length !== before.length))
          edits.push({ oldString: before.join("\n"), newString: after.join("\n"), replaceAll: false });
        before = [];
        after = [];
        removes = false;
      };
      for (; i < lines.length; i++) {
        const l = lines[i]!;
        if (l.startsWith("*** ")) break;
        if (l.trim() === "@@" || l.startsWith("@@ ")) {
          flush();
          continue;
        }
        const tag = l[0];
        const rest = l.slice(1);
        if (tag === " " || l === "") {
          before.push(rest);
          after.push(rest);
        } else if (tag === "-") {
          before.push(rest);
          removes = true;
        } else if (tag === "+") after.push(rest);
      }
      flush();
      if (!moved && edits.length) out.push({ file, edits });
      if (lines[i]?.trim() === "*** End of File") i++;
      continue;
    }
    if (line.startsWith(DELETE)) {
      i++;
      continue;
    }
    i++;
  }
  return out;
}
