// TypeScript / TSX / JavaScript extraction (Tier 1). Walks the syntax tree directly instead of using tags
// queries so qualified names, export status, signatures and arity are exact.

import type { SymbolKind } from "@lanekeeper/protocol";
import { symbolIdOf } from "@lanekeeper/protocol";
import type { Node } from "web-tree-sitter";
import { nextRoute } from "../special.ts";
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
} from "../util.ts";

const FUNCTION_VALUES = new Set(["arrow_function", "function_expression", "function", "generator_function"]);
const CLASS_TYPES = new Set(["class_declaration", "abstract_class_declaration", "class"]);
const TYPE_DECL_PARENTS = new Set([
  "class_declaration",
  "abstract_class_declaration",
  "interface_declaration",
  "type_alias_declaration",
  "type_parameter",
  "enum_declaration",
]);

interface Ctx {
  out: ParsedFile;
  lang: string;
  /** Symbols by qualified name, merged for overloads and accessor pairs. */
  symbols: Map<string, ParsedSymbol & { parts: string[] }>;
  /** Declaration node id → qualified name, for enclosing-symbol tracking. */
  declNodes: Map<number, string>;
  exportedLocals: Set<string>;
  importLocals: Set<string>;
  namespaceLocals: Set<string>;
  typeParams: Set<string>;
}

export function extractTypeScript(root: Node, out: ParsedFile): void {
  const ctx: Ctx = {
    out,
    lang: out.lang,
    symbols: new Map(),
    declNodes: new Map(),
    exportedLocals: new Set(),
    importLocals: new Set(),
    namespaceLocals: new Set(),
    typeParams: new Set(),
  };
  for (const stmt of root.namedChildren) if (stmt) declareStatement(ctx, stmt, "", false);
  for (const s of ctx.symbols.values()) {
    if (!s.qualifiedName.includes(".") && ctx.exportedLocals.has(s.qualifiedName)) s.exported = true;
    const { parts: _parts, ...symbol } = s;
    out.symbols.push(symbol);
  }
  collectRefs(ctx, root);
  const next = nextRoute(out.path);
  if (next?.methodFromExports) {
    for (const s of out.symbols) {
      if (
        s.exported &&
        !s.qualifiedName.includes(".") &&
        HTTP_METHODS.has(s.name.toLowerCase()) &&
        s.name === s.name.toUpperCase()
      ) {
        out.routes.push({ method: s.name, path: next.path, line: s.range.startLine });
      }
    }
  }
}

// ---------------------------------------------------------------------------------------------------------
// Declarations

function declareStatement(ctx: Ctx, node: Node, prefix: string, exported: boolean): void {
  switch (node.type) {
    case "export_statement":
      declareExport(ctx, node, prefix);
      return;
    case "ambient_declaration":
    case "expression_statement":
      for (const c of node.namedChildren) if (c) declareStatement(ctx, c, prefix, exported);
      return;
    case "function_declaration":
    case "generator_function_declaration":
    case "function_signature":
      declareFunction(ctx, node, prefix, exported);
      return;
    case "class_declaration":
    case "abstract_class_declaration":
      declareClass(ctx, node, prefix, exported);
      return;
    case "interface_declaration":
    case "type_alias_declaration":
    case "enum_declaration":
      declareTypeLike(ctx, node, prefix, exported);
      return;
    case "lexical_declaration":
    case "variable_declaration":
      declareVariables(ctx, node, prefix, exported);
      return;
    case "internal_module":
    case "module":
      declareNamespace(ctx, node, prefix, exported);
      return;
    case "import_statement":
      declareImport(ctx, node);
      return;
    case "assignment_expression":
      declareCommonJsExport(ctx, node);
      return;
  }
}

