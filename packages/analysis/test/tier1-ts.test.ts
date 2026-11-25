import { describe, expect, it } from "vitest";
import { type ParsedFile, parseFile } from "../src/parse/index.ts";

function sym(p: ParsedFile, qualifiedName: string) {
  const s = p.symbols.find((x) => x.qualifiedName === qualifiedName);
  if (!s)
    throw new Error(`no symbol ${qualifiedName} in [${p.symbols.map((x) => x.qualifiedName).join(", ")}]`);
  return s;
}

const AUTH = `import { db } from "./db";

/** Logs a user in. */
export async function login<T>(user: User, opts?: Opts, ...rest: unknown[]): Promise<void> {
  // check credentials
  return db.check(user, 1);
}

export default class AuthService extends Base implements Service {
  #secret = 1;
  private retries: number = 2;
  constructor(private readonly name: string) {
    super();
  }
  get ready() {
    return true;
  }
  logout(user: User): void {}
  handle = (event: Event) => event;
  #hidden() {}
}

export const formatDate = (d: Date, fmt: string = "iso") => d.toISOString();
export const MAX_RETRIES = 3, helper = function (a: number) { return a; };
let counter = 0;

export interface Session<T> extends Base { id: string; user?: T; refresh(): void }
export type Role = "admin" | "user";
export enum Level { Low = 1, High }
export namespace Tokens { export function sign(payload: string) { return payload; } }

function over(a: string): void;
function over(a: number): void;
function over(a: unknown) {}

declare function ambient(x: number): void;
export abstract class Repo { abstract find(id: string): Promise<User>; }
`;

describe("TypeScript symbols", () => {
  it("extracts functions, classes, members, types and constants with qualified names", async () => {
    const p = await parseFile("src/auth.ts", AUTH);
    expect(p.lang).toBe("ts");
    expect(p.tier).toBe(1);
    const kinds = Object.fromEntries(p.symbols.map((s) => [s.qualifiedName, s.kind]));
    expect(kinds).toMatchObject({
      login: "function",
      AuthService: "class",
      "AuthService.constructor": "method",
      "AuthService.ready": "method",
      "AuthService.logout": "method",
      "AuthService.handle": "method",
      "AuthService.#hidden": "method",
      formatDate: "function",
      MAX_RETRIES: "constant",
      helper: "function",
      counter: "variable",
      Session: "interface",
      Role: "type",
      Level: "enum",
      Tokens: "module",
      "Tokens.sign": "function",
      over: "function",
      ambient: "function",
      Repo: "class",
      "Repo.find": "method",
    });
    expect(p.symbols.filter((s) => s.qualifiedName === "over")).toHaveLength(1);
    expect(sym(p, "login").id).toBe("ts:src/auth.ts#login");
    expect(sym(p, "login").range).toEqual({ startLine: 4, endLine: 7 });
  });

  it("marks exports, including export clauses and default exports", async () => {
    const p = await parseFile(
      "src/x.ts",
      `function a() {}\nfunction b() {}\nfunction c() {}\nexport { a, b as bee };\nexport default function () {}\n`,
    );
    expect(sym(p, "a").exported).toBe(true);
    expect(sym(p, "b").exported).toBe(true);
    expect(sym(p, "c").exported).toBe(false);
    expect(sym(p, "default").exported).toBe(true);
    const q = await parseFile("src/auth.ts", AUTH);
    expect(sym(q, "login").exported).toBe(true);
    expect(sym(q, "AuthService").exported).toBe(true);
    expect(sym(q, "AuthService.logout").exported).toBe(true);
    expect(sym(q, "AuthService.#hidden").exported).toBe(false);
    expect(sym(q, "counter").exported).toBe(false);
    expect(sym(q, "over").exported).toBe(false);
  });

  it("marks CommonJS exports in JavaScript", async () => {
    const p = await parseFile(
      "lib/util.js",
      `function q() {}\nfunction z() {}\nfunction hidden() {}\nmodule.exports = { q };\nexports.z = z;\n`,
    );
    expect(p.lang).toBe("js");
    expect(sym(p, "q").exported).toBe(true);
    expect(sym(p, "z").exported).toBe(true);
    expect(sym(p, "hidden").exported).toBe(false);
  });

  it("produces a readable signature and arity", async () => {
    const p = await parseFile("src/auth.ts", AUTH);
    expect(sym(p, "login").signatureText).toBe(
      "async function login<T>(user: User, opts?: Opts, ...rest: unknown[]): Promise<void>",
    );
    expect(sym(p, "login").arity).toEqual({ min: 1, max: null });
    expect(sym(p, "formatDate").arity).toEqual({ min: 1, max: 2 });
    expect(sym(p, "AuthService.logout").arity).toEqual({ min: 1, max: 1 });
  });

  it("gives a class its constructor's arity only when there is exactly one constructor", async () => {
    expect(sym(await parseFile("src/auth.ts", AUTH), "AuthService").arity).toEqual({ min: 1, max: 1 });
    const overloads =
      "export class P {\n  constructor(a: string);\n  constructor(a: number, b: number);\n  constructor(a: unknown, b?: number) {}\n}\nexport class Q extends P {}\n";
    const p = await parseFile("src/p.ts", overloads);
    expect(sym(p, "P").arity).toBeUndefined();
    expect(sym(p, "Q").arity).toBeUndefined();
  });
});

