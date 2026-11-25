import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { type SymbolKind, symbolIdOf } from "@lanekeeper/protocol";
import { type Node, Query } from "web-tree-sitter";
import type {
  ImportBinding,
  ImportDecl,
  LangId,
  ParsedFile,
  ParsedSymbol,
  RawRef,
  RefKind,
} from "../types.ts";
import {
  endLineOf,
  FORMATTING_PUNCTUATION,
  hashTokens,
  isComment,
  leafTokens,
  lineOf,
  reportParseError,
  SIGNIFICANT_PUNCTUATION,
  squash,
  stringValue,
  type TokenPolicy,
} from "../util.ts";
import { loadLanguage } from "./registry.ts";

/**
 * Tier-2 extraction driven by tree-sitter tags queries (`src/parse/queries/<lang>.scm`): `@definition.<kind>`
 * and `@reference.<kind>` captures with a `@name`, plus `@import` nodes. When several patterns match the same
 * node, the one written first in the query wins.
 */

const DEF_KINDS: Record<string, SymbolKind> = {
  function: "function",
  method: "method",
  class: "class",
  struct: "class",
  interface: "interface",
  trait: "interface",
  protocol: "interface",
  type: "type",
  enum: "enum",
  module: "module",
  namespace: "module",
  package: "module",
  constant: "constant",
};

const REF_KINDS: Record<string, RefKind> = {
  call: "call",
  send: "call",
  class: "new",
  type: "type",
  implementation: "type",
  interface: "type",
};

const CLASS_LIKE = new Set<SymbolKind>(["class", "interface", "enum"]);
const CONTAINERS = new Set<SymbolKind>(["class", "interface", "enum", "module"]);

/** Block-like children that hold a definition's body when the grammar has no `body` field (Kotlin). */
const BODY_TYPES = new Set([
  "function_body",
  "class_body",
  "enum_class_body",
  "block",
  "declaration_list",
  "field_declaration_list",
  "enum_variant_list",
  "protocol_body",
  "body_statement",
  "compound_statement",
  "constructor_body",
  "interface_body",
  "enum_body",
]);

/** Nodes whose first named child is the receiver of the member named by the reference. */
const QUALIFIED_PARENTS = new Set([
  "selector_expression",
  "qualified_type",
  "field_expression",
  "scoped_identifier",
  "scoped_type_identifier",
  "method_invocation",
  "navigation_expression",
  "call",
  "member_access_expression",
  "scoped_call_expression",
  "member_call_expression",
]);

const IDENT_TYPES = new Set([
  "identifier",
  "simple_identifier",
  "type_identifier",
  "constant",
  "name",
  "package_identifier",
]);

const ARG_TYPES = new Set(["argument_list", "arguments", "value_arguments"]);

const MAX_SIGNATURE_TEXT = 200;

/** Rust: a trailing `;` turns the block's value into `()`. Trailing commas are formatting everywhere. */
function policyFor(lang: LangId): TokenPolicy {
  return lang === "rs" ? { ...SIGNIFICANT_PUNCTUATION, dropTrailingCommas: true } : FORMATTING_PUNCTUATION;
}

/** Query files live in `src/parse/queries` during development and `dist/queries` in the built package. */
function queryPath(lang: LangId): string {
  for (const rel of [`../queries/${lang}.scm`, `./queries/${lang}.scm`]) {
    const path = fileURLToPath(new URL(rel, import.meta.url));
    if (existsSync(path)) return path;
  }
  throw new Error(`tags query for ${lang} not found`);
}

const queries = new Map<LangId, Promise<Query | null>>();

/**
 * Compiles (once per language) the tags query. A missing grammar or a broken/missing query file is reported
 * once and the language then extracts nothing (fail open), instead of failing every file.
 */
