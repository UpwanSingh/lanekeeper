// Deterministic synthetic codebase for performance budgets: `count` files spread over packages, each with
// a class, functions, an interface and imports of neighbouring files, mixing TS, TSX, JS and Python.

export interface SyntheticFile {
  path: string;
  content: string;
}

function tsFile(i: number, count: number): SyntheticFile {
  const pkg = `packages/p${i % 50}`;
  const dep = (i + 1) % count;
  const lines = [
    `import { fn${dep}, Model${dep} } from "../../p${dep % 50}/src/mod${dep}";`,
    `import type { Config } from "../config";`,
    "",
    `export interface Model${i} {`,
    "  id: string;",
    "  name: string;",
    `  parent?: Model${dep};`,
    "}",
    "",
    `export class Service${i} {`,
    "  private cache = new Map<string, number>();",
    "  constructor(private readonly config: Config) {}",
    `  async load(id: string): Promise<Model${i}> {`,
    `    const parent = await fn${dep}(id, this.config);`,
    `    return { id, name: "m${i}", parent };`,
    "  }",
    "  size(): number {",
    "    return this.cache.size;",
    "  }",
    "}",
    "",
    `export function fn${i}(id: string, config: Config): Promise<Model${i}> {`,
    `  return new Service${i}(config).load(id);`,
    "}",
    "",
    `export const LIMIT_${i} = ${i % 100};`,
  ];
  for (let k = 0; k < 8; k++) {
    lines.push(
      "",
      `export function helper${i}_${k}(a: number, b = ${k}): number {`,
      `  if (a > b) return helper${i}_${(k + 1) % 8}(a - 1, b);`,
      "  return a * b + LIMIT_" + i + ";",
      "}",
    );
  }
  return { path: `${pkg}/src/mod${i}.ts`, content: `${lines.join("\n")}\n` };
}

function pyFile(i: number): SyntheticFile {
  const lines = [
    "import os",
    `from .base import Base${i % 7}`,
    "",
    `class Handler${i}(Base${i % 7}):`,
    '    """Handles things."""',
    "    retries: int = 3",
    "",
    "    def __init__(self, client, timeout=5):",
    "        self.client = client",
    "        self.timeout = timeout",
    "",
    "    def run(self, payload: dict) -> dict:",
    `        return self.client.send(payload, os.environ.get("URL_${i % 13}"))`,
    "",
    "",
    `def make_${i}(client):`,
    `    return Handler${i}(client)`,
  ];
  return { path: `services/s${i % 20}/handler_${i}.py`, content: `${lines.join("\n")}\n` };
}

function jsxFile(i: number): SyntheticFile {
  const content = `import React from "react";
import { fn${i} } from "../src/mod${i}";

export function Card${i}({ title, items }) {
  const [open, setOpen] = React.useState(false);
  return (
    <section onClick={() => setOpen(!open)}>
      <h2>{title}</h2>
      {items.map((x) => <Row${i} key={x.id} item={x} />)}
    </section>
  );
}

export const Row${i} = ({ item }) => <div>{item.name}</div>;
`;
  return { path: `apps/web/components/Card${i}.tsx`, content };
}

/** 70% TypeScript, 20% Python, 10% TSX — roughly what a mixed product repo looks like. */
export function syntheticFiles(count: number): SyntheticFile[] {
  const files: SyntheticFile[] = [];
  for (let i = 0; i < count; i++) {
    const r = i % 10;
    files.push(r < 7 ? tsFile(i, count) : r < 9 ? pyFile(i) : jsxFile(i));
  }
  return files;
}
