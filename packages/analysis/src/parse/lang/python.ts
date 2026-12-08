// Python extraction (Tier 1). Parameter names are part of the signature because callers may pass them as
// keyword arguments; docstrings are excluded from body hashes because they don't change behaviour.

import type { SymbolKind } from "@lanekeeper/protocol";
import { symbolIdOf } from "@lanekeeper/protocol";
import type { Node } from "web-tree-sitter";
import type { Arity, ImportDecl, ParsedFile, ParsedSymbol, RawRef } from "../types.ts";
import {
  endLineOf,
  HTTP_METHODS,
  hashTokens,
  leafTokens,
  lineOf,
  normalizedText,
  squash,
  stringValue,
  type TokenPolicy,
} from "../util.ts";

/** Decorators that change how a function is called, so they belong to its signature. */
const CALL_SEMANTICS_DECORATORS =
  /^(property|staticmethod|classmethod|cached_property|functools\.cached_property|[\w.]+\.(setter|getter|deleter))$/;
const UPPER_CASE = /^[A-Z][A-Z0-9_]*$/;
/** `(1,)` is a tuple, so trailing commas are significant; `;` only separates statements. */
const PY: TokenPolicy = { dropSemicolons: true, dropTrailingCommas: false };

function pyText(node: Node | null | undefined): string {
  return normalizedText(node, undefined, PY);
}

interface Ctx {
  out: ParsedFile;
  /** By qualified name; re-setting moves a redefinition to the end, matching runtime "last one wins". */
  symbols: Map<string, ParsedSymbol>;
  declNodes: Map<number, string>;
  importLocals: Set<string>;
  all: Set<string> | null;
}

export function extractPython(root: Node, out: ParsedFile): void {
  const ctx: Ctx = {
    out,
    symbols: new Map(),
    declNodes: new Map(),
    importLocals: new Set(),
    all: findAll(root),
  };
  for (const stmt of root.namedChildren) if (stmt) declareStatement(ctx, stmt);
  out.symbols.push(...ctx.symbols.values());
  collectRefs(ctx, root);
}

function findAll(root: Node): Set<string> | null {
  for (const stmt of root.namedChildren) {
    const assign = stmt?.type === "expression_statement" ? stmt.namedChild(0) : null;
    if (assign?.type !== "assignment" || assign.childForFieldName("left")?.text !== "__all__") continue;
    const right = assign.childForFieldName("right");
    if (right?.type !== "list" && right?.type !== "tuple") return null;
    const names = new Set<string>();
    for (const el of right.namedChildren) {
      const v = stringValue(el);
      if (v !== null) names.add(v);
    }
    return names;
  }
  return null;
}

function isPublicName(name: string): boolean {
  return !name.startsWith("_") || (name.startsWith("__") && name.endsWith("__"));
}

function moduleExported(ctx: Ctx, name: string): boolean {
  return ctx.all ? ctx.all.has(name) : !name.startsWith("_");
}

function declareStatement(ctx: Ctx, node: Node): void {
  switch (node.type) {
    case "import_statement":
    case "import_from_statement":
      declareImport(ctx, node);
      return;
    case "function_definition":
    case "class_definition":
    case "decorated_definition":
      declareDefinition(ctx, node, "", false);
      return;
    case "type_alias_statement": {
      const name = node.childForFieldName("left")?.text;
      const value = node.childForFieldName("right");
      if (name)
        addSymbol(
          ctx,
          node,
          name,
          "",
          "type",
          moduleExported(ctx, name),
          [pyText(value)],
          value,
          `type ${name}`,
        );
      return;
    }
    case "expression_statement": {
      const assign = node.namedChild(0);
      if (assign?.type === "assignment") declareAssignment(ctx, node, assign);
      return;
    }
  }
}