describe("TypeScript hashing", () => {
  const base = `export function login(user: User): Promise<void> {\n  return check(user);\n}\n`;
  async function hashes(code: string) {
    const s = sym(await parseFile("src/a.ts", code), "login");
    return { sig: s.signatureHash, body: s.bodyHash };
  }

  it("ignores formatting and comments", async () => {
    const a = await hashes(base);
    const b = await hashes(
      `export   function login( user : User ) : Promise<void>{\n// note\n  return   check( user ) ; /* x */ }\n`,
    );
    expect(b).toEqual(a);
  });

  it("changes the signature hash for a new parameter but not for a parameter rename", async () => {
    const a = await hashes(base);
    const added = await hashes(base.replace("user: User)", "user: User, opts: Opts)"));
    const optional = await hashes(base.replace("user: User)", "user: User, opts?: Opts)"));
    const renamed = await hashes(
      base.replace("user: User)", "account: User)").replace("check(user)", "check(account)"),
    );
    const retyped = await hashes(base.replace("user: User)", "user: Account)"));
    expect(added.sig).not.toBe(a.sig);
    expect(optional.sig).not.toBe(a.sig);
    expect(optional.sig).not.toBe(added.sig);
    expect(renamed.sig).toBe(a.sig);
    expect(retyped.sig).not.toBe(a.sig);
  });

  it("changes only the body hash when the body changes", async () => {
    const a = await hashes(base);
    const b = await hashes(base.replace("check(user)", "verify(user)"));
    expect(b.sig).toBe(a.sig);
    expect(b.body).not.toBe(a.body);
  });

  it("hashes interface shape changes into the signature", async () => {
    const a = sym(await parseFile("t.ts", "export interface S { id: string }"), "S");
    const b = sym(await parseFile("t.ts", "export interface S { id: string; name: string }"), "S");
    const c = sym(await parseFile("t.ts", "export interface S {\n  id : string ;\n}"), "S");
    expect(b.signatureHash).not.toBe(a.signatureHash);
    expect(c.signatureHash).toBe(a.signatureHash);
  });

  it("hashes class fields and constructor parameters into the class signature, not methods", async () => {
    const a = sym(
      await parseFile("c.ts", "export class C { x = 1; constructor(a: A) {} m() { return 1 } }"),
      "C",
    );
    const field = sym(
      await parseFile("c.ts", "export class C { x = 1; y?: string; constructor(a: A) {} m() { return 1 } }"),
      "C",
    );
    const ctor = sym(
      await parseFile("c.ts", "export class C { x = 1; constructor(a: A, b: B) {} m() { return 1 } }"),
      "C",
    );
    const method = sym(
      await parseFile("c.ts", "export class C { x = 1; constructor(a: A) {} m() { return 2 } }"),
      "C",
    );
    expect(field.signatureHash).not.toBe(a.signatureHash);
    expect(ctor.signatureHash).not.toBe(a.signatureHash);
    expect(method.signatureHash).toBe(a.signatureHash);
    // methods are their own symbols: editing one must not mark the class as changed (false R1 otherwise)
    expect(method.bodyHash).toBe(a.bodyHash);
  });
});