function queryFor(lang: LangId): Promise<Query | null> {
  let q = queries.get(lang);
  if (!q) {
    q = loadLanguage(lang)
      .then((language) => (language ? new Query(language, readFileSync(queryPath(lang), "utf8")) : null))
      .catch((err: unknown) => {
        reportParseError(`<${lang} tags query>`, err);
        return null;
      });
    queries.set(lang, q);
  }
  return q;
}

/** Parameter node types whose name child is left out of signature hashes (renames don't break callers). */
const PARAM_TYPES = new Set([
  "formal_parameter",
  "spread_parameter",
  "receiver_parameter",
  "parameter_declaration",
  "variadic_parameter_declaration",
  "parameter",
  "class_parameter",
  "simple_parameter",
  "variadic_parameter",
  "property_promotion_parameter",
  "optional_parameter",
  "splat_parameter",
  "hash_splat_parameter",
  "block_parameter",
]);
const NAME_TYPES = new Set([...IDENT_TYPES, "variable_name"]);

/**
 * Ids of parameter-name nodes in a definition header. Swift keeps them: argument labels are part of how a
 * function is called. Ruby keyword parameters keep theirs for the same reason.
 */
const PARAM_QUERY_TYPES = [...PARAM_TYPES, "method_parameters"];

function parameterNameIds(def: Node, lang: LangId, headerEnd: Node["startPosition"]): Set<number> {
  const ids = new Set<number>();
  if (lang === "swift") return ids;
  for (const p of def.descendantsOfType(PARAM_QUERY_TYPES, def.startPosition, headerEnd)) {
    if (!p) continue;
    if (p.type === "method_parameters") {
      for (const c of p.namedChildren) if (c?.type === "identifier") ids.add(c.id);
      continue;
    }
    const named = [...p.childrenForFieldName("name"), ...p.childrenForFieldName("pattern")].filter(
      (n): n is Node => n !== null && NAME_TYPES.has(n.type),
    );
    if (named.length === 0) {
      const first = p.namedChildren.find((c) => c && NAME_TYPES.has(c.type) && c.type !== "type_identifier");
      if (first) named.push(first);
    }
    for (const n of named) ids.add(n.id);
  }
  return ids;
}

interface Def {
  node: Node;
  nameNode: Node;
  kind: SymbolKind;
  pattern: number;
}

interface Ref {
  node: Node;
  nameNode: Node;
  kind: RefKind;
  pattern: number;
}