function declareAssignment(ctx: Ctx, stmt: Node, assign: Node): void {
  const left = assign.childForFieldName("left");
  if (left?.type !== "identifier" || left.text === "__all__") return;
  const name = left.text;
  const type = assign.childForFieldName("type");
  const right = assign.childForFieldName("right");
  const isAlias = /\bTypeAlias$/.test(type?.text ?? "");
  const kind: SymbolKind = isAlias ? "type" : UPPER_CASE.test(name) ? "constant" : "variable";
  const sig = isAlias ? [pyText(right)] : [pyText(type)];
  addSymbol(
    ctx,
    stmt,
    name,
    "",
    kind,
    moduleExported(ctx, name),
    sig,
    right,
    `${name}${type ? `: ${squash(type.text)}` : ""}`,
  );
}

function addSymbol(
  ctx: Ctx,
  node: Node,
  name: string,
  prefix: string,
  kind: SymbolKind,
  exported: boolean,
  sigParts: string[],
  body: Node | null,
  signatureText: string,
  arity?: Arity,
  bodySkip?: ReadonlySet<number>,
  accessor = false,
): ParsedSymbol {
  const qualifiedName = prefix + name;
  const previous = ctx.symbols.get(qualifiedName);
  if (accessor && previous) {
    // `@x.setter` / `@x.deleter` extend the property: the getter keeps the signature callers see, and the
    // body hash covers every accessor so edits to any of them still register.
    previous.bodyHash = hashTokens([previous.bodyHash, ...(body ? leafTokens(body, bodySkip, PY) : [])]);
    previous.range.endLine = Math.max(previous.range.endLine, endLineOf(node));
    return previous;
  }
  const symbol: ParsedSymbol = {
    id: symbolIdOf("py", ctx.out.path, qualifiedName),
    kind,
    name,
    qualifiedName,
    file: ctx.out.path,
    range: { startLine: lineOf(node), endLine: endLineOf(node) },
    exported,
    signatureHash: hashTokens([kind, ...sigParts]),
    bodyHash: hashTokens(body ? leafTokens(body, bodySkip, PY) : []),
    signatureText: signatureText.slice(0, 300),
  };
  if (arity) symbol.arity = arity;
  ctx.symbols.delete(qualifiedName);
  ctx.symbols.set(qualifiedName, symbol);
  return symbol;
}

/** The docstring node of a block, which is skipped when hashing bodies. */
function docstringIds(block: Node | null): ReadonlySet<number> | undefined {
  const first = block?.namedChild(0);
  if (first?.type === "expression_statement" && first.namedChild(0)?.type === "string")
    return new Set([first.id]);
  return undefined;
}

function declareDefinition(
  ctx: Ctx,
  node: Node,
  prefix: string,
  inClass: boolean,
  classExported = true,
): void {
  let def = node;
  const decorators: string[] = [];
  if (node.type === "decorated_definition") {
    for (const d of node.namedChildren)
      if (d?.type === "decorator") decorators.push(squash(d.text.replace(/^@/, "")));
    def = node.childForFieldName("definition") ?? node;
  }
  const name = def.childForFieldName("name")?.text;
  if (!name) return;
  const exported = inClass ? classExported && isPublicName(name) : moduleExported(ctx, name);
  ctx.declNodes.set(def.id, prefix + name);
  if (def.type === "function_definition") {
    declareFunction(ctx, node, def, name, prefix, inClass, exported, decorators);
  } else if (def.type === "class_definition") {
    declareClass(ctx, node, def, name, prefix, exported, decorators);
  }
}

