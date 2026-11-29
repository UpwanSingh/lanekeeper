// Generates the docs' reference data from the source of truth, before every build:
// - src/generated/cli.json: every CLI command from the CLI's own command definitions;
// - src/generated/config.json: every config field from the zod schema (via JSON Schema);
// - public/schema/config.json: the JSON Schema itself, for editors (yaml-language-server).
// Then renders the OG images (scripts/og.ts).
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { LanekeeperConfigSchema } from "@lanekeeper/protocol";
import { COMMANDS, VERSION } from "lanekeeper";
import { z } from "zod";
import { BASE_AUTH, BERLIN_REPORT, loginExample, MOSCOW_AUTH } from "./example.ts";
import { renderOgImages } from "./og.ts";
import { siteUrl } from "./site-url.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const out = (rel: string, data: unknown) => {
  const path = `${root}${rel}`;
  mkdirSync(path.slice(0, path.lastIndexOf("/")), { recursive: true });
  writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`);
};

const commands = COMMANDS.map((c) => ({
  name: c.name,
  usage: c.usage,
  summary: c.summary,
  group: c.group,
  options: (c.options ?? []).map((o) => ({
    name: o.name,
    short: o.short ?? null,
    type: o.type,
    description: o.description,
  })),
}));
out("src/generated/cli.json", { version: VERSION, commands });

type JsonSchema = {
  type?: string | string[];
  description?: string;
  default?: unknown;
  enum?: unknown[];
  const?: unknown;
  properties?: Record<string, JsonSchema>;
  anyOf?: JsonSchema[];
  items?: JsonSchema;
  minimum?: number;
  maximum?: number;
  propertyNames?: JsonSchema;
};

const schema = z.toJSONSchema(LanekeeperConfigSchema, { io: "input", unrepresentable: "any" }) as JsonSchema;
out("public/schema/config.json", {
  $id: `${siteUrl()}/schema/config.json`,
  title: "Lanekeeper configuration (.lanekeeper/config.yml)",
  ...schema,
});

function typeOf(s: JsonSchema): string {
  if (s.enum) return s.enum.map((v) => JSON.stringify(v)).join(" | ");
  if (s.const !== undefined) return JSON.stringify(s.const);
  if (s.anyOf) return s.anyOf.map(typeOf).join(" | ");
  if (s.type === "array") return `${s.items ? typeOf(s.items) : "unknown"}[]`;
  if (s.type === "object" && s.propertyNames) return `map of ${typeOf(s.propertyNames)}`;
  const t = Array.isArray(s.type) ? s.type.join(" | ") : (s.type ?? "unknown");
  const range = s.minimum !== undefined && s.maximum !== undefined ? ` (${s.minimum}–${s.maximum})` : "";
  return `${t}${range}`;
}

/** One row per leaf field, nested objects flattened to dotted keys. */
const rows: { key: string; type: string; default: string | null; description: string }[] = [];
const walk = (props: Record<string, JsonSchema>, prefix: string) => {
  for (const [name, s] of Object.entries(props)) {
    const key = `${prefix}${name}`;
    if (s.type === "object" && s.properties && !s.propertyNames) walk(s.properties, `${key}.`);
    else
      rows.push({
        key,
        type: typeOf(s),
        default: s.default === undefined ? null : JSON.stringify(s.default),
        description: s.description ?? "",
      });
  }
};
walk(schema.properties ?? {}, "");
const undocumented = rows.filter((r) => !r.description).map((r) => r.key);
if (undocumented.length) throw new Error(`config fields without a description: ${undocumented.join(", ")}`);
out("src/generated/config.json", rows);

const scenarios = readdirSync(`${root}../../bench/scenarios`, { withFileTypes: true }).filter((d) =>
  d.isDirectory(),
);
out("src/generated/bench.json", {
  scenarios: scenarios.length,
  realistic: scenarios.filter((d) => d.name.startsWith("real-")).length,
});

out("src/generated/example.json", {
  base: BASE_AUTH,
  moscow: MOSCOW_AUTH,
  berlin: BERLIN_REPORT,
  ...(await loginExample()),
});

await renderOgImages(root);
console.log(`generated: ${commands.length} commands, ${rows.length} config fields`);
