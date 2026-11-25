import type { SymbolKind } from "@lanekeeper/protocol";
import type { Node, Tree } from "web-tree-sitter";
import { collapseWs, commentsWithin, normalizeBody, textExcluding } from "../normalize.js";
import { getQuery } from "../runtime.js";
import type { ImportDecl, RawReference, SpecialItem, SymbolDraft } from "../types.js";
import { type ExtractContext, field, type LanguageAdapter, line, stringValue } from "./types.js";
import { isDecoratorCall, normalizeRoutePath } from "./typescript.js";

/** Python adapter. Node names verified against tree-sitter-python (ABI 15) in `@vscode/tree-sitter-wasm` 0.3.1. */

const HTTP_METHODS = new Set(["get", "post", "put", "patch", "delete", "options", "head"]);

function unwrapDecorated(node: Node): { def: Node; decorators: Node[] } {
  if (node.type !== "decorated_definition") return { def: node, decorators: [] };
  const def = field(node, "definition") ?? node;
  return { def, decorators: node.namedChildren.filter((c) => c.type === "decorator") };
}

function functionSignature(def: Node, decorators: Node[]): string {
  const body = field(def, "body");
  const name = field(def, "name");
  const text = collapseWs(
    textExcluding(def, [...commentsWithin(def), ...(body ? [body] : []), ...(name ? [name] : [])]),
  );
  const decos = decorators.map((d) => collapseWs(d.text)).join(" ");
  return collapseWs(`${decos} ${text}`);
}

function classSignature(def: Node): string {
  const supers = field(def, "superclasses");
  const body = field(def, "body");
  const fields: string[] = [];
  if (body) {
    for (const stmt of body.namedChildren) {
      if (stmt.type === "expression_statement") {
        const a = stmt.namedChildren[0];
        if (a?.type === "assignment") {
          const left = field(a, "left")?.text ?? "";
          const type = field(a, "type")?.text ?? "";
          if (!left.startsWith("_")) fields.push(`${left}:${collapseWs(type)}`);
        }
      } else {
        const { def: m, decorators } = unwrapDecorated(stmt);
        if (m.type === "function_definition") {
          const mname = field(m, "name")?.text ?? "";
          if (!mname.startsWith("_") || mname === "__init__")
            fields.push(`${mname}${functionSignature(m, decorators)}`);
        }
      }
    }
  }
  return collapseWs(`${supers?.text ?? ""} {${fields.join(";")}}`);
}

function moduleAll(root: Node): Set<string> | null {
  for (const stmt of root.namedChildren) {
    if (stmt.type !== "expression_statement") continue;
    const a = stmt.namedChildren[0];
    if (a?.type !== "assignment" || field(a, "left")?.text !== "__all__") continue;
    const right = field(a, "right");
    if (!right) continue;
    const names = new Set<string>();
    for (const s of right.descendantsOfType("string")) {
      const v = stringValue(s);
      if (v !== null) names.add(v);
    }
    return names;
  }
  return null;
}

export class PythonAdapter implements LanguageAdapter {
  readonly lang = "py" as const;