export async function extractTags(root: Node, out: ParsedFile, lang: LangId): Promise<void> {
  const query = await queryFor(lang);
  if (!query) return;

  const defs = new Map<number, Def>();
  const refs = new Map<number, Ref>();
  const importNodes: Node[] = [];
  for (const match of query.matches(root)) {
    let nameNode: Node | null = null;
    let main: { name: string; node: Node } | null = null;
    for (const c of match.captures) {
      if (c.name === "name") nameNode = c.node;
      else if (c.name === "import" || c.name.startsWith("definition.") || c.name.startsWith("reference."))
        main = c;
    }
    if (!main) continue;
    if (main.name === "import") {
      importNodes.push(main.node);
      continue;
    }
    if (!nameNode) continue;
    const [group, sub = ""] = main.name.split(".", 2) as [string, string?];
    if (group === "definition") {
      const kind = DEF_KINDS[sub];
      const prev = defs.get(main.node.id);
      if (kind && (!prev || match.patternIndex < prev.pattern)) {
        defs.set(main.node.id, { node: main.node, nameNode, kind, pattern: match.patternIndex });
      }
    } else {
      const kind = REF_KINDS[sub];
      const prev = refs.get(nameNode.id);
      if (kind && (!prev || match.patternIndex < prev.pattern)) {
        refs.set(nameNode.id, { node: main.node, nameNode, kind, pattern: match.patternIndex });
      }
    }
  }

  const ordered = [...defs.values()].sort((a, b) => a.node.startIndex - b.node.startIndex);
  // A container's own node is never inside its body, so one set of every definition serves all of them.
  const allDefIds: ReadonlySet<number> = new Set(defs.keys());
  const policy = policyFor(lang);
  const qualified = new Map<number, string>();
  const byName = new Map<string, ParsedSymbol>();
  const overloads = new Map<string, { sig: string[]; body: string[] }>();
  for (const def of ordered) {
    const name = def.nameNode.text;
    const scope = scopeOf(def.node, lang, defs);
    const qualifiedName = [...scope.names, name].join(".");
    qualified.set(def.node.id, qualifiedName);
    let kind = def.kind;
    if (kind === "function" && scope.classLike) kind = "method";
    else if (kind === "method" && scope.names.length === 0) kind = "function";

    const body = bodyOf(def.node, def.kind);
    const sigSkip = parameterNameIds(def.node, lang, body ? body.startPosition : def.node.endPosition);
    if (body) sigSkip.add(body.id);
    const signatureHash = hashTokens(leafTokens(def.node, sigSkip, policy));
    // Members of classes, interfaces and modules are symbols of their own and stay out of the body hash, so
    // editing one method doesn't also mark its class as changed.
    // Only skip nested definitions inside a real body; a bodiless container hashes its own node.
    const bodySkip = body && CONTAINERS.has(def.kind) ? allDefIds : undefined;
    const bodyHash = hashTokens(leafTokens(body ?? def.node, bodySkip, policy));
    const existing = byName.get(qualifiedName);
    if (existing) {
      const group = overloads.get(qualifiedName) ?? {
        sig: [existing.signatureHash],
        body: [existing.bodyHash],
      };
      group.sig.push(signatureHash);
      group.body.push(bodyHash);
      overloads.set(qualifiedName, group);
      existing.range.endLine = Math.max(existing.range.endLine, endLineOf(def.node));
      continue;
    }
    const text = body ? def.node.text.slice(0, body.startIndex - def.node.startIndex) : def.node.text;
    const symbol: ParsedSymbol = {
      id: symbolIdOf(lang, out.path, qualifiedName),
      kind,
      name,
      qualifiedName,
      file: out.path,
      range: { startLine: lineOf(def.node), endLine: endLineOf(def.node) },
      exported: isExported(lang, def, scope.innermostKind),
      signatureHash,
      bodyHash,
      signatureText: squash(text).slice(0, MAX_SIGNATURE_TEXT),
    };
    byName.set(qualifiedName, symbol);
    out.symbols.push(symbol);
  }
  for (const [qualifiedName, group] of overloads) {
    const symbol = byName.get(qualifiedName);
    if (!symbol) continue;
    symbol.signatureHash = hashTokens(group.sig);
    symbol.bodyHash = hashTokens(group.body);
  }

  const defNames = new Set(ordered.map((d) => d.nameNode.id));
  const sortedRefs = [...refs.values()].sort((a, b) => a.nameNode.startIndex - b.nameNode.startIndex);
  for (const r of sortedRefs) {
    if (defNames.has(r.nameNode.id)) continue;
    const ref: RawRef = {
      name: r.nameNode.text,
      kind: r.kind,
      line: lineOf(r.nameNode),
      enclosing: enclosingOf(r.nameNode, qualified),
    };
    const qualifier = qualifierOf(r.nameNode);
    if (qualifier) ref.qualifier = qualifier;
    if (r.kind === "call" || r.kind === "new") {
      const argCount = argCountOf(r.node);
      if (argCount !== null) ref.argCount = argCount;
    }
    out.refs.push(ref);
  }

  importNodes.sort((a, b) => a.startIndex - b.startIndex);
  for (const node of importNodes) out.imports.push(...importsOf(node, lang));
}

interface Scope {
  /** Names of enclosing definitions and scopes, outermost first. */
  names: string[];
  /** Innermost enclosing definition/scope is a class, interface, enum, impl block or extension. */
  classLike: boolean;
  /** Kind of the innermost enclosing definition (scopes count as "class"), null at top level. */
  innermostKind: SymbolKind | null;
}