function declareExport(ctx: Ctx, node: Node, prefix: string): void {
  const source = stringValue(node.childForFieldName("source"));
  const decl = node.childForFieldName("declaration");
  const isDefault = hasChild(node, "default");
  if (decl) {
    declareStatement(ctx, decl, prefix, true);
    const name = decl.childForFieldName("name")?.text;
    if (isDefault && name && !prefix) ctx.out.defaultExport = name;
    return;
  }
  const value = node.childForFieldName("value");
  if (value) {
    if (value.type === "identifier") ctx.exportedLocals.add(value.text);
    else if (FUNCTION_VALUES.has(value.type)) addFunction(ctx, value, "default", prefix, true, "function");
    else if (CLASS_TYPES.has(value.type)) declareClass(ctx, value, prefix, true, "default");
    if (!prefix) ctx.out.defaultExport = value.type === "identifier" ? value.text : "default";
    return;
  }
  const clause = node.namedChildren.find((c) => c?.type === "export_clause");
  const names: { imported: string; local: string }[] = [];
  for (const spec of clause?.namedChildren ?? []) {
    if (spec?.type !== "export_specifier") continue;
    const name = spec.childForFieldName("name")?.text;
    const alias = spec.childForFieldName("alias")?.text;
    if (!name) continue;
    if (source === null) ctx.exportedLocals.add(name);
    else names.push({ imported: name, local: alias ?? name });
  }
  if (source !== null) {
    if (!clause) {
      const ns = node.namedChildren.find((c) => c?.type === "namespace_export");
      const local = ns?.namedChildren.find((c) => c?.type === "identifier")?.text ?? "*";
      names.push({ imported: "*", local });
    }
    ctx.out.imports.push({ source, names, line: lineOf(node), reexport: true });
  }
}

function hasChild(node: Node, type: string): boolean {
  for (let i = 0; i < node.childCount; i++) if (node.child(i)?.type === type) return true;
  return false;
}

function paramSignature(params: Node | null): { parts: string[]; arity: Arity } {
  const parts: string[] = [];
  let min = 0;
  let count = 0;
  let variadic = false;
  if (!params) return { parts, arity: { min: 0, max: 0 } };
  // A bare identifier is a single arrow-function parameter: `x => …`.
  const list = params.type === "identifier" ? [params] : params.namedChildren;
  for (const p of list) {
    if (!p || p.type === "comment" || p.type === "decorator") continue;
    let pattern: Node | null = p;
    let optional = false;
    let typeText = "";
    let modifiers = "";
    if (p.type === "required_parameter" || p.type === "optional_parameter") {
      pattern = p.childForFieldName("pattern");
      optional = p.type === "optional_parameter" || p.childForFieldName("value") !== null;
      typeText = normalizedText(p.childForFieldName("type"));
      modifiers = p.namedChildren
        .filter((c) => c?.type === "accessibility_modifier" || c?.type === "override_modifier")
        .map((c) => c!.text)
        .join(" ");
      if (hasChild(p, "readonly")) modifiers += " readonly";
    } else if (p.type === "assignment_pattern") {
      pattern = p.childForFieldName("left");
      optional = true;
    }
    if (pattern?.type === "this") {
      parts.push(`this:${typeText}`);
      continue;
    }
    const rest = pattern?.type === "rest_pattern";
    const shape = !pattern || pattern.type === "identifier" ? "_" : rest ? "..." : normalizedText(pattern);
    parts.push(`${modifiers.trim()}|${shape}${optional ? "?" : ""}:${typeText}`);
    if (rest) variadic = true;
    else {
      count++;
      if (!optional) min = count;
    }
  }
  return { parts, arity: { min, max: variadic ? null : count } };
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
): void {
  const qualifiedName = prefix + name;
  ctx.declNodes.set(node.id, qualifiedName);
  const existing = ctx.symbols.get(qualifiedName);
  const bodyHash = hashTokens(body ? leafTokens(body, bodySkip) : []);
  if (existing) {
    // Overloads and get/set pairs: one symbol whose signature covers every declaration.
    existing.parts.push("|overload|", ...sigParts);
    existing.signatureHash = hashTokens(existing.parts);
    if (body) existing.bodyHash = bodyHash;
    existing.exported ||= exported;
    existing.range = {
      startLine: Math.min(existing.range.startLine, lineOf(node)),
      endLine: Math.max(existing.range.endLine, endLineOf(node)),
    };
    if (body && arity) {
      existing.signatureText = signatureText;
    }
    if (arity && existing.arity) {
      existing.arity = {
        min: Math.min(existing.arity.min, arity.min),
        max:
          existing.arity.max === null || arity.max === null ? null : Math.max(existing.arity.max, arity.max),
      };
    }
    return;
  }
  const parts = [kind, ...sigParts];
  const symbol: ParsedSymbol & { parts: string[] } = {
    id: symbolIdOf(ctx.lang, ctx.out.path, qualifiedName),
    kind,
    name,
    qualifiedName,
    file: ctx.out.path,
    range: { startLine: lineOf(node), endLine: endLineOf(node) },
    exported,
    signatureHash: hashTokens(parts),
    bodyHash,
    signatureText: signatureText.slice(0, 300),
    parts,
  };
  if (arity) symbol.arity = arity;
  ctx.symbols.set(qualifiedName, symbol);
}