describe("TypeScript references", () => {
  const CODE = `import { login, formatDate as fmt } from "./auth";
import * as api from "../api";
import Button from "./Button";

export function App(props: Props): Session {
  login(props.user);
  api.fetchUsers(1, 2);
  const s = new Store<Session>(config);
  [1].map(fmt);
  return <Button kind="x"><api.Icon /></Button>;
}

@Injectable()
class Svc {}
`;

  it("collects calls, constructors, types, JSX, decorators and identifier uses of imports", async () => {
    const p = await parseFile("src/App.tsx", CODE);
    expect(p.lang).toBe("tsx");
    const refs = p.refs.map(
      (r) => `${r.kind}:${r.qualifier ? `${r.qualifier}.` : ""}${r.name}@${r.line}:${r.enclosing}`,
    );
    expect(refs).toEqual(
      expect.arrayContaining([
        "type:Props@5:App",
        "type:Session@5:App",
        "call:login@6:App",
        "call:api.fetchUsers@7:App",
        "new:Store@8:App",
        "type:Session@8:App",
        "identifier:fmt@9:App",
        "jsx:Button@10:App",
        "jsx:api.Icon@10:App",
        "decorator:Injectable@13:null",
      ]),
    );
    expect(p.refs.find((r) => r.name === "login")?.argCount).toBe(1);
    expect(p.refs.find((r) => r.name === "fetchUsers")?.argCount).toBe(2);
    // locals and property names are not references
    expect(p.refs.some((r) => r.name === "props" || r.name === "user" || r.name === "s")).toBe(false);
  });
});

describe("TypeScript imports, env, routes", () => {
  it("collects ES imports, re-exports and require calls", async () => {
    const p = await parseFile(
      "src/i.ts",
      `import D, { e as E, g } from "./mod";
import * as NS from "../ns";
import type { T } from "./types";
export { h as H } from "./h";
export * from "./all";
const { a, b: bee } = require("./c");
const r = require("./r");
var setCharset = require("./utils").setCharset;
`,
    );
    expect(p.imports).toEqual([
      {
        source: "./mod",
        line: 1,
        names: [
          { imported: "default", local: "D" },
          { imported: "e", local: "E" },
          { imported: "g", local: "g" },
        ],
      },
      { source: "../ns", line: 2, names: [{ imported: "*", local: "NS" }] },
      { source: "./types", line: 3, names: [{ imported: "T", local: "T" }] },
      { source: "./h", line: 4, names: [{ imported: "h", local: "H" }], reexport: true },
      { source: "./all", line: 5, names: [{ imported: "*", local: "*" }], reexport: true },
      {
        source: "./c",
        line: 6,
        names: [
          { imported: "a", local: "a" },
          { imported: "b", local: "bee" },
        ],
      },
      { source: "./r", line: 7, names: [{ imported: "*", local: "r" }] },
      { source: "./utils", line: 8, names: [{ imported: "setCharset", local: "setCharset" }] },
    ]);
  });

  it("collects env reads", async () => {
    const p = await parseFile(
      "src/env.ts",
      `const a = process.env.API_URL;\nconst b = process.env["SECRET_KEY"];\nconst c = import.meta.env.VITE_X;\nconst d = process.env[name];\n`,
    );
    expect(p.envReads).toEqual([
      { name: "API_URL", line: 1 },
      { name: "SECRET_KEY", line: 2 },
      { name: "VITE_X", line: 3 },
    ]);
  });

  it("collects Express/Hono/Fastify style routes", async () => {
    const p = await parseFile(
      "src/server.ts",
      `app.get("/users/:id", h);\nrouter.post('/users', h);\napp.use("/static", s);\nmap.get("key");\nfastify.delete(\`/items/:id\`, h);\n`,
    );
    expect(p.routes).toEqual([
      { method: "GET", path: "/users/:id", line: 1 },
      { method: "POST", path: "/users", line: 2 },
      { method: "DELETE", path: "/items/:id", line: 5 },
    ]);
  });

  it("maps exported HTTP handlers in Next.js route files to routes", async () => {
    const p = await parseFile(
      "app/(shop)/users/[id]/route.ts",
      `export async function GET(req: Request) {}\nexport const POST = async () => {};\nfunction helper() {}\n`,
    );
    expect(p.routes).toEqual([
      { method: "GET", path: "/users/:id", line: 1 },
      { method: "POST", path: "/users/:id", line: 2 },
    ]);
  });
});