function scopeOf(node: Node, lang: LangId, defs: ReadonlyMap<number, Def>): Scope {
  const names: string[] = [];
  let innermostKind: SymbolKind | null = null;
  for (let p = node.parent; p; p = p.parent) {
    const def = defs.get(p.id);
    const name = def ? def.nameNode.text : scopeName(p, lang);
    if (name === null) continue;
    names.unshift(name);
    innermostKind ??= def ? def.kind : "class";
  }
  if (lang === "go" && node.type === "method_declaration") {
    const receiver = node.childForFieldName("receiver");
    const type = receiver?.descendantsOfType("type_identifier")[0];
    if (type) {
      names.unshift(type.text);
      innermostKind ??= "class";
    }
  }
  return { names, classLike: innermostKind !== null && CLASS_LIKE.has(innermostKind), innermostKind };
}

/** Name contributed by a non-definition scope: Rust `impl Foo` blocks and Swift `extension Foo`. */
function scopeName(node: Node, lang: LangId): string | null {
  if (lang === "rs" && node.type === "impl_item") return typeName(node.childForFieldName("type"));
  if (lang === "swift" && node.type === "class_declaration") {
    if (node.childForFieldName("declaration_kind")?.text !== "extension") return null;
    return typeName(node.childForFieldName("name"));
  }
  return null;
}

function typeName(node: Node | null): string | null {
  if (!node) return null;
  if (IDENT_TYPES.has(node.type)) return node.text;
  const inner = node.childForFieldName("type") ?? node.childForFieldName("name");
  if (inner) return typeName(inner);
  return node.descendantsOfType("type_identifier")[0]?.text ?? null;
}

function bodyOf(node: Node, kind: SymbolKind): Node | null {
  if (node.type === "type_spec") {
    const type = node.childForFieldName("type");
    return type && (type.type === "struct_type" || type.type === "interface_type") ? type : null;
  }
  if (kind === "constant") return node.childForFieldName("value");
  const body = node.childForFieldName("body");
  if (body) return body;
  for (const child of node.namedChildren) if (child && BODY_TYPES.has(child.type)) return child;
  return null;
}

/** Tokens of the modifier/visibility children of a definition (`private`, `pub`, `public`, …). */
function modifierWords(node: Node): Set<string> {
  const words = new Set<string>();
  for (const child of node.children) {
    if (
      child &&
      (child.type === "modifiers" || child.type === "modifier" || child.type === "visibility_modifier")
    ) {
      for (const t of leafTokens(child)) words.add(t);
    }
  }
  return words;
}

function isExported(lang: LangId, def: Def, parentKind: SymbolKind | null): boolean {
  switch (lang) {
    case "go":
      return /^\p{Lu}/u.test(def.nameNode.text);
    case "rs":
      return rustExported(def.node);
    case "rb":
      return true;
    case "cs": {
      const words = modifierWords(def.node);
      if (words.has("private")) return false;
      if (words.has("public") || words.has("protected") || words.has("internal")) return true;
      // Members of classes and structs default to private; top-level types to internal.
      return parentKind !== "class";
    }
    case "swift": {
      const words = modifierWords(def.node);
      return !words.has("private") && !words.has("fileprivate");
    }
    default:
      return !modifierWords(def.node).has("private");
  }
}

/** `pub` items, plus trait members and trait-impl methods (public wherever the trait is). */
function rustExported(node: Node): boolean {
  if (node.children.some((c) => c?.type === "visibility_modifier")) return true;
  for (let p = node.parent; p; p = p.parent) {
    if (p.type === "trait_item") return true;
    if (p.type === "impl_item") return p.childForFieldName("trait") !== null;
    if (p.type === "function_item" || p.type === "mod_item") return false;
  }
  return false;
}

function enclosingOf(node: Node, qualified: ReadonlyMap<number, string>): string | null {
  for (let p = node.parent; p; p = p.parent) {
    const name = qualified.get(p.id);
    if (name !== undefined) return name;
  }
  return null;
}