function callableParts(
  ctx: Ctx,
  fn: Node,
): { parts: string[]; arity: Arity; text: string; isAsync: boolean } {
  const params = fn.childForFieldName("parameters") ?? fn.childForFieldName("parameter");
  const { parts, arity } = paramSignature(params);
  const tp = fn.childForFieldName("type_parameters");
  const ret = fn.childForFieldName("return_type");
  const isAsync = hasChild(fn, "async");
  const isGenerator = hasChild(fn, "*");
  collectTypeParams(ctx, tp);
  const text = `${tp ? squash(tp.text) : ""}${params ? squash(params.type === "identifier" ? `(${params.text})` : params.text) : "()"}${ret ? squash(ret.text) : ""}`;
  return {
    parts: [
      isAsync ? "async" : "",
      isGenerator ? "*" : "",
      normalizedText(tp),
      ...parts,
      "=>",
      normalizedText(ret),
    ],
    arity,
    text,
    isAsync,
  };
}

function collectTypeParams(ctx: Ctx, tp: Node | null): void {
  for (const p of tp?.namedChildren ?? []) {
    const n = p?.childForFieldName("name")?.text;
    if (n) ctx.typeParams.add(n);
  }
}

function addFunction(
  ctx: Ctx,
  fn: Node,
  name: string,
  prefix: string,
  exported: boolean,
  kind: SymbolKind,
  at: Node = fn,
): void {
  const { parts, arity, text, isAsync } = callableParts(ctx, fn);
  const keyword =
    kind === "function" &&
    (fn.type === "function_declaration" ||
      fn.type === "generator_function_declaration" ||
      fn.type === "function_signature")
      ? "function "
      : "";
  const sigText = `${isAsync ? "async " : ""}${keyword}${name}${text}`;
  addSymbol(ctx, at, name, prefix, kind, exported, parts, fn.childForFieldName("body"), sigText, arity);
}

function declareFunction(ctx: Ctx, node: Node, prefix: string, exported: boolean): void {
  const name = node.childForFieldName("name")?.text;
  if (name) addFunction(ctx, node, name, prefix, exported, "function");
}

function declareClass(ctx: Ctx, node: Node, prefix: string, exported: boolean, fallbackName?: string): void {
  const name = node.childForFieldName("name")?.text ?? fallbackName;
  if (!name) return;
  const tp = node.childForFieldName("type_parameters");
  collectTypeParams(ctx, tp);
  const heritage = node.namedChildren.find((c) => c?.type === "class_heritage");
  const body = node.childForFieldName("body");
  const shape: string[] = [
    node.type === "abstract_class_declaration" ? "abstract" : "",
    normalizedText(tp),
    normalizedText(heritage),
  ];
  // The same facts split for additive-change detection: what must not change, and the members one by one.
  const fixed = [...shape];
  const members: string[] = [];
  const qualified = `${prefix}${name}.`;
  // Methods are symbols of their own; leaving them out of the class body hash keeps an edit to one method
  // from also marking the whole class as changed.
  const methodIds = new Set<number>();
  const ctorArities: Arity[] = [];
  for (const member of body?.namedChildren ?? []) {
    if (!member) continue;
    switch (member.type) {
      case "public_field_definition":
      case "field_definition": {
        const memberName = member.childForFieldName("name") ?? member.childForFieldName("property");
        const value = member.childForFieldName("value");
        if (memberName && value && FUNCTION_VALUES.has(value.type)) {
          methodIds.add(member.id);
          addFunction(
            ctx,
            value,
            memberName.text,
            qualified,
            exported && isPublicMember(member, memberName),
            "method",
            member,
          );
        } else if (memberName) {
          const modifiers = member.children
            .filter((c) => c && !c.isNamed && c.type !== "=" && c.type !== ";")
            .map((c) => c!.type)
            .join(" ");
          const access = member.namedChildren.find((c) => c?.type === "accessibility_modifier")?.text ?? "";
          const field = `field:${access}:${modifiers}:${memberName.text}:${normalizedText(member.childForFieldName("type"))}`;
          shape.push(field);
          members.push(memberHash(field, hasChild(member, "?")));
        }
        break;
      }
      case "method_definition":
      case "method_signature":
      case "abstract_method_signature": {
        const memberName = member.childForFieldName("name");
        if (!memberName) break;
        methodIds.add(member.id);
        const methodName = memberName.text;
        if (methodName === "constructor") {
          const ctor = callableParts(ctx, member);
          shape.push("ctor", ...ctor.parts);
          fixed.push("ctor", ...ctor.parts);
          ctorArities.push(ctor.arity);
        }
        const accessor = member.children.find((c) => c && (c.type === "get" || c.type === "set"))?.type ?? "";
        const isStatic = hasChild(member, "static");
        addMethod(
          ctx,
          member,
          methodName,
          qualified,
          exported && isPublicMember(member, memberName),
          accessor,
          isStatic,
        );
        break;
      }
      case "index_signature":
        shape.push(`index:${normalizedText(member)}`);
        members.push(memberHash(`index:${normalizedText(member)}`, false));
        break;
    }
  }
  const merged = ctx.symbols.has(`${prefix}${name}`);
  addSymbol(
    ctx,
    node,
    name,
    prefix,
    "class",
    exported,
    shape,
    body,
    `class ${name}${tp ? squash(tp.text) : ""}${heritage ? ` ${squash(heritage.text)}` : ""}`,
    // `new Cls(...)` takes the constructor's arguments; overloads or an inherited constructor leave it unknown.
    ctorArities.length === 1 ? ctorArities[0] : undefined,
    methodIds,
  );
  setShape(ctx, `${prefix}${name}`, merged ? undefined : { fixed: hashTokens(fixed), members });
}

