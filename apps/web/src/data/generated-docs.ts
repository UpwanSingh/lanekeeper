// Docs pages built from code and data rather than Markdown (no astro:content import: scripts use this too).
export const GENERATED_DOCS: Record<string, { title: string; description: string }> = {
  rules: {
    title: "Clash rules",
    description: "The ten clash rules: what each one catches, how severe it is, and an example.",
  },
  cli: {
    title: "CLI reference",
    description:
      "Every lk command with its usage, options and exit codes, generated from the CLI itself so it always matches the installed version.",
  },
  triage: {
    title: "Blast-radius triage",
    description:
      "What a pull request changes that other code can feel, and whether it is contained, coordinated or needs a human.",
  },
  config: {
    title: "Config reference",
    description: "Every field of .lanekeeper/config.yml, generated from the configuration schema.",
  },
};