function declareFunction(
  ctx: Ctx,
  outer: Node,
  def: Node,
  name: string,
  prefix: string,
  inClass: boolean,
  exported: boolean,
  decorators: string[],
): void {
  const params = def.childForFieldName("parameters");
  const ret = def.childForFieldName("return_type");
  const isAsync = def.children.some((c) => c?.type === "async");
  const semantic = decorators.filter((d) => CALL_SEMANTICS_DECORATORS.test(d)).sort();
  const isStatic = semantic.includes("staticmethod");
  const { parts, arity } = paramSignature(params, inClass && !isStatic);
  const body = def.childForFieldName("body");
  const signatureText = `${isAsync ? "async " : ""}def ${name}${params ? squash(params.text) : "()"}${ret ? ` -> ${squash(ret.text)}` : ""}`;
  addSymbol(
    ctx,
    outer,
    name,
    prefix,
    inClass ? "method" : "function",
    exported,
    [isAsync ? "async" : "", ...semantic, ...parts, "->", pyText(ret)],
    body,
    signatureText,
    arity,
    docstringIds(body),
    decorators.some((d) => d === `${name}.setter` || d === `${name}.deleter`),
  );
}

function paramSignature(params: Node | null, dropFirst: boolean): { parts: string[]; arity: Arity } {
  const parts: string[] = [];
  // Positional parameters set the minimum by position; keyword-only ones (after `*` or `*args`) add one
  // each when required, since every call argument (positional or keyword) counts toward a call's arity.
  let positional = 0;
  let positionalMin = 0;
  let keywordOnly = 0;
  let keywordRequired = 0;
  let afterStar = false;
  let variadic = false;
  let first = dropFirst;
  // Names callers may pass by keyword; positional-only ones (before `/`) are dropped, `**kwargs` accepts any.
  let keywords: string[] | null = [];
  // Which parameters a call must fill (Python requires the ones without a default to come first among positionals).
  let requiredPositional: string[] = [];
  const requiredKeywords: string[] = [];
  const param = (required: boolean, name: string) => {
    keywords?.push(name);
    if (afterStar) {
      keywordOnly++;
      if (required) {
        keywordRequired++;
        requiredKeywords.push(name);
      }
    } else {
      positional++;
      if (required) {
        positionalMin = positional;
        requiredPositional.push(name);
      }
    }
  };
  for (const p of params?.namedChildren ?? []) {
    if (!p || p.type === "comment") continue;
    if (
      first &&
      (p.type === "identifier" ||
        p.type === "typed_parameter" ||
        p.type === "default_parameter" ||
        p.type === "typed_default_parameter")
    ) {
      first = false;
      continue;
    }
    const inner = p.type === "typed_parameter" ? p.namedChild(0) : p;
    const type = p.type === "typed_parameter" ? `:${pyText(p.childForFieldName("type"))}` : "";
    switch (inner?.type) {
      case "positional_separator":
        parts.push("/");
        if (keywords) keywords = [];
        // Everything before `/` is positional-only: no call can fill it by name.
        requiredPositional = requiredPositional.map(() => "");
        break;
      case "keyword_separator":
        parts.push("*");
        afterStar = true;
        break;
      case "list_splat_pattern":
      case "dictionary_splat_pattern":
        parts.push(
          `${inner.type === "list_splat_pattern" ? "*" : "**"}${inner.namedChild(0)?.text ?? ""}${type}`,
        );
        variadic = true;
        if (inner.type === "list_splat_pattern") afterStar = true;
        else keywords = null;
        break;
      case "default_parameter":
      case "typed_default_parameter":
        parts.push(
          `${inner.childForFieldName("name")?.text ?? ""}:${pyText(inner.childForFieldName("type"))}=`,
        );
        param(false, inner.childForFieldName("name")?.text ?? "");
        break;
      case "identifier":
        parts.push(`${inner.text}${type}`);
        param(true, inner.text);
        break;
    }
  }
  return {
    parts,
    arity: {
      min: positionalMin + keywordRequired,
      max: variadic ? null : positional + keywordOnly,
      keywords,
      ...(requiredPositional.length ? { requiredPositional } : {}),
      ...(requiredKeywords.length ? { requiredKeywords } : {}),
    },
  };
}

