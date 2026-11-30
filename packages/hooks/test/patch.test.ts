import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { patchEdits } from "../src/patch.ts";

// The apply_patch format, as codex-rs/apply-patch/src/parser.rs defines it (ADR 0030). Relative paths resolve
// against the session cwd the platform's way (C:\\… on Windows).
const at = (cwd: string, path: string) => resolve(cwd, path);
describe("patchEdits", () => {
  it("turns an update hunk's chunks into string replacements on the absolute path", () => {
    const patch = [
      "*** Begin Patch",
      "*** Update File: src/app.ts",
      "@@ export function main",
      " export function main() {",
      '-  return login("x");',
      '+  return login("x") && login("y");',
      " }",
      "*** End Patch",
    ].join("\n");
    expect(patchEdits(patch, "/repo")).toEqual([
      {
        file: at("/repo", "src/app.ts"),
        edits: [
          {
            oldString: 'export function main() {\n  return login("x");\n}',
            newString: 'export function main() {\n  return login("x") && login("y");\n}',
            replaceAll: false,
          },
        ],
      },
    ]);
  });

  it("reads an added file as its whole content, and several files in one patch", () => {
    const patch = [
      "*** Begin Patch",
      "*** Add File: src/report.ts",
      '+import { login } from "./auth";',
      '+export const r = () => login("a");',
      "*** Update File: /repo/src/a.ts",
      "-old",
      "+new",
      "*** End Patch",
    ].join("\n");
    expect(patchEdits(patch, "/repo")).toEqual([
      {
        file: at("/repo", "src/report.ts"),
        content: 'import { login } from "./auth";\nexport const r = () => login("a");\n',
      },
      { file: "/repo/src/a.ts", edits: [{ oldString: "old", newString: "new", replaceAll: false }] },
    ]);
  });

  it("splits chunks at @@ markers, and skips chunks it can't place, moves and deletes", () => {
    const patch = [
      "*** Begin Patch",
      "*** Update File: src/a.ts",
      "@@",
      "-one",
      "+uno",
      "@@",
      "+appended with no context",
      "*** Update File: src/moved.ts",
      "*** Move to: src/elsewhere.ts",
      "-x",
      "+y",
      "*** Delete File: src/gone.ts",
      "*** End of File",
      "*** End Patch",
    ].join("\n");
    expect(patchEdits(patch, "/repo")).toEqual([
      { file: at("/repo", "src/a.ts"), edits: [{ oldString: "one", newString: "uno", replaceAll: false }] },
    ]);
  });

  it("tolerates surrounding whitespace and returns nothing for text that isn't a patch", () => {
    expect(patchEdits("  *** Begin Patch\n*** Add File: x.ts\n+a\n*** End Patch  \n", "/r")).toEqual([
      { file: at("/r", "x.ts"), content: "a\n" },
    ]);
    expect(patchEdits("*** Begin Patch\r\n*** Add File: y.ts\r\n+b\r\n*** End Patch\r\n", "/r")).toEqual([
      { file: at("/r", "y.ts"), content: "b\n" },
    ]);
    expect(patchEdits("echo hello", "/r")).toEqual([]);
    expect(patchEdits("", "/r")).toEqual([]);
  });
});