/** Receiver written as a simple identifier, e.g. "fmt" for `fmt.Println(x)`. */
function qualifierOf(nameNode: Node): string | undefined {
  let parent = nameNode.parent;
  if (parent?.type === "navigation_suffix") parent = parent.parent;
  if (!parent || !QUALIFIED_PARENTS.has(parent.type)) return undefined;
  const head = parent.namedChild(0);
  if (!head || head.id === nameNode.id || !IDENT_TYPES.has(head.type)) return undefined;
  return head.text;
}

function argCountOf(node: Node): number | null {
  let args = node.childForFieldName("arguments");
  if (!args) {
    for (const child of node.namedChildren) {
      if (!child) continue;
      if (ARG_TYPES.has(child.type)) {
        args = child;
        break;
      }
      if (child.type === "call_suffix") {
        args = child.namedChildren.find((c) => c?.type === "value_arguments") ?? null;
        break;
      }
    }
  }
  if (!args) return null;
  return args.namedChildren.filter((c) => c && !isComment(c.type)).length;
}

const WILDCARD: ImportBinding = { imported: "*", local: "*" };

function importsOf(node: Node, lang: LangId): ImportDecl[] {
  const line = lineOf(node);
  switch (lang) {
    case "go":
      return goImport(node, line);
    case "java":
    case "kt":
      return dottedImport(node, line);
    case "rs":
      return rustImport(node, line);
    case "cs":
      return csharpImport(node, line);
    case "php":
      return phpImport(node, line);
    case "rb":
      return rubyImport(node, line);
    case "swift": {
      const target = node.namedChildren.find((c) => c?.type === "identifier");
      return target ? [{ source: compact(target.text), names: [WILDCARD], line }] : [];
    }
    default:
      return [];
  }
}

function compact(text: string): string {
  return text.replace(/\s+/g, "");
}

/** `import "x/y"` / `import alias "x/y"`: a namespace import bound to the alias or package name. */
function goImport(node: Node, line: number): ImportDecl[] {
  const path = node.childForFieldName("path");
  if (!path) return [];
  const source = path.type === "raw_string_literal" ? path.text.slice(1, -1) : stringValue(path);
  if (!source) return [];
  const segments = source.split("/");
  let last = segments.pop() ?? source;
  if (/^v\d+$/.test(last) && segments.length > 0) last = segments.pop() ?? last;
  const local = node.childForFieldName("name")?.text ?? last;
  return [{ source, names: [{ imported: "*", local }], line }];
}

/** Java and Kotlin `import a.b.C [as D]`, `import a.b.*`, `import static a.b.C.m`. */
function dottedImport(node: Node, line: number): ImportDecl[] {
  const target = node.namedChildren.find(
    (c) => c?.type === "scoped_identifier" || c?.type === "qualified_identifier" || c?.type === "identifier",
  );
  if (!target) return [];
  const full = compact(target.text);
  const children = node.children;
  if (children.some((c) => c?.type === "asterisk" || c?.type === "*")) {
    return [{ source: full, names: [WILDCARD], line }];
  }
  const asIndex = children.findIndex((c) => c?.type === "as");
  const alias = asIndex >= 0 ? children.slice(asIndex + 1).find((c) => c?.isNamed)?.text : undefined;
  const dot = full.lastIndexOf(".");
  const imported = full.slice(dot + 1);
  return [
    { source: dot < 0 ? full : full.slice(0, dot), names: [{ imported, local: alias ?? imported }], line },
  ];
}

/** Splits `a::b::C` into ("a::b", "C"); a single segment imports the crate/module itself. */
function rustSplit(path: string): [string, string] {
  const i = path.lastIndexOf("::");
  return i < 0 ? [path, "*"] : [path.slice(0, i), path.slice(i + 2)];
}

