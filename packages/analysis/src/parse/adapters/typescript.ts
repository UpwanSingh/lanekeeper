import type { LanguageId, SymbolKind } from "@lanekeeper/protocol";
import type { Node, Tree } from "web-tree-sitter";
import { collapseWs, commentsWithin, normalizeBody, textExcluding } from "../normalize.js";
import { getQuery } from "../runtime.js";
import type { ImportDecl, RawReference, SpecialItem, SymbolDraft } from "../types.js";
import { type ExtractContext, field, type LanguageAdapter, line, stringValue } from "./types.js";

/**
 * TypeScript / TSX / JavaScript adapter. Node names verified against `@vscode/tree-sitter-wasm` 0.3.1 grammars
 * (see ADR 0001). The same adapter serves all three; JSX patterns are only compiled for tsx/js.
 */

const DECL_TYPES = new Set([
  "function_declaration",
  "function_signature",
  "generator_function_declaration",
  "class_declaration",
  "abstract_class_declaration",
  "interface_declaration",
  "type_alias_declaration",
  "enum_declaration",
  "lexical_declaration",
  "variable_declaration",
  "internal_module", // namespace
]);

const HTTP_METHODS = new Set(["get", "post", "put", "patch", "delete", "options", "head", "all"]);

function signatureOfFunction(node: Node): string {
  // everything except name and body: modifiers, type params, params, return type
  const body = field(node, "body");
  const name = field(node, "name");
  const excluded = [...commentsWithin(node), ...(body ? [body] : []), ...(name ? [name] : [])];
  return collapseWs(textExcluding(node, excluded))
    .replace(/^(export\s+)?(default\s+)?/, "")
    .replace(/^(async\s+)?function\*?\s*/, "$1")
    .replace(/^async\s*(?=[<(])/, "async")
    .replace(/=>$/, "")
    .replace(/;$/, "");
}

function memberSignature(member: Node): string | null {
  switch (member.type) {
    case "method_definition":
    case "method_signature":
    case "abstract_method_signature": {
      const name = field(member, "name")?.text ?? "";
      const sig = signatureOfFunction(member);
      if (/^(private|#)/.test(sig) || name.startsWith("#")) return null;
      return `${name}${sig}`;
    }
    case "public_field_definition":
    case "property_signature": {
      const name = field(member, "name")?.text ?? "";
      const type = field(member, "type")?.text ?? "";
      const text = collapseWs(textExcluding(member, commentsWithin(member)));
      if (/^private\b/.test(text) || name.startsWith("#")) return null;
      const optional = /\?\s*:/.test(text) || text.includes("?") ? "?" : "";
      return `${name}${optional}:${collapseWs(type)}`;
    }
    default:
      return null;
  }
}

/** Class signature: heritage + public member signatures (shape). Methods are separate symbols too. */
function signatureOfClass(node: Node): string {
  const heritage = node.children.find((c) => c.type === "class_heritage");
  const typeParams = field(node, "type_parameters");
  const body = field(node, "body");
  const members = body ? body.namedChildren.map(memberSignature).filter((m): m is string => m !== null) : [];
  return collapseWs(`${typeParams?.text ?? ""} ${heritage?.text ?? ""} {${members.join(";")}}`);
}

function signatureOfTypeLike(node: Node): string {
  const name = field(node, "name");
  return collapseWs(textExcluding(node, [...commentsWithin(node), ...(name ? [name] : [])])).replace(
    /^(export\s+)?(declare\s+)?/,
    "",
  );
}

interface Scope {
  qualifier: string;
  exported: boolean;
}

function isExportedStatement(node: Node): boolean {
  return node.parent?.type === "export_statement";
}

export class TypeScriptAdapter implements LanguageAdapter {
  constructor(public readonly lang: LanguageId) {}

  private get jsx(): boolean {
    return this.lang === "tsx" || this.lang === "js";
  }

  extractSymbols(tree: Tree, ctx: ExtractContext): SymbolDraft[] {
    const out: SymbolDraft[] = [];
    const exportedNames = collectExportClauseNames(tree.rootNode, ctx);
    const visitStatements = (container: Node, scope: Scope) => {
      for (const stmt of container.namedChildren) {
        let decl = stmt;
        // Inside a namespace, `export` only makes a member visible if the namespace itself is exported.
        let exported = false;
        if (stmt.type === "export_statement") {
          const d = field(stmt, "declaration") ?? stmt.namedChildren.find((c) => DECL_TYPES.has(c.type));
          if (!d) continue;
          decl = d;
          exported = scope.qualifier === "" || scope.exported;
        } else if (stmt.type === "expression_statement") {
          const inner = stmt.namedChildren[0];
          if (inner?.type === "internal_module") decl = inner;
          else continue;
        }
        this.visitDeclaration(
          decl,
          { qualifier: scope.qualifier, exported },
          exportedNames,
          out,
          visitStatements,
        );
      }
    };
    visitStatements(tree.rootNode, { qualifier: "", exported: false });
    return out;
  }

  private visitDeclaration(
    decl: Node,
    scope: Scope,
    exportedNames: Set<string>,
    out: SymbolDraft[],
    visitStatements: (container: Node, scope: Scope) => void,
  ): void {
    const q = (name: string) => (scope.qualifier ? `${scope.qualifier}.${name}` : name);
    const exportedOf = (name: string) =>
      scope.exported || (scope.qualifier === "" && exportedNames.has(name));
    switch (decl.type) {
      case "function_declaration":
      case "generator_function_declaration":
      case "function_signature": {
        const name = field(decl, "name")?.text;
        if (!name) return;
        out.push({
          kind: "function",
          name,
          qualifiedName: q(name),
          startLine: line(decl),
          endLine: decl.endPosition.row + 1,
          exported: exportedOf(name),
          signatureText: signatureOfFunction(decl),
          bodyText: normalizeBody(field(decl, "body")),
        });
        return;
      }
      case "class_declaration":
      case "abstract_class_declaration": {
        const name = field(decl, "name")?.text;
        if (!name) return;
        const body = field(decl, "body");
        out.push({
          kind: "class",
          name,
          qualifiedName: q(name),
          startLine: line(decl),
          endLine: decl.endPosition.row + 1,
          exported: exportedOf(name),
          signatureText: signatureOfClass(decl),
          bodyText: normalizeBody(body),
        });
        if (body) {
          for (const m of body.namedChildren) {
            if (m.type !== "method_definition" && m.type !== "abstract_method_signature") continue;
            const mname = field(m, "name")?.text;
            if (!mname) continue;
            out.push({
              kind: "method",
              name: mname,
              qualifiedName: `${q(name)}.${mname}`,
              startLine: line(m),
              endLine: m.endPosition.row + 1,
              exported: exportedOf(name) && !/^(private|#)/.test(collapseWs(m.text)),
              signatureText: signatureOfFunction(m),
              bodyText: normalizeBody(field(m, "body")),
            });
          }
        }
        return;
      }
      case "interface_declaration":
      case "type_alias_declaration":
      case "enum_declaration": {
        const name = field(decl, "name")?.text;
        if (!name) return;
        const kind: SymbolKind =
          decl.type === "interface_declaration"
            ? "interface"
            : decl.type === "enum_declaration"
              ? "enum"
              : "type";
        const sig = signatureOfTypeLike(decl);
        out.push({
          kind,
          name,
          qualifiedName: q(name),
          startLine: line(decl),
          endLine: decl.endPosition.row + 1,
          exported: exportedOf(name),
          signatureText: sig,
          bodyText: sig,
        });
        return;
      }
      case "lexical_declaration":
      case "variable_declaration": {
        const isConst = decl.children[0]?.type === "const";
        for (const d of decl.namedChildren) {
          if (d.type !== "variable_declarator") continue;
          const nameNode = field(d, "name");
          if (!nameNode || nameNode.type !== "identifier") continue; // destructuring: skip
          const name = nameNode.text;
          const value = field(d, "value");
          const typeAnn = field(d, "type");
          if (
            value &&
            (value.type === "arrow_function" ||
              value.type === "function_expression" ||
              value.type === "function")
          ) {
            out.push({
              kind: "function",
              name,
              qualifiedName: q(name),
              startLine: line(d),
              endLine: d.endPosition.row + 1,
              exported: exportedOf(name),
              signatureText: signatureOfFunction(value),
              bodyText: normalizeBody(field(value, "body")),
            });
            continue;
          }
          if (value?.type === "call_expression" && field(value, "function")?.text === "require") continue;
          out.push({
            kind: isConst ? "constant" : "variable",
            name,
            qualifiedName: q(name),
            startLine: line(d),
            endLine: d.endPosition.row + 1,
            exported: exportedOf(name),
            signatureText: collapseWs(typeAnn?.text ?? ""),
            bodyText: normalizeBody(value),
          });
        }
        return;
      }
      case "internal_module": {
        const name = field(decl, "name")?.text;
        const body = field(decl, "body");
        if (!name) return;
        out.push({
          kind: "module",
          name,
          qualifiedName: q(name),
          startLine: line(decl),
          endLine: decl.endPosition.row + 1,
          exported: exportedOf(name),
          signatureText: "",
          bodyText: normalizeBody(body),
        });
        if (body) visitStatements(body, { qualifier: q(name), exported: exportedOf(name) });
        return;
      }
      default:
        return;
    }
  }

  private referenceQuery(): string {
    const common = `
      (call_expression function: (identifier) @call)
      (call_expression function: (member_expression object: (_) @qual property: (property_identifier) @member))
      (new_expression constructor: (identifier) @new)
      (new_expression constructor: (member_expression object: (_) @newqual property: (property_identifier) @newmember))
      (decorator (identifier) @decorator)
    `;
    if (this.lang === "js") {
      // JavaScript has no type positions; class heritage is a bare expression.
      return `${common}
      (class_heritage (identifier) @extends)
      (jsx_opening_element name: (identifier) @jsx)
      (jsx_self_closing_element name: (identifier) @jsx)`;
    }
    const typed = `${common}
      (type_identifier) @type
      (extends_clause value: (identifier) @extends)`;
    return this.lang === "tsx"
      ? `${typed}
      (jsx_opening_element name: (identifier) @jsx)
      (jsx_self_closing_element name: (identifier) @jsx)`
      : typed;
  }

  async extractReferences(
    tree: Tree,
    _ctx: ExtractContext,
  ): Promise<Omit<RawReference, "enclosingSymbolId">[]> {
    const q = await getQuery(this.lang, "references", this.referenceQuery());
    const out: Omit<RawReference, "enclosingSymbolId">[] = [];
    // Definition name positions are excluded from type references.
    const defNames = new Set<number>();
    for (const n of tree.rootNode.descendantsOfType([
      "class_declaration",
      "abstract_class_declaration",
      "interface_declaration",
      "type_alias_declaration",
      "type_parameter",
    ])) {
      const name = field(n, "name");
      if (name) defNames.add(name.startIndex);
    }
    for (const m of q.matches(tree.rootNode)) {
      const caps = new Map(m.captures.map((c) => [c.name, c.node] as const));
      const push = (name: string, node: Node, k: RawReference["kind"], qualifier?: Node) => {
        if (k === "type" && isTypeParameterInScope(node)) return;
        const kind = k === "call" && isDecoratorCall(node) ? "decorator" : k;
        const ref: Omit<RawReference, "enclosingSymbolId"> = {
          name,
          kind,
          line: line(node),
          startIndex: node.startIndex,
        };
        if (qualifier) {
          const qt = qualifier.text;
          // only simple receivers are useful (identifier, this, super); drop complex expressions
          if (qualifier.type === "identifier" || qualifier.type === "this" || qualifier.type === "super")
            ref.qualifier = qt;
          else return;
        }
        out.push(ref);
      };
      const call = caps.get("call");
      if (call) push(call.text, call, "call");
      const member = caps.get("member");
      if (member) push(member.text, member, "call", caps.get("qual"));
      const nw = caps.get("new");
      if (nw) push(nw.text, nw, "new");
      const nm = caps.get("newmember");
      if (nm) push(nm.text, nm, "new", caps.get("newqual"));
      const ty = caps.get("type");
      if (ty && !defNames.has(ty.startIndex)) push(ty.text, ty, "type");
      const ex = caps.get("extends");
      if (ex) push(ex.text, ex, "extends");
      const deco = caps.get("decorator");
      if (deco) push(deco.text, deco, "decorator");
      const jsx = caps.get("jsx");
      if (jsx) push(jsx.text, jsx, "jsx");
    }
    return out;
  }

  extractImports(tree: Tree, _ctx: ExtractContext): ImportDecl[] {
    const out: ImportDecl[] = [];
    for (const stmt of tree.rootNode.namedChildren) {
      if (stmt.type === "import_statement") {
        const source = stringValue(field(stmt, "source"));
        if (source === null) continue;
        const clause = stmt.namedChildren.find((c) => c.type === "import_clause");
        if (!clause) {
          out.push({ localName: "*", importedName: "*", module: source, relativeLevel: 0, line: line(stmt) });
          continue;
        }
        for (const part of clause.namedChildren) {
          if (part.type === "identifier") {
            out.push({
              localName: part.text,
              importedName: "default",
              module: source,
              relativeLevel: 0,
              line: line(stmt),
            });
          } else if (part.type === "namespace_import") {
            const id = part.namedChildren.find((c) => c.type === "identifier");
            if (id)
              out.push({
                localName: id.text,
                importedName: "*",
                module: source,
                relativeLevel: 0,
                line: line(stmt),
              });
          } else if (part.type === "named_imports") {
            for (const spec of part.namedChildren) {
              if (spec.type !== "import_specifier") continue;
              const name = field(spec, "name")?.text;
              const alias = field(spec, "alias")?.text;
              if (name)
                out.push({
                  localName: alias ?? name,
                  importedName: name,
                  module: source,
                  relativeLevel: 0,
                  line: line(stmt),
                });
            }
          }
        }
        continue;
      }
      if (stmt.type === "export_statement") {
        const source = stringValue(field(stmt, "source"));
        if (source === null) continue;
        const clause = stmt.namedChildren.find((c) => c.type === "export_clause");
        if (!clause) {
          out.push({
            localName: "*",
            importedName: "*",
            module: source,
            relativeLevel: 0,
            line: line(stmt),
            reexport: true,
          });
          continue;
        }
        for (const spec of clause.namedChildren) {
          const name = field(spec, "name")?.text;
          const alias = field(spec, "alias")?.text;
          if (name)
            out.push({
              localName: alias ?? name,
              importedName: name,
              module: source,
              relativeLevel: 0,
              line: line(stmt),
              reexport: true,
            });
        }
        continue;
      }
      // const x = require("./m")  /  const { a, b } = require("./m")
      if (stmt.type === "lexical_declaration" || stmt.type === "variable_declaration") {
        for (const d of stmt.namedChildren) {
          if (d.type !== "variable_declarator") continue;
          const value = field(d, "value");
          if (value?.type !== "call_expression" || field(value, "function")?.text !== "require") continue;
          const arg = field(value, "arguments")?.namedChildren[0];
          const source = stringValue(arg ?? null);
          if (source === null) continue;
          const nameNode = field(d, "name");
          if (!nameNode) continue;
          if (nameNode.type === "identifier") {
            out.push({
              localName: nameNode.text,
              importedName: "*",
              module: source,
              relativeLevel: 0,
              line: line(stmt),
            });
          } else if (nameNode.type === "object_pattern") {
            for (const p of nameNode.namedChildren) {
              if (p.type === "shorthand_property_identifier_pattern") {
                out.push({
                  localName: p.text,
                  importedName: p.text,
                  module: source,
                  relativeLevel: 0,
                  line: line(stmt),
                });
              } else if (p.type === "pair_pattern") {
                const key = field(p, "key")?.text;
                const val = field(p, "value")?.text;
                if (key && val)
                  out.push({
                    localName: val,
                    importedName: key,
                    module: source,
                    relativeLevel: 0,
                    line: line(stmt),
                  });
              }
            }
          }
        }
      }
    }
    return out;
  }

  async extractSpecials(tree: Tree, ctx: ExtractContext): Promise<SpecialItem[]> {
    const out: SpecialItem[] = [];
    const q = await getQuery(
      this.lang,
      "specials",
      `
      (call_expression
        function: (member_expression object: (identifier) @obj property: (property_identifier) @method)
        arguments: (arguments . (string (string_fragment) @path))) @route
      (member_expression object: (member_expression object: (identifier) @penv property: (property_identifier) @pname) property: (property_identifier) @envname) @env
      (subscript_expression object: (member_expression object: (identifier) @senv property: (property_identifier) @sname) index: (string (string_fragment) @envkey)) @env2
      `,
    );
    for (const m of q.matches(tree.rootNode)) {
      const caps = new Map(m.captures.map((c) => [c.name, c.node] as const));
      const method = caps.get("method")?.text.toLowerCase();
      const path = caps.get("path")?.text;
      if (method && path && HTTP_METHODS.has(method) && path.startsWith("/")) {
        const route = caps.get("route");
        const verb = method === "all" ? "ALL" : method.toUpperCase();
        out.push({
          kind: "route",
          key: `route:${verb} ${normalizeRoutePath(path)}`,
          line: line(route ?? tree.rootNode),
        });
        continue;
      }
      if (caps.get("penv")?.text === "process" && caps.get("pname")?.text === "env") {
        const name = caps.get("envname")?.text;
        if (name) out.push({ kind: "env", key: `env:${name}`, line: line(caps.get("env") ?? tree.rootNode) });
        continue;
      }
      if (caps.get("senv")?.text === "process" && caps.get("sname")?.text === "env") {
        const name = caps.get("envkey")?.text;
        if (name)
          out.push({ kind: "env", key: `env:${name}`, line: line(caps.get("env2") ?? tree.rootNode) });
      }
    }
    // Next.js file routes: app/**/route.ts exports GET/POST/…; pages/api/**.
    const m = /^(?:src\/)?app\/(.*?)\/?route\.(?:ts|tsx|js|mjs)$/.exec(ctx.path);
    if (m) {
      const routePath = `/${(m[1] ?? "")
        .replace(/\(.*?\)\/?/g, "")
        .replace(/\[\.\.\.(\w+)\]/g, "*$1")
        .replace(/\[(\w+)\]/g, ":$1")}`;
      for (const stmt of tree.rootNode.namedChildren) {
        if (stmt.type !== "export_statement") continue;
        const decl = field(stmt, "declaration");
        const names: string[] = [];
        if (decl?.type === "function_declaration") names.push(field(decl, "name")?.text ?? "");
        if (decl?.type === "lexical_declaration")
          for (const d of decl.namedChildren) names.push(field(d, "name")?.text ?? "");
        for (const n of names) {
          if (HTTP_METHODS.has(n.toLowerCase()) && n === n.toUpperCase()) {
            out.push({ kind: "route", key: `route:${n} ${normalizeRoutePath(routePath)}`, line: line(stmt) });
          }
        }
      }
    }
    const pages = /^(?:src\/)?pages\/api\/(.*?)(?:\/index)?\.(?:ts|tsx|js|mjs)$/.exec(ctx.path);
    if (pages) {
      const routePath = `/api/${(pages[1] ?? "").replace(/\[\.\.\.(\w+)\]/g, "*$1").replace(/\[(\w+)\]/g, ":$1")}`;
      out.push({ kind: "route", key: `route:ALL ${normalizeRoutePath(routePath)}`, line: 1 });
    }
    return out;
  }
}

/** True when `node` names a call that is itself a decorator (`@Component({...})`, `@app.get("/")`). */
export function isDecoratorCall(node: Node): boolean {
  let cur: Node | null = node.parent;
  while (
    cur &&
    (cur.type === "member_expression" ||
      cur.type === "attribute" ||
      cur.type === "call_expression" ||
      cur.type === "call")
  ) {
    if (cur.parent?.type === "decorator") return true;
    cur = cur.parent;
  }
  return false;
}

/** True when a type identifier refers to a generic parameter declared by an enclosing declaration. */
function isTypeParameterInScope(node: Node): boolean {
  const name = node.text;
  for (let cur: Node | null = node.parent; cur; cur = cur.parent) {
    const params = cur.childForFieldName("type_parameters");
    if (params?.namedChildren.some((p) => p.childForFieldName("name")?.text === name)) return true;
  }
  return false;
}

/** Names exported via `export { a, b as c }` (without `from`) and `module.exports = { a, b }` / `exports.a =`. */
function collectExportClauseNames(root: Node, ctx: ExtractContext): Set<string> {
  const names = new Set<string>();
  for (const stmt of root.namedChildren) {
    if (stmt.type === "export_statement" && !field(stmt, "source")) {
      const clause = stmt.namedChildren.find((c) => c.type === "export_clause");
      for (const spec of clause?.namedChildren ?? []) {
        const name = field(spec, "name")?.text;
        if (name) names.add(name);
      }
      // `export default foo;`
      const def = stmt.namedChildren.find((c) => c.type === "identifier");
      if (def && stmt.text.startsWith("export default")) names.add(def.text);
    }
    if (ctx.lang === "js" && stmt.type === "expression_statement") {
      const expr = stmt.namedChildren[0];
      if (expr?.type !== "assignment_expression") continue;
      const left = field(expr, "left")?.text ?? "";
      const right = field(expr, "right");
      if (left === "module.exports" && right?.type === "object") {
        for (const p of right.namedChildren) {
          if (p.type === "shorthand_property_identifier") names.add(p.text);
          else if (p.type === "pair") {
            const v = field(p, "value");
            if (v?.type === "identifier") names.add(v.text);
          }
        }
      } else if (/^(module\.)?exports\.\w+$/.test(left) && right?.type === "identifier") {
        names.add(right.text);
      }
    }
  }
  return names;
}

/** `/users/:id`, `/users/{id}`, `/users/<id>` → `/users/:id`; trailing slash removed. */
export function normalizeRoutePath(p: string): string {
  return (
    p
      .replace(/\{(\w+)[^}]*\}/g, ":$1")
      .replace(/<(?:\w+:)?(\w+)>/g, ":$1")
      .replace(/\/+$/, "") || "/"
  );
}
