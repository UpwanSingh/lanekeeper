import type { SymbolKind } from "@lanekeeper/protocol";
import { symbolIdOf } from "@lanekeeper/protocol";
import { describe, expect, it } from "vitest";
import { type ImportBinding, type ParsedFile, parseFile, type RefKind } from "../src/parse/index.ts";

type Edit = [from: string, to: string];

interface Tier2Case {
  lang: string;
  path: string;
  src: string;
  /** [qualifiedName, kind, exported] */
  symbols: [string, SymbolKind, boolean][];
  /** Symbol whose hashes the edit checks look at. */
  target: string;
  /** Whitespace/comment-only edits: no hash may change. */
  reformat: Edit[];
  /** Changes a parameter of `target`. */
  paramChange: Edit;
  /** Changes the body of `target` only. */
  bodyChange: Edit;
  /** [name, kind, enclosing, extra] */
  refs: [string, RefKind, string | null, { qualifier?: string; argCount?: number }?][];
  imports: { source: string; names: ImportBinding[] }[];
}

function apply(src: string, edits: Edit[]): string {
  let out = src;
  for (const [from, to] of edits) {
    expect(out.includes(from), `edit target not found: ${from}`).toBe(true);
    out = out.replace(from, to);
  }
  return out;
}

function symbol(file: ParsedFile, qualifiedName: string) {
  const s = file.symbols.find((x) => x.qualifiedName === qualifiedName);
  expect(
    s,
    `symbol ${qualifiedName} in ${file.symbols.map((x) => x.qualifiedName).join(", ")}`,
  ).toBeDefined();
  return s!;
}

