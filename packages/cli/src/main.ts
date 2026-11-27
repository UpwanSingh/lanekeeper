import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { COMMANDS, type CommandDef, EXIT, errorExit, telemetryEnabled, VERSION } from "./commands.ts";
import { c, print } from "./output.ts";
import { sendTelemetry, telemetryEvent } from "./telemetry.ts";

const GROUPS: CommandDef["group"][] = [
  "Lanes and clashes",
  "Daemon",
  "Setup",
  "Team (v1)",
  "Enterprise (v2)",
];

export function helpText(): string {
  const lines = [
    `${c.bold("lanekeeper")} ${VERSION} — keeps every AI coding agent in its lane`,
    "",
    "Usage: lk <command> [options]   (alias of lanekeeper)",
    "",
  ];
  for (const group of GROUPS) {
    lines.push(c.bold(group));
    for (const cmd of COMMANDS.filter((x) => x.group === group && x.name !== "daemon run"))
      lines.push(`  ${cmd.usage.padEnd(46)} ${c.dim(cmd.summary)}`);
    lines.push("");
  }
  lines.push("Global options: --json, -C <dir> (run as if in <dir>), --help, --version");
  return lines.join("\n");
}

/** The command whose name matches the longest run of leading words ("daemon start" before "daemon"). */
function findCommand(words: string[]): { cmd: CommandDef; rest: string[] } | null {
  for (let n = Math.min(2, words.length); n >= 1; n--) {
    const cmd = COMMANDS.find((x) => x.name === words.slice(0, n).join(" "));
    if (cmd) return { cmd, rest: words.slice(n) };
  }
  return null;
}

export async function main(argv: string[]): Promise<number> {
  const firstWords: string[] = [];
  for (const a of argv) {
    if (a.startsWith("-")) break;
    firstWords.push(a);
  }
  if (argv.includes("--version") || argv.includes("-v")) {
    print(VERSION);
    return EXIT.ok;
  }
  const found = findCommand(firstWords);
  if (!found || argv.includes("--help") || argv.includes("-h")) {
    if (firstWords.length && !found) {
      process.stderr.write(`Unknown command "${firstWords.join(" ")}".\n\n`);
      process.stderr.write(`${helpText()}\n`);
      return EXIT.error;
    }
    print(helpText());
    return EXIT.ok;
  }
  const { cmd } = found;
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: argv.slice(cmd.name.split(" ").length),
      allowPositionals: true,
      options: {
        json: { type: "boolean" },
        C: { type: "string", short: "C" },
        ...Object.fromEntries(
          (cmd.options ?? []).map((o) => [o.name, { type: o.type, ...(o.short ? { short: o.short } : {}) }]),
        ),
      },
    });
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\nusage: ${cmd.usage}\n`);
    return EXIT.error;
  }
  const cwd = typeof parsed.values.C === "string" ? resolve(parsed.values.C) : process.cwd();
  const started = performance.now();
  let code: number;
  try {
    // No option is declared `multiple`, so values are single strings or booleans.
    const values = parsed.values as Record<string, string | boolean | undefined>;
    code = await cmd.run({ cwd, json: values.json === true, positionals: parsed.positionals, values });
  } catch (err) {
    code = errorExit(err);
  }
  const event = telemetryEnabled()
    ? telemetryEvent(cmd.name, performance.now() - started, code, VERSION)
    : null;
  if (event) await sendTelemetry(event);
  return code;
}