/** A member's hash, `?`-suffixed when it's optional. */
function memberHash(text: string, optional: boolean): string {
  return `${hashTokens([text])}${optional ? "?" : ""}`;
}

/** Records a symbol's shape; a merged declaration (two interfaces of one name, overloads) gets none. */
function setShape(ctx: Ctx, qualifiedName: string, shape: ParsedSymbol["shape"]): void {
  const symbol = ctx.symbols.get(qualifiedName);
  if (!symbol) return;
  if (shape) symbol.shape = shape;
  else delete symbol.shape;
}

/** Members of an interface body or object type literal; null for any other type (unions, aliases, …). */
const OBJECT_BODIES = new Set(["interface_body", "object_type"]);
const MEMBER_TYPES = new Set([
  "property_signature",
  "method_signature",
  "call_signature",
  "construct_signature",
  "index_signature",
]);

function addMethod(
  ctx: Ctx,
  member: Node,
  name: string,
  prefix: string,
  exported: boolean,
  accessor: string,
  isStatic: boolean,
): void {
  const { parts, arity, text, isAsync } = callableParts(ctx, member);
  const sigText = `${isAsync ? "async " : ""}${isStatic ? "static " : ""}${accessor ? `${accessor} ` : ""}${name}${text}`;
  addSymbol(
    ctx,
    member,
    name,
    prefix,
    "method",
    exported,
    [isStatic ? "static" : "", accessor, ...parts],
    member.childForFieldName("body"),
    sigText,
    accessor === "get" ? { min: 0, max: 0 } : arity,
  );
}

function isPublicMember(member: Node, name: Node): boolean {
  if (name.type === "private_property_identifier") return false;
  const access = member.namedChildren.find((c) => c?.type === "accessibility_modifier")?.text;
  return access !== "private" && access !== "protected";
}

function declareTypeLike(ctx: Ctx, node: Node, prefix: string, exported: boolean): void {
  const name = node.childForFieldName("name")?.text;
  if (!name) return;
  const tp = node.childForFieldName("type_parameters");
  collectTypeParams(ctx, tp);
  const kind: SymbolKind =
    node.type === "interface_declaration" ? "interface" : node.type === "enum_declaration" ? "enum" : "type";
  const body = node.childForFieldName("body") ?? node.childForFieldName("value");
  const ext = node.namedChildren.find(
    (c) => c?.type === "extends_type_clause" || c?.type === "extends_clause",
  );
  const keyword = kind === "type" ? "type" : kind;
  const merged = ctx.symbols.has(`${prefix}${name}`);
  addSymbol(
    ctx,
    node,
    name,
    prefix,
    kind,
    exported,
    [hasChild(node, "const") ? "const" : "", normalizedText(tp), normalizedText(ext), normalizedText(body)],
    body,
    `${keyword} ${name}${tp ? squash(tp.text) : ""}`,
  );
  const objectBody = body && OBJECT_BODIES.has(body.type) && kind !== "enum";
  setShape(
    ctx,
    `${prefix}${name}`,
    merged || !objectBody
      ? undefined
      : {
          fixed: hashTokens([
            hasChild(node, "const") ? "const" : "",
            normalizedText(tp),
            normalizedText(ext),
          ]),
          members: body.namedChildren
            .filter((m): m is Node => !!m && MEMBER_TYPES.has(m.type))
            .map((m) => memberHash(normalizedText(m), hasChild(m, "?"))),
        },
  );
}