function declareClass(
  ctx: Ctx,
  outer: Node,
  def: Node,
  name: string,
  prefix: string,
  exported: boolean,
  decorators: string[],
): void {
  const bases = def.childForFieldName("superclasses");
  const body = def.childForFieldName("body");
  const shape: string[] = [decorators.join(","), pyText(bases)];
  const qualified = `${prefix}${name}.`;
  // Methods and nested classes are their own symbols, so they stay out of the class body hash.
  const skip = new Set(docstringIds(body));
  for (const member of body?.namedChildren ?? []) {
    if (!member) continue;
    if (member.type === "expression_statement") {
      const assign = member.namedChild(0);
      const field = assign?.type === "assignment" ? assign.childForFieldName("left") : null;
      const type = assign?.childForFieldName("type");
      if (field?.type === "identifier" && type) {
        shape.push(`field:${field.text}:${pyText(type)}:${assign?.childForFieldName("right") ? "=" : ""}`);
      }
    } else if (
      member.type === "function_definition" ||
      member.type === "decorated_definition" ||
      member.type === "class_definition"
    ) {
      skip.add(member.id);
      declareDefinition(ctx, member, qualified, member.type !== "class_definition", exported);
    }
  }
  // `Cls(...)` calls `__init__`, so its signature is part of the class's and its arity is the class's. Without
  // one here (inherited, dataclass, pydantic model) the constructor stays unknown.
  const init = ctx.symbols.get(`${qualified}__init__`);
  if (init) shape.push(`ctor:${init.signatureHash}`);
  addSymbol(
    ctx,
    outer,
    name,
    prefix,
    "class",
    exported,
    shape,
    body,
    `class ${name}${bases ? squash(bases.text) : ""}`,
    init?.arity,
    skip,
  );
}

function declareImport(ctx: Ctx, node: Node): void {
  const line = lineOf(node);
  if (node.type === "import_statement") {
    for (const n of node.namedChildren) {
      if (!n) continue;
      const aliased = n.type === "aliased_import";
      const dotted = aliased ? n.childForFieldName("name") : n;
      if (!dotted) continue;
      const source = dotted.text;
      const local = aliased ? (n.childForFieldName("alias")?.text ?? source) : source.split(".")[0]!;
      ctx.out.imports.push({ source, line, names: [{ imported: "*", local }] });
      ctx.importLocals.add(local);
    }
    return;
  }
  const moduleName = node.childForFieldName("module_name");
  if (!moduleName) return;
  const decl: ImportDecl = { source: moduleName.text.replace(/\s+/g, ""), line, names: [] };
  for (const n of node.namedChildren) {
    if (!n || n.id === moduleName.id) continue;
    if (n.type === "wildcard_import") decl.names.push({ imported: "*", local: "*" });
    else if (n.type === "dotted_name") decl.names.push({ imported: n.text, local: n.text });
    else if (n.type === "aliased_import") {
      const imported = n.childForFieldName("name")?.text;
      if (imported) decl.names.push({ imported, local: n.childForFieldName("alias")?.text ?? imported });
    }
  }
  for (const b of decl.names) if (b.local !== "*") ctx.importLocals.add(b.local);
  ctx.out.imports.push(decl);
}

// ---------------------------------------------------------------------------------------------------------
// References, env reads and routes

function calleeOf(node: Node | null): { name: string; qualifier?: string } | null {
  if (!node) return null;
  if (node.type === "identifier") return { name: node.text };
  if (node.type === "attribute") {
    const attr = node.childForFieldName("attribute");
    const obj = node.childForFieldName("object");
    if (!attr) return null;
    return obj?.type === "identifier" ? { name: attr.text, qualifier: obj.text } : { name: attr.text };
  }
  return null;
}

function keywordNames(call: Node): string[] {
  const args = call.childForFieldName("arguments");
  return (args?.namedChildren ?? []).flatMap((a) =>
    a?.type === "keyword_argument" ? [a.childForFieldName("name")?.text ?? ""] : [],
  );
}