const CASES: Tier2Case[] = [
  {
    lang: "go",
    path: "auth/service.go",
    src: `package auth

import (
	"fmt"
	db "example.com/app/db"
)

type Store interface {
	Get(key string) (string, error)
}

type AuthService struct {
	repo *db.Repo
}

func (s *AuthService) Login(user string, pass string) bool {
	ok := CheckPassword(user, pass)
	fmt.Println(ok)
	return ok
}

func NewAuthService(r *db.Repo) *AuthService { return &AuthService{repo: r} }

func helper() int { return 1 }

const MaxTries = 3

type ID = string
`,
    symbols: [
      ["Store", "interface", true],
      ["Store.Get", "method", true],
      ["AuthService", "class", true],
      ["AuthService.Login", "method", true],
      ["NewAuthService", "function", true],
      ["helper", "function", false],
      ["MaxTries", "constant", true],
      ["ID", "type", true],
    ],
    target: "AuthService.Login",
    reformat: [
      ["ok := CheckPassword(user, pass)", "ok := CheckPassword(  user,\n\t\tpass) // verify"],
      ["Login(user string, pass string)", "Login(user string,   pass string)"],
    ],
    paramChange: ["Login(user string, pass string)", "Login(user string, pass []byte)"],
    bodyChange: ["fmt.Println(ok)", "fmt.Println(!ok)"],
    refs: [
      ["CheckPassword", "call", "AuthService.Login", { argCount: 2 }],
      ["Println", "call", "AuthService.Login", { qualifier: "fmt", argCount: 1 }],
      ["Repo", "type", "AuthService", { qualifier: "db" }],
      ["AuthService", "new", "NewAuthService"],
    ],
    imports: [
      { source: "fmt", names: [{ imported: "*", local: "fmt" }] },
      { source: "example.com/app/db", names: [{ imported: "*", local: "db" }] },
    ],
  },
  {
    lang: "rs",
    path: "src/auth.rs",
    src: `use std::collections::HashMap;
use crate::db::{Repo, Conn as C};
use super::util::*;

pub trait Store {
    fn get(&self, key: &str) -> Option<String>;
}

pub struct AuthService {
    repo: Repo,
}

impl AuthService {
    pub fn login(&self, user: &str, pass: &str) -> bool {
        let ok = check_password(user, pass);
        self.repo.touch(user);
        ok
    }

    fn secret(&self) -> u32 { 42 }
}

impl Store for AuthService {
    fn get(&self, key: &str) -> Option<String> { HashMap::new().get(key).cloned() }
}

pub enum Role { Admin, User }

pub const MAX: u32 = 3;

fn check_password(user: &str, pass: &str) -> bool {
    !user.is_empty() && pass.len() > 3
}
`,
    symbols: [
      ["Store", "interface", true],
      ["Store.get", "method", true],
      ["AuthService", "class", true],
      ["AuthService.login", "method", true],
      ["AuthService.secret", "method", false],
      ["AuthService.get", "method", true],
      ["Role", "enum", true],
      ["MAX", "constant", true],
      ["check_password", "function", false],
    ],
    target: "AuthService.login",
    reformat: [
      [
        "let ok = check_password(user, pass);",
        "// verify first\n        let ok = check_password(\n            user, pass\n        );",
      ],
      ["login(&self, user: &str, pass: &str)", "login(&self,  user: &str,  pass: &str)"],
    ],
    paramChange: ["login(&self, user: &str, pass: &str)", "login(&self, user: &str, pass: String)"],
    bodyChange: ["self.repo.touch(user);", "self.repo.touch(pass);"],
    refs: [
      ["check_password", "call", "AuthService.login", { argCount: 2 }],
      ["touch", "call", "AuthService.login", { argCount: 1 }],
      ["new", "call", "AuthService.get", { qualifier: "HashMap", argCount: 0 }],
      ["Store", "type", null],
    ],
    imports: [
      { source: "std::collections", names: [{ imported: "HashMap", local: "HashMap" }] },
      {
        source: "crate::db",
        names: [
          { imported: "Repo", local: "Repo" },
          { imported: "Conn", local: "C" },
        ],
      },
      { source: "super::util", names: [{ imported: "*", local: "*" }] },
    ],
  },
  {
    lang: "java",
    path: "src/main/java/com/example/auth/AuthService.java",
    src: `package com.example.auth;

import com.example.db.UserRepo;
import java.util.*;
import static com.example.util.Hash.sha;

interface Store {
    String get(String key);
}

public class AuthService implements Store {
    private final UserRepo repo;

    public AuthService(UserRepo repo) { this.repo = repo; }

    @Override
    public String get(String key) { return repo.find(key); }

    public boolean login(String user, String pass) {
        boolean ok = Util.checkPassword(user, pass);
        return ok;
    }

    void pkg() { new StringBuilder(); }

    private int secret() { return 42; }

    enum Role { ADMIN, USER }
}
`,
    symbols: [
      ["Store", "interface", true],
      ["Store.get", "method", true],
      ["AuthService", "class", true],
      ["AuthService.AuthService", "method", true],
      ["AuthService.get", "method", true],
      ["AuthService.login", "method", true],
      ["AuthService.pkg", "method", true],
      ["AuthService.secret", "method", false],
      ["AuthService.Role", "enum", true],
    ],
    target: "AuthService.login",
    reformat: [
      [
        "boolean ok = Util.checkPassword(user, pass);",
        "/* verify */ boolean ok =\n            Util.checkPassword(user,pass);",
      ],
      ["login(String user, String pass)", "login(String user,\n                         String pass)"],
    ],
    paramChange: ["login(String user, String pass)", "login(String user, char[] pass)"],
    bodyChange: ["return ok;", "return !ok;"],
    refs: [
      ["checkPassword", "call", "AuthService.login", { qualifier: "Util", argCount: 2 }],
      ["find", "call", "AuthService.get", { qualifier: "repo", argCount: 1 }],
      ["StringBuilder", "new", "AuthService.pkg", { argCount: 0 }],
      ["Store", "type", "AuthService"],
    ],
    imports: [
      { source: "com.example.db", names: [{ imported: "UserRepo", local: "UserRepo" }] },
      { source: "java.util", names: [{ imported: "*", local: "*" }] },
      { source: "com.example.util.Hash", names: [{ imported: "sha", local: "sha" }] },
    ],
  },
  {
    lang: "kt",
    path: "src/main/kotlin/auth/AuthService.kt",
    src: `package com.example.auth

import com.example.db.UserRepo
import com.example.util.hash as h
import kotlinx.coroutines.*

interface Store {
    fun get(key: String): String?
}

class AuthService(private val repo: UserRepo) : Store {
    override fun get(key: String): String? = repo.find(key)

    fun login(user: String, pass: String): Boolean {
        val ok = checkPassword(user, h(pass))
        return ok
    }

    private fun secret() = 42

    companion object {
        const val MAX = 3
        fun create(): AuthService = AuthService(UserRepo())
    }
}

object Registry {
    fun register(name: String) {}
}

enum class Role { ADMIN, USER }

typealias Name = String

fun checkPassword(user: String, pass: String): Boolean {
    return user.isNotEmpty() && pass.length > 3
}

private fun hidden() {}
`,
    symbols: [
      ["Store", "interface", true],
      ["Store.get", "method", true],
      ["AuthService", "class", true],
      ["AuthService.get", "method", true],
      ["AuthService.login", "method", true],
      ["AuthService.secret", "method", false],
      ["AuthService.MAX", "constant", true],
      ["AuthService.create", "method", true],
      ["Registry", "class", true],
      ["Registry.register", "method", true],
      ["Role", "enum", true],
      ["Name", "type", true],
      ["checkPassword", "function", true],
      ["hidden", "function", false],
    ],
    target: "AuthService.login",
    reformat: [
      [
        "val ok = checkPassword(user, h(pass))",
        "// verify\n        val ok = checkPassword(\n            user,\n            h(pass)\n        )",
      ],
      ["login(user: String, pass: String)", "login(user: String,  pass: String)"],
    ],
    paramChange: ["login(user: String, pass: String)", "login(user: String, pass: CharArray)"],
    bodyChange: ["return ok", "return !ok"],
    refs: [
      ["checkPassword", "call", "AuthService.login", { argCount: 2 }],
      ["h", "call", "AuthService.login", { argCount: 1 }],
      ["find", "call", "AuthService.get", { qualifier: "repo", argCount: 1 }],
      ["UserRepo", "call", "AuthService.create", { argCount: 0 }],
      ["Store", "type", "AuthService"],
    ],
    imports: [
      { source: "com.example.db", names: [{ imported: "UserRepo", local: "UserRepo" }] },
      { source: "com.example.util", names: [{ imported: "hash", local: "h" }] },
      { source: "kotlinx.coroutines", names: [{ imported: "*", local: "*" }] },
    ],
  },
  {
    lang: "swift",
    path: "Sources/Auth/AuthService.swift",
    src: `import Foundation

protocol Store {
    func get(_ key: String) -> String?
}

class AuthService: Store {
    private let repo: UserRepo

    init(repo: UserRepo) { self.repo = repo }

    func get(_ key: String) -> String? { return repo.find(key) }

    public func login(user: String, pass: String) -> Bool {
        let ok = checkPassword(user, pass)
        return ok
    }

    private func secret() -> Int { 42 }
}

struct Point { var x: Int }

enum Role { case admin, user }

extension AuthService {
    func logout() {}
}

typealias Name = String

func checkPassword(_ user: String, _ pass: String) -> Bool {
    return !user.isEmpty && pass.count > 3
}
`,
    symbols: [
      ["Store", "interface", true],
      ["Store.get", "method", true],
      ["AuthService", "class", true],
      ["AuthService.init", "method", true],
      ["AuthService.get", "method", true],
      ["AuthService.login", "method", true],
      ["AuthService.secret", "method", false],
      ["AuthService.logout", "method", true],
      ["Point", "class", true],
      ["Role", "enum", true],
      ["Name", "type", true],
      ["checkPassword", "function", true],
    ],
    target: "AuthService.login",
    reformat: [
      [
        "let ok = checkPassword(user, pass)",
        "// verify\n        let ok = checkPassword(\n            user,  pass)",
      ],
      ["login(user: String, pass: String)", "login(user: String,   pass: String)"],
    ],
    paramChange: ["login(user: String, pass: String)", "login(user: String, pass: [UInt8])"],
    bodyChange: ["return ok\n", "return !ok\n"],
    refs: [
      ["checkPassword", "call", "AuthService.login", { argCount: 2 }],
      ["find", "call", "AuthService.get", { qualifier: "repo", argCount: 1 }],
      ["Store", "type", "AuthService"],
    ],
    imports: [{ source: "Foundation", names: [{ imported: "*", local: "*" }] }],
  },
  {
    lang: "rb",
    path: "lib/auth/auth_service.rb",
    src: `require "json"
require_relative "db/repo"

module Auth
  class AuthService < Base
    def initialize(repo)
      @repo = repo
    end

    def login(user, pass)
      ok = check_password(user, pass)
      Repo.new(user)
      ok
    end

    def self.build
      new(nil)
    end
  end
end

def check_password(user, pass)
  !user.empty? && pass.length > 3
end
`,
    symbols: [
      ["Auth", "module", true],
      ["Auth.AuthService", "class", true],
      ["Auth.AuthService.initialize", "method", true],
      ["Auth.AuthService.login", "method", true],
      ["Auth.AuthService.build", "method", true],
      ["check_password", "function", true],
    ],
    target: "Auth.AuthService.login",
    reformat: [
      ["ok = check_password(user, pass)", "# verify\n      ok = check_password(user,\n        pass)"],
      ["def login(user, pass)", "def login(user,  pass)"],
    ],
    paramChange: ["def login(user, pass)", "def login(user, pass, otp)"],
    bodyChange: ["Repo.new(user)", "Repo.new(pass)"],
    refs: [
      ["check_password", "call", "Auth.AuthService.login", { argCount: 2 }],
      ["Repo", "new", "Auth.AuthService.login", { argCount: 1 }],
      ["Base", "type", "Auth.AuthService"],
    ],
    imports: [
      { source: "json", names: [{ imported: "*", local: "*" }] },
      { source: "./db/repo", names: [{ imported: "*", local: "*" }] },
    ],
  },
  {
    lang: "cs",
    path: "src/Services/AuthService.cs",
    src: `using System;
using App.Data;
using Json = System.Text.Json;

namespace App.Services
{
    public interface IStore
    {
        string Get(string key);
    }

    public class AuthService : IStore
    {
        private readonly Repo _repo;

        public AuthService(Repo repo) { _repo = repo; }

        public string Get(string key) => _repo.Find(key);

        public bool Login(string user, string pass)
        {
            var ok = Util.CheckPassword(user, pass);
            var r = new Repo();
            return ok;
        }

        int Secret() { return 42; }
    }

    public enum Role { Admin, User }

    public struct Point { public int X; }
}
`,
    symbols: [
      ["IStore", "interface", true],
      ["IStore.Get", "method", true],
      ["AuthService", "class", true],
      ["AuthService.AuthService", "method", true],
      ["AuthService.Get", "method", true],
      ["AuthService.Login", "method", true],
      ["AuthService.Secret", "method", false],
      ["Role", "enum", true],
      ["Point", "class", true],
    ],
    target: "AuthService.Login",
    reformat: [
      [
        "var ok = Util.CheckPassword(user, pass);",
        "// verify\n            var ok = Util.CheckPassword(\n                user, pass);",
      ],
      ["Login(string user, string pass)", "Login(string user,  string pass)"],
    ],
    paramChange: ["Login(string user, string pass)", "Login(string user, byte[] pass)"],
    bodyChange: ["return ok;", "return !ok;"],
    refs: [
      ["CheckPassword", "call", "AuthService.Login", { qualifier: "Util", argCount: 2 }],
      ["Find", "call", "AuthService.Get", { qualifier: "_repo", argCount: 1 }],
      ["Repo", "new", "AuthService.Login", { argCount: 0 }],
      ["IStore", "type", "AuthService"],
    ],
    imports: [
      { source: "System", names: [{ imported: "*", local: "*" }] },
      { source: "App.Data", names: [{ imported: "*", local: "*" }] },
      { source: "System.Text.Json", names: [{ imported: "*", local: "Json" }] },
    ],
  },
  {
    lang: "php",
    path: "src/Services/AuthService.php",
    src: `<?php
namespace App\\Services;

use App\\Data\\Repo;
use App\\Util\\{Hash, Crypt as C};

interface Store {
    public function get(string $key): ?string;
}

trait Loggable { public function log($m) {} }

class AuthService implements Store {
    private Repo $repo;
    const MAX = 3;

    public function __construct(Repo $repo) { $this->repo = $repo; }

    public function get(string $key): ?string { return $this->repo->find($key); }

    public function login(string $user, string $pass): bool {
        $ok = check_password($user, $pass);
        $r = new Repo();
        Util::hash($pass);
        return $ok;
    }

    private function secret() { return 42; }
}

function check_password($user, $pass) {
    return strlen($pass) > 3;
}
`,
    symbols: [
      ["Store", "interface", true],
      ["Store.get", "method", true],
      ["Loggable", "interface", true],
      ["Loggable.log", "method", true],
      ["AuthService", "class", true],
      ["AuthService.MAX", "constant", true],
      ["AuthService.__construct", "method", true],
      ["AuthService.get", "method", true],
      ["AuthService.login", "method", true],
      ["AuthService.secret", "method", false],
      ["check_password", "function", true],
    ],
    target: "AuthService.login",
    reformat: [
      [
        "$ok = check_password($user, $pass);",
        "// verify\n        $ok = check_password(\n            $user, $pass);",
      ],
      ["login(string $user, string $pass)", "login(string $user,  string $pass)"],
    ],
    paramChange: ["login(string $user, string $pass)", "login(string $user, ?string $pass)"],
    bodyChange: ["return $ok;", "return !$ok;"],
    refs: [
      ["check_password", "call", "AuthService.login", { argCount: 2 }],
      ["Repo", "new", "AuthService.login", { argCount: 0 }],
      ["hash", "call", "AuthService.login", { qualifier: "Util", argCount: 1 }],
      ["find", "call", "AuthService.get", { argCount: 1 }],
      ["Store", "type", "AuthService"],
    ],
    imports: [
      { source: "App\\Data", names: [{ imported: "Repo", local: "Repo" }] },
      {
        source: "App\\Util",
        names: [
          { imported: "Hash", local: "Hash" },
          { imported: "Crypt", local: "C" },
        ],
      },
    ],
  },
];

