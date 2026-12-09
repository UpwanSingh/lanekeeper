import { describe, expect, it } from "vitest";
import { type ParsedFile, parseFile } from "../src/parse/index.ts";

function sym(p: ParsedFile, qualifiedName: string) {
  const s = p.symbols.find((x) => x.qualifiedName === qualifiedName);
  if (!s)
    throw new Error(`no symbol ${qualifiedName} in [${p.symbols.map((x) => x.qualifiedName).join(", ")}]`);
  return s;
}

const SERVICE = `"""Auth service."""
import os
from .models import User as U, Session
from pkg import *

MAX_RETRIES: int = 3
default_timeout = 10
type UserId = int


@app.get("/users/{user_id}")
async def login(user: U, opts: dict | None = None, *args, **kwargs) -> Session:
    """Log a user in."""
    token = os.environ.get("AUTH_TOKEN")
    return check(user, token)


def _private_helper():
    def nested():
        pass
    return nested


class AuthService(Base, metaclass=Meta):
    retries: int
    name: str = "auth"

    def __init__(self, db):
        self.db = db

    def logout(self, user, /, *, force=False):
        return self.db.delete(user)

    @property
    def ready(self):
        return os.getenv("READY") == "1"

    @staticmethod
    def make() -> "AuthService":
        return AuthService(os.environ["DB_URL"])

    def _internal(self):
        pass


@app.route("/health", methods=["GET", "HEAD"])
def health():
    return "ok"
`;

describe("Python symbols", () => {
  it("extracts functions, classes, methods, constants and type aliases", async () => {
    const p = await parseFile("app/service.py", SERVICE);
    expect(p.lang).toBe("py");
    const kinds = Object.fromEntries(p.symbols.map((s) => [s.qualifiedName, s.kind]));
    expect(kinds).toEqual({
      MAX_RETRIES: "constant",
      default_timeout: "variable",
      UserId: "type",
      login: "function",
      _private_helper: "function",
      AuthService: "class",
      "AuthService.__init__": "method",
      "AuthService.logout": "method",
      "AuthService.ready": "method",
      "AuthService.make": "method",
      "AuthService._internal": "method",
      health: "function",
    });
    expect(sym(p, "login").id).toBe("py:app/service.py#login");
    expect(sym(p, "login").range.startLine).toBe(11);
  });

  it("uses the underscore convention for exports unless __all__ is declared", async () => {
    const p = await parseFile("app/service.py", SERVICE);
    expect(sym(p, "login").exported).toBe(true);
    expect(sym(p, "_private_helper").exported).toBe(false);
    expect(sym(p, "AuthService.logout").exported).toBe(true);
    expect(sym(p, "AuthService._internal").exported).toBe(false);
    expect(sym(p, "AuthService.__init__").exported).toBe(true);
    const q = await parseFile("m.py", `__all__ = ["a"]\ndef a(): pass\ndef b(): pass\n`);
    expect(sym(q, "a").exported).toBe(true);
    expect(sym(q, "b").exported).toBe(false);
  });

  it("produces signature text and arity without self", async () => {
    const p = await parseFile("app/service.py", SERVICE);
    expect(sym(p, "login").signatureText).toBe(
      "async def login(user: U, opts: dict | None = None, *args, **kwargs) -> Session",
    );
    expect(sym(p, "login").arity).toEqual({
      min: 1,
      max: null,
      keywords: null,
      requiredPositional: ["user"],
    });
    expect(sym(p, "AuthService.logout").arity).toEqual({
      min: 1,
      max: 2,
      keywords: ["force"],
      requiredPositional: [""],
    });
    expect(sym(p, "AuthService.make").arity).toEqual({ min: 0, max: 0, keywords: [] });
    expect(sym(p, "AuthService.ready").arity).toEqual({ min: 0, max: 0, keywords: [] });
  });
});