function rustImport(node: Node, line: number): ImportDecl[] {
  const bySource = new Map<string, ImportBinding[]>();
  const add = (source: string, binding: ImportBinding): void => {
    const names = bySource.get(source) ?? [];
    names.push(binding);
    bySource.set(source, names);
  };
  const join = (prefix: string, path: string): string => (prefix ? `${prefix}::${path}` : path);
  const visit = (n: Node, prefix: string): void => {
    switch (n.type) {
      case "use_as_clause": {
        const path = n.childForFieldName("path");
        const alias = n.childForFieldName("alias");
        if (!path) return;
        const [source, imported] = rustSplit(join(prefix, compact(path.text)));
        add(source, { imported, local: alias?.text ?? imported });
        return;
      }
      case "use_wildcard": {
        const path = n.namedChildren.find((c) => c !== null);
        add(path ? join(prefix, compact(path.text)) : prefix, WILDCARD);
        return;
      }
      case "scoped_use_list": {
        const path = n.childForFieldName("path");
        const list = n.childForFieldName("list");
        const next = path ? join(prefix, compact(path.text)) : prefix;
        if (list) visit(list, next);
        return;
      }
      case "use_list":
        for (const c of n.namedChildren) if (c && !isComment(c.type)) visit(c, prefix);
        return;
      case "self":
        add(prefix, { imported: "*", local: prefix.split("::").pop() ?? prefix });
        return;
      default: {
        const [source, imported] = rustSplit(join(prefix, compact(n.text)));
        add(
          source,
          imported === "*"
            ? { imported, local: source.split("::").pop() ?? source }
            : { imported, local: imported },
        );
      }
    }
  };
  const arg = node.childForFieldName("argument");
  if (arg) visit(arg, "");
  return [...bySource].map(([source, names]) => ({ source, names, line }));
}

/** `using X.Y;` / `using static X.Y;` bring a namespace into scope; `using A = X.Y;` binds an alias. */
function csharpImport(node: Node, line: number): ImportDecl[] {
  const alias = node.childForFieldName("name");
  const targets = node.namedChildren.filter((c) => c && c.id !== alias?.id && !isComment(c.type));
  const target = targets[targets.length - 1];
  if (!target) return [];
  return [{ source: compact(target.text), names: [{ imported: "*", local: alias?.text ?? "*" }], line }];
}

/** `use A\B\C [as D];` and grouped `use A\B\{C, D as E};`, one decl per namespace. */
function phpImport(node: Node, line: number): ImportDecl[] {
  const prefix = node.namedChildren.find((c) => c?.type === "namespace_name")?.text ?? "";
  const group =
    node.childForFieldName("body") ?? node.namedChildren.find((c) => c?.type === "namespace_use_group");
  const clauses = (group ?? node).namedChildren.filter((c) => c?.type === "namespace_use_clause");
  const bySource = new Map<string, ImportBinding[]>();
  for (const clause of clauses) {
    if (!clause) continue;
    const alias = clause.childForFieldName("alias");
    const target = clause.namedChildren.find(
      (c) => c && c.id !== alias?.id && (c.type === "qualified_name" || c.type === "name"),
    );
    if (!target) continue;
    const full = compact(prefix ? `${prefix}\\${target.text}` : target.text).replace(/^\\/, "");
    const slash = full.lastIndexOf("\\");
    const source = slash < 0 ? "" : full.slice(0, slash);
    const imported = full.slice(slash + 1);
    const names = bySource.get(source) ?? [];
    names.push({ imported, local: alias?.text ?? imported });
    bySource.set(source, names);
  }
  return [...bySource].map(([source, names]) => ({ source, names, line }));
}

/** `require "x"` as written; `require_relative "x"` becomes "./x" so it reads as a relative path. */
function rubyImport(node: Node, line: number): ImportDecl[] {
  const value = stringValue(node.childForFieldName("arguments")?.namedChild(0));
  if (!value) return [];
  const relative = node.childForFieldName("method")?.text === "require_relative" && !value.startsWith(".");
  return [{ source: relative ? `./${value}` : value, names: [WILDCARD], line }];
}