function argCount(call: Node): number | undefined {
  const args = call.childForFieldName("arguments");
  if (!args) return undefined;
  if (args.type === "generator_expression") return 1;
  let n = 0;
  for (const a of args.namedChildren) {
    if (!a || a.type === "comment") continue;
    if (a.type === "list_splat" || a.type === "dictionary_splat") return undefined;
    n++;
  }
  return n;
}

function envRead(node: Node): string | null {
  if (node.type === "subscript") {
    const value = node.childForFieldName("value")?.text;
    return value === "os.environ" || value === "environ"
      ? stringValue(node.childForFieldName("subscript"))
      : null;
  }
  const fn = node.childForFieldName("function")?.text;
  if (fn === "os.environ.get" || fn === "environ.get" || fn === "os.getenv" || fn === "getenv") {
    return stringValue(node.childForFieldName("arguments")?.namedChild(0));
  }
  return null;
}

function routesFromDecorator(ctx: Ctx, decorator: Node): void {
  const call = decorator.namedChild(0);
  if (call?.type !== "call") return;
  const callee = calleeOf(call.childForFieldName("function"));
  if (!callee?.qualifier) return;
  const args = call.childForFieldName("arguments");
  const path = stringValue(args?.namedChild(0));
  if (!path?.startsWith("/")) return;
  const line = lineOf(decorator);
  if (HTTP_METHODS.has(callee.name)) {
    ctx.out.routes.push({ method: callee.name.toUpperCase(), path, line });
  } else if (callee.name === "route" || callee.name === "api_route") {
    const methodsArg = args?.namedChildren.find(
      (a) => a?.type === "keyword_argument" && a.childForFieldName("name")?.text === "methods",
    );
    const list = methodsArg?.childForFieldName("value");
    const methods = list
      ? list.namedChildren.map((m) => stringValue(m)).filter((m): m is string => m !== null)
      : ["GET"];
    for (const m of methods) ctx.out.routes.push({ method: m.toUpperCase(), path, line });
  }
}

const REF_TYPES = new Set([
  "call",
  "decorator",
  "type",
  "identifier",
  "subscript",
  "import_statement",
  "import_from_statement",
]);