describe("Python hashing", () => {
  const base = `def login(user, opts=None):\n    """Doc."""\n    return check(user)\n`;
  async function hashes(code: string) {
    const s = sym(await parseFile("a.py", code), "login");
    return { sig: s.signatureHash, body: s.bodyHash };
  }

  it("ignores comments, blank lines and docstrings", async () => {
    const a = await hashes(base);
    const b = await hashes(
      `def login(user,  opts = None):  # c\n    """Different doc."""\n\n    return check( user )\n`,
    );
    expect(b).toEqual(a);
  });

  it("treats parameter names as part of the signature (keyword arguments)", async () => {
    const a = await hashes(base);
    expect((await hashes(base.replace("user, opts", "account, opts"))).sig).not.toBe(a.sig);
    expect((await hashes(base.replace("opts=None", "opts=1"))).sig).toBe(a.sig);
    expect((await hashes(base.replace("opts=None", "opts"))).sig).not.toBe(a.sig);
    expect((await hashes(base.replace("(user, opts=None)", "(user: User, opts=None)"))).sig).not.toBe(a.sig);
  });

  it("changes only the body hash when the body changes", async () => {
    const a = await hashes(base);
    const b = await hashes(base.replace("check(user)", "verify(user)"));
    expect(b.sig).toBe(a.sig);
    expect(b.body).not.toBe(a.body);
  });

  it("puts call-semantics decorators in the signature but not others", async () => {
    const plain = sym(await parseFile("c.py", "class C:\n    def p(self): return 1\n"), "C.p");
    const prop = sym(await parseFile("c.py", "class C:\n    @property\n    def p(self): return 1\n"), "C.p");
    const cached = sym(
      await parseFile("c.py", "class C:\n    @lru_cache\n    def p(self): return 1\n"),
      "C.p",
    );
    expect(prop.signatureHash).not.toBe(plain.signatureHash);
    expect(cached.signatureHash).toBe(plain.signatureHash);
  });

  it("hashes class bases and annotated fields into the class signature", async () => {
    const a = sym(await parseFile("c.py", "class C(B):\n    x: int\n    def m(self): pass\n"), "C");
    const field = sym(
      await parseFile("c.py", "class C(B):\n    x: int\n    y: str\n    def m(self): pass\n"),
      "C",
    );
    const base = sym(await parseFile("c.py", "class C(D):\n    x: int\n    def m(self): pass\n"), "C");
    const method = sym(await parseFile("c.py", "class C(B):\n    x: int\n    def m(self): return 1\n"), "C");
    expect(field.signatureHash).not.toBe(a.signatureHash);
    expect(base.signatureHash).not.toBe(a.signatureHash);
    expect(method.signatureHash).toBe(a.signatureHash);
  });
});

describe("Python references, imports, env, routes", () => {
  it("collects calls and decorators with their enclosing symbol", async () => {
    const p = await parseFile("app/service.py", SERVICE);
    const refs = p.refs.map(
      (r) => `${r.kind}:${r.qualifier ? `${r.qualifier}.` : ""}${r.name}@${r.line}:${r.enclosing}`,
    );
    expect(refs).toEqual(
      expect.arrayContaining([
        "decorator:app.get@11:null",
        "call:check@15:login",
        "call:delete@32:AuthService.logout",
        "call:AuthService@40:AuthService.make",
        "type:U@12:login",
        "type:Session@12:login",
      ]),
    );
    expect(p.refs.find((r) => r.name === "check")?.argCount).toBe(2);
  });

  it("collects imports", async () => {
    const p = await parseFile("app/service.py", SERVICE);
    expect(p.imports).toEqual([
      { source: "os", line: 2, names: [{ imported: "*", local: "os" }] },
      {
        source: ".models",
        line: 3,
        names: [
          { imported: "User", local: "U" },
          { imported: "Session", local: "Session" },
        ],
      },
      { source: "pkg", line: 4, names: [{ imported: "*", local: "*" }] },
    ]);
    const q = await parseFile("x.py", "import a.b.c as abc\nimport d.e\nfrom .. import sibling\n");
    expect(q.imports).toEqual([
      { source: "a.b.c", line: 1, names: [{ imported: "*", local: "abc" }] },
      { source: "d.e", line: 2, names: [{ imported: "*", local: "d" }] },
      { source: "..", line: 3, names: [{ imported: "sibling", local: "sibling" }] },
    ]);
  });

  it("collects env reads", async () => {
    const p = await parseFile("app/service.py", SERVICE);
    expect(p.envReads).toEqual([
      { name: "AUTH_TOKEN", line: 14 },
      { name: "READY", line: 36 },
      { name: "DB_URL", line: 40 },
    ]);
  });

  it("collects FastAPI and Flask routes", async () => {
    const p = await parseFile("app/service.py", SERVICE);
    expect(p.routes).toEqual([
      { method: "GET", path: "/users/{user_id}", line: 11 },
      { method: "GET", path: "/health", line: 46 },
      { method: "HEAD", path: "/health", line: 46 },
    ]);
  });
});