describe.each(CASES)("tier 2: $lang", (c) => {
  it("extracts symbols with ids, kinds and exported flags", async () => {
    const file = await parseFile(c.path, c.src);
    expect(file.lang).toBe(c.lang);
    expect(file.tier).toBe(2);
    for (const [qn, kind, exported] of c.symbols) {
      const s = symbol(file, qn);
      expect(s.id).toBe(symbolIdOf(c.lang, c.path, qn));
      expect({ qn, kind: s.kind, exported: s.exported }).toEqual({ qn, kind, exported });
      expect(s.file).toBe(c.path);
      expect(s.range.startLine).toBeGreaterThanOrEqual(1);
      expect(s.range.endLine).toBeGreaterThanOrEqual(s.range.startLine);
      expect(s.signatureText?.length ?? 0).toBeLessThanOrEqual(200);
    }
    expect(new Set(file.symbols.map((s) => s.qualifiedName)).size).toBe(file.symbols.length);
  });

  it("gives the target symbol a 1-based range and a signature without its body", async () => {
    const file = await parseFile(c.path, c.src);
    const s = symbol(file, c.target);
    const name = c.target.split(".").pop()!;
    const line = c.src.split("\n").findIndex((l) => new RegExp(`\\b${name}\\b`).test(l) && /\(/.test(l)) + 1;
    expect(s.range.startLine).toBeLessThanOrEqual(line);
    expect(s.signatureText).toContain(name);
    expect(s.signatureText).not.toMatch(/\bok\b/);
  });

  it("keeps hashes stable across reformatting and comments", async () => {
    const before = await parseFile(c.path, c.src);
    const after = await parseFile(c.path, apply(c.src, c.reformat));
    for (const s of before.symbols) {
      const t = symbol(after, s.qualifiedName);
      expect({ qn: s.qualifiedName, sig: t.signatureHash, body: t.bodyHash }).toEqual({
        qn: s.qualifiedName,
        sig: s.signatureHash,
        body: s.bodyHash,
      });
    }
  });

  it("changes signatureHash (not bodyHash) when a parameter changes", async () => {
    const before = symbol(await parseFile(c.path, c.src), c.target);
    const after = symbol(await parseFile(c.path, apply(c.src, [c.paramChange])), c.target);
    expect(after.signatureHash).not.toBe(before.signatureHash);
    expect(after.bodyHash).toBe(before.bodyHash);
  });

  it("changes bodyHash (not signatureHash) when only the body changes", async () => {
    const before = symbol(await parseFile(c.path, c.src), c.target);
    const after = symbol(await parseFile(c.path, apply(c.src, [c.bodyChange])), c.target);
    expect(after.bodyHash).not.toBe(before.bodyHash);
    expect(after.signatureHash).toBe(before.signatureHash);
  });

  it("finds references with their enclosing symbol", async () => {
    const file = await parseFile(c.path, c.src);
    for (const [name, kind, enclosing, extra] of c.refs) {
      const hit = file.refs.find((r) => r.name === name && r.kind === kind && r.enclosing === enclosing);
      expect(hit, `${kind} ref ${name} in ${enclosing}: ${JSON.stringify(file.refs)}`).toBeDefined();
      if (extra?.qualifier !== undefined) expect(hit?.qualifier).toBe(extra.qualifier);
      if (extra?.argCount !== undefined) expect(hit?.argCount).toBe(extra.argCount);
      expect(hit!.line).toBeGreaterThanOrEqual(1);
    }
  });

  it("extracts imports", async () => {
    const file = await parseFile(c.path, c.src);
    for (const imp of c.imports) {
      const hit = file.imports.find(
        (i) => i.source === imp.source && JSON.stringify(i.names) === JSON.stringify(imp.names),
      );
      expect(hit, `${imp.source} in ${JSON.stringify(file.imports)}`).toBeDefined();
      expect(hit!.line).toBeGreaterThanOrEqual(1);
    }
  });

  it("does not throw on broken syntax", async () => {
    const broken = `${c.src.slice(0, Math.floor(c.src.length / 2))} ) } ]] (( class def fn func {{`;
    const file = await parseFile(c.path, broken);
    expect(file.lang).toBe(c.lang);
    expect(Array.isArray(file.symbols)).toBe(true);
  });
});

describe("tier 2: overloads", () => {
  const path = "src/Calc.java";
  const src = `public class Calc {
    public int add(int a, int b) { return a + b; }
    public double add(double a, double b) { return a + b; }
}
`;

  it("merges overloads into one symbol whose signature covers every overload", async () => {
    const file = await parseFile(path, src);
    const adds = file.symbols.filter((s) => s.qualifiedName === "Calc.add");
    expect(adds).toHaveLength(1);
    const changed = await parseFile(path, src.replace("double a, double b", "double a, float b"));
    expect(symbol(changed, "Calc.add").signatureHash).not.toBe(adds[0]!.signatureHash);
    const body = await parseFile(path, src.replace("{ return a + b; }\n}", "{ return a - b; }\n}"));
    expect(symbol(body, "Calc.add").signatureHash).toBe(adds[0]!.signatureHash);
    expect(symbol(body, "Calc.add").bodyHash).not.toBe(adds[0]!.bodyHash);
  });
});

describe("tier-2 precision regressions", () => {
  async function find(path: string, code: string, qualifiedName: string) {
    const p = await parseFile(path, code);
    const s = p.symbols.find((x) => x.qualifiedName === qualifiedName);
    if (!s) throw new Error(`no ${qualifiedName} in ${p.symbols.map((x) => x.qualifiedName).join(", ")}`);
    return s;
  }

  it("ignores parameter and receiver names in signatures", async () => {
    const a = await find("A.java", "class A { void f(int a) { g(a); } }", "A.f");
    const b = await find("A.java", "class A { void f(int b) { g(b); } }", "A.f");
    const c = await find("A.java", "class A { void f(long a) { g(a); } }", "A.f");
    expect(b.signatureHash).toBe(a.signatureHash);
    expect(c.signatureHash).not.toBe(a.signatureHash);
    const g1 = await find("s.go", "package s\nfunc (s *Svc) Run(n int) error { return nil }\n", "Svc.Run");
    const g2 = await find(
      "s.go",
      "package s\nfunc (svc *Svc) Run(count int) error { return nil }\n",
      "Svc.Run",
    );
    expect(g2.signatureHash).toBe(g1.signatureHash);
  });

  it("keeps Swift argument labels in signatures", async () => {
    const a = await find("a.swift", "func greet(person: String) -> String { return person }\n", "greet");
    const b = await find("a.swift", "func greet(name: String) -> String { return name }\n", "greet");
    expect(b.signatureHash).not.toBe(a.signatureHash);
  });

  it("keeps class body hashes stable when only a method body changes", async () => {
    const a = await find("A.java", "class A { int x = 1; void f() { g(1); } }", "A");
    const b = await find("A.java", "class A { int x = 1; void f() { g(2); } }", "A");
    expect(b.bodyHash).toBe(a.bodyHash);
  });

  it("treats a Rust trailing semicolon as meaningful", async () => {
    const a = await find("a.rs", "fn f() -> i32 { 1 }\n", "f");
    const b = await find("a.rs", "fn f() -> i32 { 1; }\n", "f");
    expect(b.bodyHash).not.toBe(a.bodyHash);
  });
});

describe("bodiless containers", () => {
  it("still hashes a container definition that has no body node", async () => {
    const a = (await parseFile("t.go", "package t\ntype ID string\n")).symbols.find((s) => s.name === "ID")!;
    const b = (await parseFile("t.go", "package t\ntype ID int\n")).symbols.find((s) => s.name === "ID")!;
    expect(a.signatureHash !== b.signatureHash || a.bodyHash !== b.bodyHash).toBe(true);
  });
});
