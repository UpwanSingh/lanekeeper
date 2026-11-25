import { describe, expect, it } from "vitest";
import { parseSource } from "../../src/parse/index.js";

const sample = `import os
import numpy as np
from .utils import helper, other as oth
from pkg.sub import thing
from ..up import *

MAX_SIZE = 10
_private_var = 1

def login(user, opts=None, *args, **kwargs) -> bool:
    """doc"""
    helper(user)  # comment
    return oth.go(user)

async def fetch(url: str) -> str:
    return await thing(url)

@dataclass
class User(Base):
    name: str = ""

    def greet(self, loud: bool = False) -> str:
        return helper(self.name)

    @staticmethod
    def create(cls):
        return User()

    def _hidden(self):
        pass

@app.get("/users/{id}")
def get_user(id: int):
    return os.environ["HOME"] + os.getenv("X") + os.environ.get("Y")

@app.route("/legacy", methods=["POST", "PUT"])
def legacy():
    pass

x = login(1)
`;

describe("Python adapter", () => {
  it("extracts functions, classes, methods, constants and variables with export heuristics", async () => {
    const f = await parseSource("pkg/mod.py", sample);
    expect(f.lang).toBe("py");
    expect(f.hasErrors).toBe(false);
    const byName = Object.fromEntries(f.symbols.map((s) => [s.qualifiedName, s]));
    expect(Object.keys(byName).sort()).toEqual(
      [
        "MAX_SIZE",
        "_private_var",
        "login",
        "fetch",
        "User",
        "User.greet",
        "User.create",
        "User._hidden",
        "get_user",
        "legacy",
        "x",
      ].sort(),
    );
    expect(byName.MAX_SIZE).toMatchObject({ kind: "constant", exported: true });
    expect(byName._private_var).toMatchObject({ kind: "variable", exported: false });
    expect(byName.login).toMatchObject({ kind: "function", exported: true, id: "py:pkg/mod.py#login" });
    expect(byName.login?.signatureText).toBe("def(user,opts=None,*args,**kwargs)->bool:");
    expect(byName.fetch?.signatureText).toBe("async def(url:str)->str:");
    expect(byName.User).toMatchObject({ kind: "class", exported: true });
    expect(byName.User?.range.startLine).toBe(18); // includes the decorator line
    expect(byName["User.greet"]).toMatchObject({ kind: "method", exported: true });
    expect(byName["User._hidden"]).toMatchObject({ kind: "method", exported: false });
    expect(byName["User.create"]?.signatureText).toBe("@staticmethod def(cls):");
  });

  it("respects __all__", async () => {
    const f = await parseSource("m.py", '__all__ = ["pub"]\ndef pub(): pass\ndef other(): pass\n');
    expect(f.symbols.map((s) => [s.name, s.exported])).toEqual([
      ["pub", true],
      ["other", false],
    ]);
  });

  it("body hash ignores comments; class shape tracks public fields and method signatures", async () => {
    const a = await parseSource("m.py", "def f(a):\n    return a  # c\n");
    const b = await parseSource("m.py", "def f(a):\n    # other\n    return a\n");
    expect(a.symbols[0]?.bodyHash).toBe(b.symbols[0]?.bodyHash);
    const c1 = await parseSource("m.py", "class A:\n    x: int = 1\n    def m(self, a): pass\n");
    const c2 = await parseSource("m.py", "class A:\n    x: str = 'a'\n    def m(self, a): pass\n");
    const c3 = await parseSource("m.py", "class A:\n    x: int = 1\n    def m(self, a): return 2\n");
    const sig = (f: { symbols: { kind: string; signatureHash: string }[] }) =>
      f.symbols.find((s) => s.kind === "class")?.signatureHash;
    expect(sig(c2)).not.toBe(sig(c1));
    expect(sig(c3)).toBe(sig(c1));
  });

  it("extracts references with qualifiers and enclosing symbols", async () => {
    const f = await parseSource("pkg/mod.py", sample);
    const refs = f.references.map(
      (r) =>
        `${r.kind}:${r.qualifier ? `${r.qualifier}.` : ""}${r.name}@${r.line}${r.enclosingSymbolId ? ` in ${r.enclosingSymbolId.split("#")[1]}` : ""}`,
    );
    expect(refs).toContain("call:helper@12 in login");
    expect(refs).toContain("call:oth.go@13 in login");
    expect(refs).toContain("call:thing@16 in fetch");
    expect(refs).toContain("decorator:dataclass@18 in User");
    expect(refs).toContain("extends:Base@19 in User");
    expect(refs).toContain("type:str@22 in User.greet");
    expect(refs).toContain("call:User@27 in User.create");
    expect(refs).toContain("decorator:app.get@32 in get_user");
    expect(refs).toContain("call:login@40 in x");
    expect(refs.some((r) => r.startsWith("call:app.get"))).toBe(false);
  });

  it("extracts imports including relative levels and aliases", async () => {
    const f = await parseSource("pkg/mod.py", sample);
    expect(f.imports).toEqual([
      { localName: "os", importedName: "*", module: "os", relativeLevel: 0, line: 1 },
      { localName: "np", importedName: "*", module: "numpy", relativeLevel: 0, line: 2 },
      { localName: "helper", importedName: "helper", module: "utils", relativeLevel: 1, line: 3 },
      { localName: "oth", importedName: "other", module: "utils", relativeLevel: 1, line: 3 },
      { localName: "thing", importedName: "thing", module: "pkg.sub", relativeLevel: 0, line: 4 },
      { localName: "*", importedName: "*", module: "up", relativeLevel: 2, line: 5 },
    ]);
  });

  it("extracts FastAPI/Flask routes and env usages", async () => {
    const f = await parseSource("pkg/mod.py", sample);
    expect(f.specials.map((s) => s.key)).toEqual([
      "route:GET /users/:id",
      "env:HOME",
      "env:X",
      "env:Y",
      "route:POST /legacy",
      "route:PUT /legacy",
    ]);
  });
});