describe("Python precision regressions", () => {
  it("merges property setters into the getter symbol without changing its signature", async () => {
    const getter = sym(
      await parseFile("c.py", "class C:\n    @property\n    def v(self):\n        return self._v\n"),
      "C.v",
    );
    const both = await parseFile(
      "c.py",
      "class C:\n    @property\n    def v(self):\n        return self._v\n\n    @v.setter\n    def v(self, x):\n        self._v = x\n",
    );
    expect(both.symbols.filter((s) => s.qualifiedName === "C.v")).toHaveLength(1);
    expect(sym(both, "C.v").signatureHash).toBe(getter.signatureHash);
    expect(sym(both, "C.v").signatureText).toBe(getter.signatureText);
    const edited = await parseFile(
      "c.py",
      "class C:\n    @property\n    def v(self):\n        return self._v\n\n    @v.setter\n    def v(self, x):\n        self._v = x * 2\n",
    );
    expect(sym(edited, "C.v").bodyHash).not.toBe(sym(both, "C.v").bodyHash);
  });

  it("keeps the class body hash stable when only a method changes", async () => {
    const a = sym(await parseFile("c.py", "class C:\n    x = 1\n    def m(self):\n        return 1\n"), "C");
    const b = sym(await parseFile("c.py", "class C:\n    x = 1\n    def m(self):\n        return 2\n"), "C");
    expect(b.bodyHash).toBe(a.bodyHash);
  });

  it("counts keyword-only parameters correctly in arity", async () => {
    const p = await parseFile("f.py", "def f(a=1, *, b):\n    pass\ndef g(a, *, b=2, c):\n    pass\n");
    expect(sym(p, "f").arity).toEqual({ min: 1, max: 2, keywords: ["a", "b"], requiredKeywords: ["b"] });
    expect(sym(p, "g").arity).toEqual({
      min: 2,
      max: 3,
      keywords: ["a", "b", "c"],
      requiredPositional: ["a"],
      requiredKeywords: ["c"],
    });
  });

  it("records which parameters a call must fill: positional ones in order, then keyword-only ones", async () => {
    const p = await parseFile(
      "r.py",
      "def login(user, remember=False):\n    pass\ndef f(a, /, b, *, c, d=1):\n    pass\ndef g(*args, **kw):\n    pass\n",
    );
    expect(sym(p, "login").arity).toMatchObject({ requiredPositional: ["user"] });
    expect(sym(p, "login").arity).not.toHaveProperty("requiredKeywords");
    // `a` is positional-only (before `/`): it can't be filled by keyword, shown as "".
    expect(sym(p, "f").arity).toMatchObject({ requiredPositional: ["", "b"], requiredKeywords: ["c"] });
    expect(sym(p, "g").arity).not.toHaveProperty("requiredPositional");
  });

  it("keeps trailing commas that make tuples", async () => {
    const a = sym(await parseFile("t.py", "def f():\n    return (1,)\n"), "f");
    const b = sym(await parseFile("t.py", "def f():\n    return (1)\n"), "f");
    expect(b.bodyHash).not.toBe(a.bodyHash);
  });

  it("does not treat parameters that shadow an import as references to it", async () => {
    const p = await parseFile(
      "s.py",
      "from .c import client\n\ndef f(client):\n    return client.get()\n\ndef g():\n    return client.get()\n",
    );
    const refs = p.refs.map(
      (r) => `${r.kind}:${r.qualifier ? `${r.qualifier}.` : ""}${r.name}@${r.enclosing}`,
    );
    expect(refs).not.toContain("call:client.get@f");
    expect(refs).toContain("call:client.get@g");
  });
});

describe("Python keyword arguments", () => {
  it("records keyword names on calls and the keywords a function accepts", async () => {
    const p = await parseFile(
      "k.py",
      "def f(a, /, b, *, c=1):\n    pass\n\ndef g(x, **kw):\n    pass\n\nf(1, b=2, c=3)\n",
    );
    expect(sym(p, "f").arity).toEqual({
      min: 2,
      max: 3,
      keywords: ["b", "c"],
      requiredPositional: ["", "b"],
    });
    expect(sym(p, "g").arity).toEqual({ min: 1, max: null, keywords: null, requiredPositional: ["x"] });
    expect(p.refs.find((r) => r.name === "f")).toMatchObject({ argCount: 3, keywords: ["b", "c"] });
  });
});