  extractSymbols(tree: Tree, _ctx: ExtractContext): SymbolDraft[] {
    const out: SymbolDraft[] = [];
    const all = moduleAll(tree.rootNode);
    const isExported = (name: string) => (all ? all.has(name) : !name.startsWith("_"));

    const visit = (container: Node, qualifier: string, inClass: boolean) => {
      for (const stmt of container.namedChildren) {
        const { def, decorators } = unwrapDecorated(stmt);
        const q = (n: string) => (qualifier ? `${qualifier}.${n}` : n);
        if (def.type === "function_definition") {
          const name = field(def, "name")?.text;
          if (!name) continue;
          const topExported = qualifier
            ? isExported(qualifier.split(".")[0] ?? "") && !name.startsWith("_")
            : isExported(name);
          out.push({
            kind: inClass ? "method" : "function",
            name,
            qualifiedName: q(name),
            startLine: line(stmt),
            endLine: def.endPosition.row + 1,
            exported:
              topExported || (inClass && name === "__init__" && isExported(qualifier.split(".")[0] ?? "")),
            signatureText: functionSignature(def, decorators),
            bodyText: normalizeBody(field(def, "body")),
          });
          continue;
        }
        if (def.type === "class_definition") {
          const name = field(def, "name")?.text;
          if (!name) continue;
          const body = field(def, "body");
          out.push({
            kind: "class",
            name,
            qualifiedName: q(name),
            startLine: line(stmt),
            endLine: def.endPosition.row + 1,
            exported: qualifier ? isExported(qualifier.split(".")[0] ?? "") : isExported(name),
            signatureText: collapseWs(`${decorators.map((d) => d.text).join(" ")} ${classSignature(def)}`),
            bodyText: normalizeBody(body),
          });
          if (body) visit(body, q(name), true);
          continue;
        }
        if (!inClass && def.type === "expression_statement") {
          const a = def.namedChildren[0];
          if (a?.type !== "assignment") continue;
          const left = field(a, "left");
          if (!left || left.type !== "identifier") continue;
          const name = left.text;
          if (name === "__all__") continue;
          const right = field(a, "right");
          const type = field(a, "type");
          const kind: SymbolKind = /^[A-Z][A-Z0-9_]*$/.test(name) ? "constant" : "variable";
          out.push({
            kind,
            name,
            qualifiedName: q(name),
            startLine: line(stmt),
            endLine: def.endPosition.row + 1,
            exported: isExported(name),
            signatureText: collapseWs(type?.text ?? ""),
            bodyText: normalizeBody(right),
          });
        }
      }
    };
    visit(tree.rootNode, "", false);
    return out;
  }

  async extractReferences(
    tree: Tree,
    _ctx: ExtractContext,
  ): Promise<Omit<RawReference, "enclosingSymbolId">[]> {
    const q = await getQuery(
      this.lang,
      "references",
      `
      (call function: (identifier) @call)
      (call function: (attribute object: (_) @qual attribute: (identifier) @member))
      (decorator (identifier) @decorator)
      (decorator (attribute object: (identifier) @dqual attribute: (identifier) @dmember))
      (type (identifier) @type)
      (type (generic_type (identifier) @type))
      (type (subscript value: (identifier) @type))
      (class_definition superclasses: (argument_list (identifier) @extends))
      `,
    );
    const out: Omit<RawReference, "enclosingSymbolId">[] = [];
    for (const m of q.matches(tree.rootNode)) {
      const caps = new Map(m.captures.map((c) => [c.name, c.node] as const));
      const push = (name: string, node: Node, k: RawReference["kind"], qualifier?: Node) => {
        const kind = k === "call" && isDecoratorCall(node) ? "decorator" : k;
        const ref: Omit<RawReference, "enclosingSymbolId"> = {
          name,
          kind,
          line: line(node),
          startIndex: node.startIndex,
        };
        if (qualifier) {
          if (qualifier.type !== "identifier") return;
          ref.qualifier = qualifier.text;
        }
        out.push(ref);
      };
      const call = caps.get("call");
      if (call) push(call.text, call, "call");
      const member = caps.get("member");
      if (member) push(member.text, member, "call", caps.get("qual"));
      const deco = caps.get("decorator");
      if (deco) push(deco.text, deco, "decorator");
      const dm = caps.get("dmember");
      if (dm) push(dm.text, dm, "decorator", caps.get("dqual"));
      const ty = caps.get("type");
      if (ty) push(ty.text, ty, "type");
      const ex = caps.get("extends");
      if (ex) push(ex.text, ex, "extends");
    }
    return out;
  }

