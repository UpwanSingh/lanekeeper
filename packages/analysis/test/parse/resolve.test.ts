import { describe, expect, it } from "vitest";
import { resolvePyModule, resolveTsModule } from "../../src/parse/resolve.js";

const files = new Set([
  "src/index.ts",
  "src/auth/login.ts",
  "src/auth/index.ts",
  "src/util.js",
  "src/comp/Button.tsx",
  "lib/shared.ts",
  "pkg/__init__.py",
  "pkg/utils.py",
  "pkg/sub/__init__.py",
  "pkg/sub/thing.py",
  "src/app/__init__.py",
  "src/app/core.py",
]);

describe("resolveTsModule", () => {
  it("resolves relative imports with extension probing and index files", () => {
    expect(resolveTsModule("src/index.ts", "./auth/login", files)).toBe("src/auth/login.ts");
    expect(resolveTsModule("src/index.ts", "./auth", files)).toBe("src/auth/index.ts");
    expect(resolveTsModule("src/index.ts", "./auth/login.js", files)).toBe("src/auth/login.ts");
    expect(resolveTsModule("src/auth/login.ts", "../util", files)).toBe("src/util.js");
    expect(resolveTsModule("src/auth/login.ts", "../comp/Button", files)).toBe("src/comp/Button.tsx");
    expect(resolveTsModule("src/index.ts", "./missing", files)).toBeNull();
  });
  it("treats bare specifiers as external unless tsconfig paths map them", () => {
    expect(resolveTsModule("src/index.ts", "react", files)).toBeNull();
    const tsconfig = {
      dir: "",
      baseUrl: ".",
      paths: { "@lib/*": ["lib/*"], "@auth": ["src/auth/index.ts"] },
    };
    expect(resolveTsModule("src/index.ts", "@lib/shared", files, tsconfig)).toBe("lib/shared.ts");
    expect(resolveTsModule("src/index.ts", "@auth", files, tsconfig)).toBe("src/auth/index.ts");
    expect(resolveTsModule("src/index.ts", "src/util", files, tsconfig)).toBe("src/util.js");
    expect(resolveTsModule("src/index.ts", "react", files, tsconfig)).toBeNull();
  });
});

describe("resolvePyModule", () => {
  const imp = (module: string, importedName: string, relativeLevel = 0) => ({
    module,
    importedName,
    localName: importedName,
    relativeLevel,
    line: 1,
  });
  it("resolves absolute and relative imports to modules or packages", () => {
    expect(resolvePyModule("pkg/utils.py", imp("pkg.sub", "thing"), files)).toBe("pkg/sub/thing.py");
    expect(resolvePyModule("pkg/utils.py", imp("pkg.sub.thing", "f"), files)).toBe("pkg/sub/thing.py");
    expect(resolvePyModule("pkg/sub/thing.py", imp("utils", "helper", 2), files)).toBe("pkg/utils.py");
    expect(resolvePyModule("pkg/sub/thing.py", imp("", "thing", 1), files)).toBe("pkg/sub/thing.py");
    expect(resolvePyModule("pkg/utils.py", imp("pkg", "*"), files)).toBe("pkg/__init__.py");
    expect(resolvePyModule("pkg/utils.py", imp("numpy", "*"), files)).toBeNull();
  });
  it("supports src/ layout roots", () => {
    expect(resolvePyModule("src/app/core.py", imp("app.core", "f"), files, ["", "src"])).toBe(
      "src/app/core.py",
    );
  });
});