describe("robustness", () => {
  it("returns partial results for files with syntax errors", async () => {
    const p = await parseFile("src/broken.ts", "export function ok() {}\nfunction broken( {\n");
    expect(p.symbols.some((s) => s.qualifiedName === "ok")).toBe(true);
  });

  it("skips binary, oversized and vendored files", async () => {
    expect((await parseFile("src/a.ts", "a\0b")).symbols).toEqual([]);
    expect((await parseFile("node_modules/x/index.ts", "export function f() {}")).symbols).toEqual([]);
    expect((await parseFile("src/big.ts", `export const x = 1;${" ".repeat(1024 * 1024)}`)).symbols).toEqual(
      [],
    );
  });
});

describe("token normalization", () => {
  it("ignores semicolons and trailing commas", async () => {
    const a = sym(await parseFile("t.ts", "export function f(a: A, b: B) { g(a, b); return [1, 2] }"), "f");
    const b = sym(
      await parseFile("t.ts", "export function f(\n  a: A,\n  b: B,\n) {\n  g(a, b,)\n  return [1, 2,];\n}"),
      "f",
    );
    expect(b.signatureHash).toBe(a.signatureHash);
    expect(b.bodyHash).toBe(a.bodyHash);
  });
});

describe("precision regressions", () => {
  it("only records routes registered on server-like receivers in non-test files", async () => {
    const client = await parseFile(
      "src/web/api.ts",
      `axios.get("/users");\nhttp.post("/login", body);\ncache.get("/k", 1);\n`,
    );
    expect(client.routes).toEqual([]);
    const test = await parseFile("src/server.test.ts", `app.get("/users", h);\n`);
    expect(test.routes).toEqual([]);
    const server = await parseFile("src/routes.ts", `userRouter.get("/users", h);\napi.post("/x", a, b);\n`);
    expect(server.routes.map((r) => `${r.method} ${r.path}`)).toEqual(["GET /users", "POST /x"]);
  });

  it("does not treat parameters or locals that shadow an import as references to it", async () => {
    const p = await parseFile(
      "src/f.ts",
      `import { client, login } from "./c";\nimport * as api from "./api";\nexport function f(client) { return client; }\nexport function g() { const login = make(); login(); api.x(); }\nexport function h(api) { api.y(); }\nexport function k() { login(1); return client; }\n`,
    );
    const refs = p.refs.map(
      (r) => `${r.kind}:${r.qualifier ? `${r.qualifier}.` : ""}${r.name}@${r.enclosing}`,
    );
    expect(refs).not.toContain("identifier:client@f");
    expect(refs).not.toContain("call:login@g");
    expect(refs).toContain("call:api.x@g");
    expect(refs).not.toContain("call:api.y@h");
    expect(refs).toContain("call:login@k");
    expect(refs).toContain("identifier:client@k");
    const typed = await parseFile(
      "src/t.ts",
      `import * as auth from "./auth";\nexport function run(u: auth.User, n = auth.DEFAULT) { auth.login(u); }\n`,
    );
    const typedRefs = typed.refs.map((r) => `${r.kind}:${r.qualifier ? `${r.qualifier}.` : ""}${r.name}`);
    expect(typedRefs).toContain("call:auth.login");
    expect(typedRefs).toContain("type:auth.User");
  });

  it("flags syntax errors as partial and oversized or binary files as skipped", async () => {
    const broken = await parseFile("src/b.ts", "export function a(x) { return x\nexport function b() {}\n");
    expect(broken.partial).toBe(true);
    expect((await parseFile("src/ok.ts", "export const a = 1;\n")).partial).toBeUndefined();
    expect((await parseFile("src/big.ts", "x".repeat(1024 * 1024 + 1))).skipped).toBe("size");
    expect((await parseFile("src/bin.ts", "a\0b")).skipped).toBe("binary");
  });

  it("shares one parser between concurrent first parses", async () => {
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) => parseFile(`src/c${i}.js`, `export function f${i}() {}`)),
    );
    expect(results.every((r) => r.symbols.length === 1)).toBe(true);
  });
});