function declareVariables(ctx: Ctx, node: Node, prefix: string, exported: boolean): void {
  const isConst = hasChild(node, "const");
  for (const d of node.namedChildren) {
    if (d?.type !== "variable_declarator") continue;
    const nameNode = d.childForFieldName("name");
    const value = d.childForFieldName("value");
    if (value && isRequireCall(value) && nameNode) {
      declareRequire(ctx, nameNode, value);
      continue;
    }
    // `var setCharset = require('./utils').setCharset` imports one export under a local name.
    const required = value?.type === "member_expression" ? value.childForFieldName("object") : null;
    const member = value?.childForFieldName("property");
    if (
      required &&
      isRequireCall(required) &&
      member?.type === "property_identifier" &&
      nameNode?.type === "identifier"
    ) {
      declareRequire(ctx, nameNode, required, member.text);
      continue;
    }
    if (nameNode?.type !== "identifier") continue;
    const name = nameNode.text;
    if (value && FUNCTION_VALUES.has(value.type)) {
      addFunction(ctx, value, name, prefix, exported, "function", d);
      continue;
    }
    const type = d.childForFieldName("type");
    const kind: SymbolKind = isConst ? "constant" : "variable";
    addSymbol(
      ctx,
      d,
      name,
      prefix,
      kind,
      exported,
      [normalizedText(type)],
      value,
      `${isConst ? "const" : "let"} ${name}${type ? squash(type.text) : ""}`,
    );
  }
}

function declareNamespace(ctx: Ctx, node: Node, prefix: string, exported: boolean): void {
  const nameNode = node.childForFieldName("name");
  if (!nameNode) return;
  const name = stringValue(nameNode) ?? nameNode.text;
  // The namespace's own hashes stay constant; changes surface on the members inside it.
  addSymbol(ctx, node, name, prefix, "module", exported, [], null, `namespace ${name}`);
  const body = node.childForFieldName("body");
  for (const stmt of body?.namedChildren ?? [])
    if (stmt) declareStatement(ctx, stmt, `${prefix}${name}.`, false);
}

// ---------------------------------------------------------------------------------------------------------
// Imports and CommonJS

function declareImport(ctx: Ctx, node: Node): void {
  const source = stringValue(node.childForFieldName("source"));
  if (source === null) return;
  const decl: ImportDecl = { source, names: [], line: lineOf(node) };
  const clause = node.namedChildren.find((c) => c?.type === "import_clause");
  for (const part of clause?.namedChildren ?? []) {
    if (!part) continue;
    if (part.type === "identifier") decl.names.push({ imported: "default", local: part.text });
    else if (part.type === "namespace_import") {
      const local = part.namedChildren.find((c) => c?.type === "identifier")?.text;
      if (local) {
        decl.names.push({ imported: "*", local });
        ctx.namespaceLocals.add(local);
      }
    } else if (part.type === "named_imports") {
      for (const spec of part.namedChildren) {
        if (spec?.type !== "import_specifier") continue;
        const imported = spec.childForFieldName("name")?.text;
        if (!imported) continue;
        decl.names.push({ imported, local: spec.childForFieldName("alias")?.text ?? imported });
      }
    }
  }
  for (const n of decl.names) if (n.imported !== "*") ctx.importLocals.add(n.local);
  ctx.out.imports.push(decl);
}

function isRequireCall(node: Node): boolean {
  return (
    node.type === "call_expression" &&
    node.childForFieldName("function")?.text === "require" &&
    stringValue(node.childForFieldName("arguments")?.namedChild(0)) !== null
  );
}