function collectRefs(ctx: Ctx, root: Node): void {
  const stack: { depth: number; name: string }[] = [];
  const fields: (string | null)[] = [];
  const types: string[] = [];
  let typeDepth = -1;
  const cursor = root.walk();
  const enclosing = () => (stack.length ? stack[stack.length - 1]!.name : null);
  const shadows: { depth: number; names: Set<string> }[] = [];
  const shadowed = (name: string) => shadows.some((sh) => sh.names.has(name));
  const push = (r: RawRef) => {
    if (shadows.length) {
      if (r.qualifier !== undefined && shadowed(r.qualifier)) {
        delete r.qualifier;
        r.member = true;
      } else if (r.qualifier === undefined && !r.member && shadowed(r.name)) return;
    }
    ctx.out.refs.push(r);
  };
  try {
    for (;;) {
      const depth = cursor.currentDepth;
      const type = cursor.nodeType;
      types[depth] = type;
      fields[depth] = cursor.currentFieldName;
      if (typeDepth >= depth) typeDepth = -1;
      while (stack.length && stack[stack.length - 1]!.depth >= depth) stack.pop();
      while (shadows.length && shadows[shadows.length - 1]!.depth >= depth) shadows.pop();
      const decl = ctx.declNodes.get(cursor.nodeId);
      if (decl) stack.push({ depth, name: decl });
      if (ctx.importLocals.size > 0 && (type === "function_definition" || type === "lambda")) {
        const names = shadowedImports(ctx, cursor.currentNode);
        if (names) shadows.push({ depth, names });
      }
      let descend = true;
      const skipIdentifier = type === "identifier" && typeDepth < 0 && !ctx.importLocals.has(cursor.nodeText);
      if (REF_TYPES.has(type) && !skipIdentifier) {
        const node = cursor.currentNode;
        const line = lineOf(node);
        switch (type) {
          case "import_statement":
          case "import_from_statement":
            descend = false;
            break;
          case "type":
            if (typeDepth < 0) typeDepth = depth;
            break;
          case "decorator": {
            routesFromDecorator(ctx, node);
            const inner = node.namedChild(0);
            const callee = calleeOf(inner?.type === "call" ? inner.childForFieldName("function") : inner);
            if (callee) {
              const r: RawRef = { name: callee.name, kind: "decorator", line, enclosing: enclosing() };
              if (callee.qualifier) r.qualifier = callee.qualifier;
              push(r);
            }
            if (inner?.type === "call") {
              // Visit only the arguments; the callee was recorded as the decorator itself.
              const args = inner.childForFieldName("arguments");
              if (args) collectArgs(args, enclosing(), push);
              descend = false;
            }
            break;
          }
          case "call": {
            const env = envRead(node);
            if (env) ctx.out.envReads.push({ name: env, line });
            const callee = calleeOf(node.childForFieldName("function"));
            if (callee) {
              const r: RawRef = { name: callee.name, kind: "call", line, enclosing: enclosing() };
              if (callee.qualifier) r.qualifier = callee.qualifier;
              const n = argCount(node);
              if (n !== undefined) r.argCount = n;
              const kw = keywordNames(node);
              if (kw.length) r.keywords = kw;
              push(r);
            }
            break;
          }
          case "subscript": {
            const env = envRead(node);
            if (env) {
              ctx.out.envReads.push({ name: env, line });
              descend = false;
            }
            break;
          }
          case "identifier": {
            const field = fields[depth];
            const parent = types[depth - 1];
            if (typeDepth >= 0 && typeDepth < depth && parent !== "attribute") {
              push({ name: node.text, kind: "type", line, enclosing: enclosing() });
            } else if (
              ctx.importLocals.has(node.text) &&
              field !== "function" &&
              field !== "object" &&
              field !== "name" &&
              parent !== "attribute"
            ) {
              push({ name: node.text, kind: "identifier", line, enclosing: enclosing() });
            }
            break;
          }
        }
      }
      if (descend && cursor.gotoFirstChild()) continue;
      while (!cursor.gotoNextSibling()) {
        if (!cursor.gotoParent()) return;
      }
    }
  } finally {
    cursor.delete();
  }
}

/** Imported names rebound inside a function by its parameters or assignments in its body. */
function shadowedImports(ctx: Ctx, fn: Node): Set<string> | null {
  let names: Set<string> | null = null;
  const params = fn.childForFieldName("parameters");
  const body = fn.childForFieldName("body");
  const candidates = [
    ...(params?.namedChildren ?? []).map((p) => {
      const inner = p?.type === "typed_parameter" ? p.namedChild(0) : p;
      if (inner?.type === "identifier") return inner;
      if (inner?.type === "list_splat_pattern" || inner?.type === "dictionary_splat_pattern")
        return inner.namedChild(0);
      return inner?.childForFieldName("name") ?? null;
    }),
    ...(body?.descendantsOfType(["assignment", "for_statement", "with_item"]) ?? []).flatMap((n) => {
      const target = n?.childForFieldName("left") ?? n?.childForFieldName("alias") ?? null;
      return target?.type === "identifier" ? [target] : (target?.descendantsOfType("identifier") ?? []);
    }),
  ];
  for (const id of candidates) {
    if (id && ctx.importLocals.has(id.text)) {
      names ??= new Set();
      names.add(id.text);
    }
  }
  return names;
}

/** Calls inside decorator arguments (e.g. `@retry(times=count())`). */
function collectArgs(args: Node, enclosing: string | null, push: (r: RawRef) => void): void {
  for (const call of args.descendantsOfType("call")) {
    if (!call) continue;
    const callee = calleeOf(call.childForFieldName("function"));
    if (!callee) continue;
    const r: RawRef = { name: callee.name, kind: "call", line: lineOf(call), enclosing };
    if (callee.qualifier) r.qualifier = callee.qualifier;
    push(r);
  }
}