  extractImports(tree: Tree, _ctx: ExtractContext): ImportDecl[] {
    const out: ImportDecl[] = [];
    const dotted = (n: Node | null) => (n ? n.text : "");
    for (const stmt of tree.rootNode.descendantsOfType(["import_statement", "import_from_statement"])) {
      if (stmt.type === "import_statement") {
        for (const n of stmt.namedChildren) {
          if (n.type === "dotted_name") {
            const mod = n.text;
            const local = mod.split(".")[0] ?? mod;
            out.push({
              localName: local,
              importedName: "*",
              module: mod,
              relativeLevel: 0,
              line: line(stmt),
            });
          } else if (n.type === "aliased_import") {
            const mod = dotted(field(n, "name"));
            const alias = field(n, "alias")?.text ?? mod;
            out.push({
              localName: alias,
              importedName: "*",
              module: mod,
              relativeLevel: 0,
              line: line(stmt),
            });
          }
        }
        continue;
      }
      const modNode = field(stmt, "module_name");
      let module = "";
      let level = 0;
      if (modNode?.type === "relative_import") {
        const prefix = modNode.namedChildren.find((c) => c.type === "import_prefix");
        level = prefix ? prefix.text.length : 0;
        module = modNode.namedChildren.find((c) => c.type === "dotted_name")?.text ?? "";
      } else {
        module = modNode?.text ?? "";
      }
      const names = stmt.namedChildren.filter((c) => c.startIndex !== modNode?.startIndex);
      if (
        stmt.text.includes("import *") &&
        names.every((n) => n.type !== "dotted_name" && n.type !== "aliased_import")
      ) {
        out.push({ localName: "*", importedName: "*", module, relativeLevel: level, line: line(stmt) });
        continue;
      }
      for (const n of names) {
        if (n.type === "dotted_name") {
          out.push({
            localName: n.text,
            importedName: n.text,
            module,
            relativeLevel: level,
            line: line(stmt),
          });
        } else if (n.type === "aliased_import") {
          const name = dotted(field(n, "name"));
          const alias = field(n, "alias")?.text ?? name;
          out.push({ localName: alias, importedName: name, module, relativeLevel: level, line: line(stmt) });
        } else if (n.type === "wildcard_import") {
          out.push({ localName: "*", importedName: "*", module, relativeLevel: level, line: line(stmt) });
        }
      }
    }
    return out;
  }

  async extractSpecials(tree: Tree, _ctx: ExtractContext): Promise<SpecialItem[]> {
    const out: SpecialItem[] = [];
    const q = await getQuery(
      this.lang,
      "specials",
      `
      (decorator (call function: (attribute object: (identifier) @obj attribute: (identifier) @method) arguments: (argument_list . (string) @path))) @route
      (subscript value: (attribute object: (identifier) @eobj attribute: (identifier) @eattr) subscript: (string) @ekey) @env
      (call function: (attribute object: (identifier) @gobj attribute: (identifier) @gattr) arguments: (argument_list . (string) @gkey)) @env2
      (call function: (attribute object: (attribute object: (identifier) @hobj attribute: (identifier) @hattr) attribute: (identifier) @hget) arguments: (argument_list . (string) @hkey)) @env3
      `,
    );
    for (const m of q.matches(tree.rootNode)) {
      const caps = new Map(m.captures.map((c) => [c.name, c.node] as const));
      const method = caps.get("method")?.text.toLowerCase();
      const path = stringValue(caps.get("path") ?? null);
      if (method && path !== null) {
        const routeNode = caps.get("route") ?? tree.rootNode;
        if (HTTP_METHODS.has(method)) {
          out.push({
            kind: "route",
            key: `route:${method.toUpperCase()} ${normalizeRoutePath(path)}`,
            line: line(routeNode),
          });
        } else if (method === "route" || method === "api_route") {
          const methods = /methods\s*=\s*[[(]([^\])]*)[\])]/.exec(routeNode.text);
          const verbs = methods
            ? (methods[1] ?? "")
                .split(",")
                .map((s) =>
                  s
                    .trim()
                    .replace(/^["']|["']$/g, "")
                    .toUpperCase(),
                )
                .filter(Boolean)
            : ["GET"];
          for (const v of verbs)
            out.push({ kind: "route", key: `route:${v} ${normalizeRoutePath(path)}`, line: line(routeNode) });
        }
        continue;
      }
      if (caps.get("eobj")?.text === "os" && caps.get("eattr")?.text === "environ") {
        const k = stringValue(caps.get("ekey") ?? null);
        if (k !== null)
          out.push({ kind: "env", key: `env:${k}`, line: line(caps.get("env") ?? tree.rootNode) });
        continue;
      }
      if (caps.get("gobj")?.text === "os" && caps.get("gattr")?.text === "getenv") {
        const k = stringValue(caps.get("gkey") ?? null);
        if (k !== null)
          out.push({ kind: "env", key: `env:${k}`, line: line(caps.get("env2") ?? tree.rootNode) });
        continue;
      }
      if (
        caps.get("hobj")?.text === "os" &&
        caps.get("hattr")?.text === "environ" &&
        caps.get("hget")?.text === "get"
      ) {
        const k = stringValue(caps.get("hkey") ?? null);
        if (k !== null)
          out.push({ kind: "env", key: `env:${k}`, line: line(caps.get("env3") ?? tree.rootNode) });
      }
    }
    return out;
  }
}