function declareRequire(ctx: Ctx, nameNode: Node, call: Node, member?: string): void {
  const source = stringValue(call.childForFieldName("arguments")?.namedChild(0))!;
  const decl: ImportDecl = { source, names: [], line: lineOf(call) };
  if (member) {
    decl.names.push({ imported: member, local: nameNode.text });
    ctx.importLocals.add(nameNode.text);
  } else if (nameNode.type === "identifier") {
    decl.names.push({ imported: "*", local: nameNode.text });
    ctx.namespaceLocals.add(nameNode.text);
  } else if (nameNode.type === "object_pattern") {
    for (const p of nameNode.namedChildren) {
      if (p?.type === "shorthand_property_identifier_pattern")
        decl.names.push({ imported: p.text, local: p.text });
      else if (p?.type === "pair_pattern") {
        const key = p.childForFieldName("key")?.text;
        const value = p.childForFieldName("value");
        if (key && value?.type === "identifier") decl.names.push({ imported: key, local: value.text });
      }
    }
    for (const n of decl.names) ctx.importLocals.add(n.local);
  }
  ctx.out.imports.push(decl);
}

/** `module.exports = { a, b }`, `module.exports = a`, `exports.a = …`, `module.exports.a = …`. */
function declareCommonJsExport(ctx: Ctx, node: Node): void {
  const left = node.childForFieldName("left");
  const right = node.childForFieldName("right");
  if (left?.type !== "member_expression" || !right) return;
  const target = left.text;
  if (target === "module.exports") {
    if (right.type === "identifier") {
      ctx.exportedLocals.add(right.text);
      ctx.out.defaultExport = right.text;
    }
    for (const p of right.type === "object" ? right.namedChildren : []) {
      if (p?.type === "shorthand_property_identifier") ctx.exportedLocals.add(p.text);
      else if (p?.type === "pair") {
        const value = p.childForFieldName("value");
        if (value?.type === "identifier") ctx.exportedLocals.add(value.text);
      }
    }
  } else if (/^(module\.)?exports\.[A-Za-z_$][\w$]*$/.test(target)) {
    if (right.type === "identifier") ctx.exportedLocals.add(right.text);
    const name = left.childForFieldName("property")?.text;
    if (name && FUNCTION_VALUES.has(right.type)) addFunction(ctx, right, name, "", true, "function", node);
  }
}

// ---------------------------------------------------------------------------------------------------------
// References, env reads and routes

function argCount(call: Node): number | undefined {
  const args = call.childForFieldName("arguments");
  if (args?.type !== "arguments") return undefined;
  let n = 0;
  for (const a of args.namedChildren) {
    if (!a || a.type === "comment") continue;
    if (a.type === "spread_element") return undefined;
    n++;
  }
  return n;
}

function envName(node: Node): string | null {
  const object = node.childForFieldName("object");
  if (!object) return null;
  const base = object.text.replace(/\s+/g, "");
  if (base !== "process.env" && base !== "import.meta.env") return null;
  if (node.type === "member_expression") return node.childForFieldName("property")?.text ?? null;
  return stringValue(node.childForFieldName("index"));
}

const REF_TYPES = new Set([
  "call_expression",
  "new_expression",
  "type_identifier",
  "nested_type_identifier",
  "jsx_opening_element",
  "jsx_self_closing_element",
  "decorator",
  "identifier",
  "member_expression",
  "subscript_expression",
  "import_statement",
  "export_statement",
]);

const SCOPE_TYPES = new Set([
  "function_declaration",
  "generator_function_declaration",
  "function_expression",
  "function",
  "generator_function",
  "arrow_function",
  "method_definition",
  "catch_clause",
]);
const BINDING_TYPES = ["identifier", "shorthand_property_identifier_pattern"];

/**
 * Imported names re-declared inside a function (parameters, locals, nested declarations). Uses of those
 * names inside the function refer to the local binding, not the import.
 */
function shadowedImports(ctx: Ctx, scope: Node): Set<string> | null {
  // Cheap text check first: most functions never mention an imported name at all.
  const text = scope.text;
  if (![...ctx.importLocals, ...ctx.namespaceLocals].some((n) => text.includes(n))) return null;
  let names: Set<string> | null = null;
  const add = (n: Node | null | undefined) => {
    if (n && (ctx.importLocals.has(n.text) || ctx.namespaceLocals.has(n.text))) {
      names ??= new Set();
      names.add(n.text);
    }
  };
  const params = scope.childForFieldName("parameters") ?? scope.childForFieldName("parameter");
  // Only binding patterns declare names; type annotations and default values merely use them.
  const bindPattern = (pattern: Node | null | undefined) => {
    if (!pattern) return;
    if (pattern.type === "identifier") add(pattern);
    else for (const id of pattern.descendantsOfType(BINDING_TYPES)) add(id);
  };
  if (params?.type === "identifier") add(params);
  for (const p of params?.type === "identifier" ? [] : (params?.namedChildren ?? [])) {
    if (!p) continue;
    if (p.type === "required_parameter" || p.type === "optional_parameter")
      bindPattern(p.childForFieldName("pattern"));
    else if (p.type === "assignment_pattern") bindPattern(p.childForFieldName("left"));
    else bindPattern(p);
  }
  add(scope.type === "catch_clause" ? scope.childForFieldName("parameter") : null);
  const body = scope.childForFieldName("body");
  for (const decl of body?.descendantsOfType([
    "variable_declarator",
    "function_declaration",
    "class_declaration",
  ]) ?? []) {
    const name = decl?.childForFieldName("name");
    if (name?.type === "identifier" || name?.type === "type_identifier") add(name);
    else for (const id of name?.descendantsOfType(BINDING_TYPES) ?? []) add(id);
  }
  return names;
}

