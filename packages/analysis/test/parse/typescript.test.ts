import { describe, expect, it } from "vitest";
import { type ParsedFile, parseSource } from "../../src/parse/index.js";

const sample = `import { a, type B } from "./mod";
import * as ns from "../other";
import def from "pkg";
const x = require("./cjs");
// a comment
export async function login<T>(user: T, opts?: { force: boolean }): Promise<void> {
  // inner comment
  await ns.go(user);
}
export const PI = 3.14;
let counter = 0;
export default function main() { login(a); new Foo(); }
export class Foo extends Base implements I {
  private n = 1;
  static create(): Foo { return new Foo(); }
  async run(a: number, ...rest: string[]) { this.helper(); }
}
export interface I { id: string; go(): void }
export type Pair<A> = [A, A];
export enum Color { Red, Green }
export { x as y, counter };
export * from "./re";
const arrow = (q: number): number => q;
export const obj = { m() {}, k: 1 };
@Component({ a: 1 })
class Deco {}
namespace NS { export function inner() {} }
`;

describe("TypeScript adapter: symbols", () => {
  it("extracts functions, classes, methods, interfaces, types, enums, consts and namespaces", async () => {
    const f = await parseSource("src/s.ts", sample);
    expect(f.lang).toBe("ts");
    expect(f.hasErrors).toBe(false);
    const byName = Object.fromEntries(f.symbols.map((s) => [s.qualifiedName, s]));
    expect(Object.keys(byName).sort()).toEqual(
      [
        "login",
        "PI",
        "counter",
        "main",
        "Foo",
        "Foo.create",
        "Foo.run",
        "I",
        "Pair",
        "Color",
        "arrow",
        "obj",
        "Deco",
        "NS",
        "NS.inner",
      ].sort(),
    );
    expect(byName.login).toMatchObject({ kind: "function", exported: true, id: "ts:src/s.ts#login" });
    expect(byName.login?.range).toEqual({ startLine: 6, endLine: 9 });
    expect(byName.login?.signatureText).toBe("async<T>(user:T,opts?:{force:boolean}):Promise<void>");
    expect(byName.PI).toMatchObject({ kind: "constant", exported: true });
    expect(byName.counter).toMatchObject({ kind: "variable", exported: true }); // via export { counter }
    expect(byName.Foo).toMatchObject({ kind: "class", exported: true });
    expect(byName["Foo.create"]).toMatchObject({ kind: "method", exported: true });
    expect(byName["Foo.run"]?.signatureText).toBe("async(a:number,...rest:string[])");
    expect(byName.I).toMatchObject({ kind: "interface" });
    expect(byName.Pair).toMatchObject({ kind: "type" });
    expect(byName.Color).toMatchObject({ kind: "enum" });
    expect(byName.arrow).toMatchObject({ kind: "function", exported: false });
    expect(byName.arrow?.signatureText).toBe("(q:number):number");
    expect(byName.Deco).toMatchObject({ kind: "class", exported: false });
    expect(byName["NS.inner"]).toMatchObject({ kind: "function", exported: false });
    expect(byName.main).toMatchObject({ exported: true });
  });

  it("signature hash ignores body and comments; body hash ignores comments and whitespace", async () => {
    const a = await parseSource(
      "x.ts",
      "export function f(a: number): string {\n  // c\n  return String(a);\n}\n",
    );
    const b = await parseSource(
      "x.ts",
      "export function f(a: number): string { /* other */ return String(a); }\n",
    );
    const c = await parseSource(
      "x.ts",
      "export function f(a: number, b = 1): string { return String(a); }\n",
    );
    const d = await parseSource("x.ts", "export function f(a: number): string { return String(a + 1); }\n");
    const [fa, fb, fc, fd] = [a, b, c, d].map((p) => p.symbols[0]);
    expect(fa?.signatureHash).toBe(fb?.signatureHash);
    expect(fa?.bodyHash).toBe(fb?.bodyHash);
    expect(fc?.signatureHash).not.toBe(fa?.signatureHash);
    expect(fc?.bodyHash).toBe(fa?.bodyHash);
    expect(fd?.signatureHash).toBe(fa?.signatureHash);
    expect(fd?.bodyHash).not.toBe(fa?.bodyHash);
  });

  it("renaming a function keeps the signature hash (so rename detection can pair them)", async () => {
    const a = await parseSource("x.ts", "export function oldName(a: number) { return a; }\n");
    const b = await parseSource("x.ts", "export function newName(a: number) { return a; }\n");
    expect(a.symbols[0]?.signatureHash).toBe(b.symbols[0]?.signatureHash);
    expect(a.symbols[0]?.bodyHash).toBe(b.symbols[0]?.bodyHash);
  });

  it("class shape changes when a public member changes; private members are ignored", async () => {
    const base = "export class A { private p = 1; x: number = 1; m(a: string) {} }\n";
    const pub = "export class A { private p = 1; x: string = 'a'; m(a: string) {} }\n";
    const priv = "export class A { private p = 2; x: number = 1; m(a: string) {} }\n";
    const [b, p, q] = await Promise.all([base, pub, priv].map((s) => parseSource("a.ts", s)));
    const sig = (f: ParsedFile | undefined) => f?.symbols.find((s) => s.kind === "class")?.signatureHash;
    expect(sig(q)).toBe(sig(b));
  });

  it("interface field changes change the signature hash (R6)", async () => {
    const a = await parseSource("t.ts", "export interface U { id: string }\n");
    const b = await parseSource("t.ts", "export interface U { id: string; email: string }\n");
    expect(a.symbols[0]?.signatureHash).not.toBe(b.symbols[0]?.signatureHash);
  });

  it("handles overloads deterministically and skips destructuring", async () => {
    const f = await parseSource(
      "o.ts",
      "export function f(a: string): void;\nexport function f(a: number): void;\nexport function f(a: unknown) {}\nconst { p, q } = obj;\n",
    );
    expect(f.symbols.map((s) => s.id)).toEqual(["ts:o.ts#f", "ts:o.ts#f~1", "ts:o.ts#f~2"]);
  });
});