function collectRefs(ctx: Ctx, root: Node): void {
  const out = ctx.out;
  const stack: { depth: number; name: string }[] = [];
  const shadows: { depth: number; names: Set<string> }[] = [];
  const types: string[] = [];
  const fields: (string | null)[] = [];
  const cursor = root.walk();
  const enclosing = () => (stack.length ? stack[stack.length - 1]!.name : null);
  const shadowed = (name: string) => shadows.some((s) => s.names.has(name));
  const push = (ref: RawRef) => {
    if (shadows.length) {
      if (ref.qualifier !== undefined && shadowed(ref.qualifier)) {
        if (ref.kind === "identifier") return;
        delete ref.qualifier;
        ref.member = true;
      } else if (ref.qualifier === undefined && !ref.member && shadowed(ref.name)) return;
    }
    out.refs.push(ref);
  };
  const tracksImports = ctx.importLocals.size > 0 || ctx.namespaceLocals.size > 0;
  try {
    for (;;) {
      const depth = cursor.currentDepth;
      const type = cursor.nodeType;
      types[depth] = type;
      fields[depth] = cursor.currentFieldName;
      while (stack.length && stack[stack.length - 1]!.depth >= depth) stack.pop();
      while (shadows.length && shadows[shadows.length - 1]!.depth >= depth) shadows.pop();
      let descend = true;
      const declName = ctx.declNodes.get(cursor.nodeId);
      if (declName) stack.push({ depth, name: declName });
      if (tracksImports && SCOPE_TYPES.has(type)) {
        const names = shadowedImports(ctx, cursor.currentNode);
        if (names) shadows.push({ depth, names });
      }
      // Identifiers are the most common node; only imported names can be references, so test the text first.
      if (REF_TYPES.has(type) && (type !== "identifier" || ctx.importLocals.has(cursor.nodeText))) {
        const node = cursor.currentNode;
        const parentType = types[depth - 1];
        const field = fields[depth];
        descend = visitRef(ctx, node, type, parentType, field, enclosing, push, stack, depth);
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

function calleeRef(target: Node | null): { name: string; qualifier?: string; member: boolean } | null {
  if (!target) return null;
  if (target.type === "identifier") return { name: target.text, member: false };
  if (target.type === "member_expression") {
    const prop = target.childForFieldName("property");
    const obj = target.childForFieldName("object");
    if (!prop || prop.type === "private_property_identifier") return null;
    const qualifier = obj && (obj.type === "identifier" || obj.type === "this") ? obj.text : undefined;
    return qualifier ? { name: prop.text, qualifier, member: true } : { name: prop.text, member: true };
  }
  return null;
}

/** Receivers that conventionally hold an Express/Hono/Fastify app or router. */
const SERVER_RECEIVER = /^(app|api|server|router|routes?|r|fastify|hono|\w+(Router|App|Routes|Server))$/;
const TEST_PATH = /(^|\/)(__tests__|tests?|spec|e2e)\/|\.(test|spec)\.[cm]?[jt]sx?$/;

/**
 * `app.get("/x", handler)` declares a route; `axios.get("/x")` or `request(app).get("/x")` in a test only
 * calls one. Registrations need a server-like receiver, a handler argument, and a non-test file.
 */
function isRouteRegistration(ctx: Ctx, receiver: string, argCount: number | undefined): boolean {
  return (
    SERVER_RECEIVER.test(receiver) &&
    (argCount === undefined || argCount >= 2) &&
    !TEST_PATH.test(ctx.out.path)
  );
}

function visitRef(
  ctx: Ctx,
  node: Node,
  type: string,
  parentType: string | undefined,
  field: string | null,
  enclosing: () => string | null,
  push: (r: RawRef) => void,
  stack: { depth: number; name: string }[],
  depth: number,
): boolean {
  const line = lineOf(node);
  switch (type) {
    case "import_statement":
      return false;
    case "export_statement":
      return node.childForFieldName("source") === null;
    case "call_expression": {
      if (parentType === "decorator") return true;
      const fn = node.childForFieldName("function");
      if (fn?.type === "identifier" && fn.text === "require") return false;
      const callee = calleeRef(fn);
      if (!callee) return true;
      const ref: RawRef = { name: callee.name, kind: "call", line, enclosing: enclosing() };
      if (callee.qualifier) ref.qualifier = callee.qualifier;
      if (callee.member) ref.member = true;
      const n = argCount(node);
      if (n !== undefined) ref.argCount = n;
      push(ref);
      if (
        callee.qualifier &&
        HTTP_METHODS.has(callee.name) &&
        isRouteRegistration(ctx, callee.qualifier, n)
      ) {
        const path = stringValue(node.childForFieldName("arguments")?.namedChild(0));
        if (path?.startsWith("/")) ctx.out.routes.push({ method: callee.name.toUpperCase(), path, line });
      }
      return true;
    }
    case "new_expression": {
      const callee = calleeRef(node.childForFieldName("constructor"));
      if (!callee) return true;
      const ref: RawRef = { name: callee.name, kind: "new", line, enclosing: enclosing() };
      if (callee.qualifier) ref.qualifier = callee.qualifier;
      if (callee.member) ref.member = true;
      const n = argCount(node);
      if (n !== undefined) ref.argCount = n;
      push(ref);
      return true;
    }
    case "type_identifier": {
      if (field === "name" && parentType && TYPE_DECL_PARENTS.has(parentType)) return false;
      if (ctx.typeParams.has(node.text)) return false;
      push({ name: node.text, kind: "type", line, enclosing: enclosing() });
      return false;
    }
    case "nested_type_identifier": {
      const module = node.childForFieldName("module");
      const name = node.childForFieldName("name");
      if (name) {
        const ref: RawRef = { name: name.text, kind: "type", line, enclosing: enclosing() };
        if (module?.type === "identifier") ref.qualifier = module.text;
        push(ref);
      }
      return false;
    }
    case "jsx_opening_element":
    case "jsx_self_closing_element": {
      const callee = calleeRef(node.childForFieldName("name"));
      if (callee && (callee.member || /^[A-Z]/.test(callee.name))) {
        const ref: RawRef = { name: callee.name, kind: "jsx", line, enclosing: enclosing() };
        if (callee.qualifier) ref.qualifier = callee.qualifier;
        if (callee.member) ref.member = true;
        push(ref);
      }
      return true;
    }
    case "decorator": {
      const inner = node.namedChild(0);
      const callee = calleeRef(
        inner?.type === "call_expression" ? inner.childForFieldName("function") : inner,
      );
      if (callee) {
        // A decorator belongs to the scope around the declaration it decorates.
        const top = stack[stack.length - 1];
        const scope = top && top.depth === depth - 1 ? (stack[stack.length - 2]?.name ?? null) : enclosing();
        const ref: RawRef = { name: callee.name, kind: "decorator", line, enclosing: scope };
        if (callee.qualifier) ref.qualifier = callee.qualifier;
        if (callee.member) ref.member = true;
        push(ref);
      }
      return true;
    }
    case "member_expression":
    case "subscript_expression": {
      const env = envName(node);
      if (env) {
        ctx.out.envReads.push({ name: env, line });
        return false;
      }
      if (type === "member_expression" && parentType !== "call_expression" && field !== "function") {
        const obj = node.childForFieldName("object");
        const prop = node.childForFieldName("property");
        if (
          obj?.type === "identifier" &&
          prop &&
          ctx.namespaceLocals.has(obj.text) &&
          parentType !== "new_expression"
        ) {
          push({ name: prop.text, qualifier: obj.text, kind: "identifier", line, enclosing: enclosing() });
          return false;
        }
      }
      return true;
    }
    case "identifier": {
      if (!ctx.importLocals.has(node.text)) return false;
      if (field === "function" || field === "constructor" || field === "name" || field === "object")
        return false;
      if (parentType === "decorator" || (parentType === "variable_declarator" && field === "name"))
        return false;
      push({ name: node.text, kind: "identifier", line, enclosing: enclosing() });
      return false;
    }
  }
  return true;
}