describe("TypeScript adapter: references and imports", () => {
  it("collects calls, member calls, new, types, extends, decorators with enclosing symbols", async () => {
    const f = await parseSource("src/s.ts", sample);
    const refs = f.references.map(
      (r) =>
        `${r.kind}:${r.qualifier ? `${r.qualifier}.` : ""}${r.name}@${r.line}${r.enclosingSymbolId ? ` in ${r.enclosingSymbolId.split("#")[1]}` : ""}`,
    );
    expect(refs).toContain("call:ns.go@8 in login");
    expect(refs).toContain("call:login@12 in main");
    expect(refs).toContain("new:Foo@12 in main");
    expect(refs).toContain("call:this.helper@16 in Foo.run");
    expect(refs).toContain("extends:Base@13 in Foo");
    expect(refs).toContain("type:I@13 in Foo");
    expect(refs).toContain("type:Promise@6 in login");
    expect(refs).toContain("decorator:Component@25 in Deco");
    expect(refs.filter((r) => r.includes("Component"))).toHaveLength(1);
    expect(refs).toContain("call:require@4");
    expect(refs).toContain("type:Foo@15 in Foo.create");
    // definition names and generic parameters are not references
    expect(refs.some((r) => r.startsWith("type:Foo@13"))).toBe(false);
    expect(refs.some((r) => r.startsWith("type:T@"))).toBe(false);
    expect(refs.some((r) => r.startsWith("type:A@"))).toBe(false);
  });

  it("extracts ES imports, namespace, default, require and re-exports", async () => {
    const f = await parseSource("src/s.ts", sample);
    expect(f.imports).toEqual([
      { localName: "a", importedName: "a", module: "./mod", relativeLevel: 0, line: 1 },
      { localName: "B", importedName: "B", module: "./mod", relativeLevel: 0, line: 1 },
      { localName: "ns", importedName: "*", module: "../other", relativeLevel: 0, line: 2 },
      { localName: "def", importedName: "default", module: "pkg", relativeLevel: 0, line: 3 },
      { localName: "x", importedName: "*", module: "./cjs", relativeLevel: 0, line: 4 },
      { localName: "*", importedName: "*", module: "./re", relativeLevel: 0, line: 22, reexport: true },
    ]);
  });

  it("supports JSX element references in TSX and JS, and module.exports in JS", async () => {
    const tsx = await parseSource(
      "c.tsx",
      "export function App() { return <Button a={1}><Icon /></Button>; }\n",
    );
    expect(tsx.lang).toBe("tsx");
    expect(tsx.references.filter((r) => r.kind === "jsx").map((r) => r.name)).toEqual(["Button", "Icon"]);
    const js = await parseSource(
      "m.js",
      "function a() {}\nfunction b() {}\nconst { c } = require('./x');\nmodule.exports = { a, bee: b };\n",
    );
    expect(js.symbols.map((s) => [s.name, s.exported])).toEqual([
      ["a", true],
      ["b", true],
    ]);
    expect(js.imports).toEqual([
      { localName: "c", importedName: "c", module: "./x", relativeLevel: 0, line: 3 },
    ]);
  });
});

describe("TypeScript adapter: specials", () => {
  it("extracts Express/Hono routes and env usages", async () => {
    const f = await parseSource(
      "server.ts",
      `app.get("/users/:id", h);\nrouter.post('/users', h);\napp.use("/x");\nconst p = process.env.PORT;\nconst k = process.env["API_KEY"];\n`,
    );
    expect(f.specials.map((s) => s.key)).toEqual([
      "route:GET /users/:id",
      "route:POST /users",
      "env:PORT",
      "env:API_KEY",
    ]);
  });
  it("extracts Next.js app and pages routes", async () => {
    const app = await parseSource(
      "app/api/users/[id]/route.ts",
      "export async function GET() {}\nexport const POST = () => {};\nfunction helper() {}\n",
    );
    expect(app.specials.map((s) => s.key)).toEqual(["route:GET /api/users/:id", "route:POST /api/users/:id"]);
    const pages = await parseSource("pages/api/hello.ts", "export default function h() {}\n");
    expect(pages.specials.map((s) => s.key)).toEqual(["route:ALL /api/hello"]);
  });
});

describe("driver limits", () => {
  it("skips binary, oversized and unsupported files but still runs file-pattern specials", async () => {
    const bin = await parseSource("a.ts", "abc\0def");
    expect(bin.skipped).toBe("binary");
    const big = await parseSource("a.ts", "x".repeat(1024 * 1024 + 1));
    expect(big.skipped).toBe("too-large");
    const md = await parseSource("README.md", "# hi");
    expect(md.skipped).toBe("unsupported");
    expect(md.lang).toBeNull();
    const pkg = await parseSource("package.json", '{"dependencies":{"react":"^19.0.0"}}');
    expect(pkg.skipped).toBe("unsupported");
    expect(pkg.specials).toEqual([
      {
        kind: "dependency",
        key: "dep:npm:react",
        value: "^19.0.0",
        line: 1,
        meta: { section: "dependencies" },
      },
    ]);
  });
  it("reports syntax errors without throwing", async () => {
    const f = await parseSource("bad.ts", "export function (a {\n");
    expect(f.hasErrors).toBe(true);
  });
});
