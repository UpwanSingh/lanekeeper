// Anonymous CLI usage events (PLAN.md §31), sent only after `lk telemetry on`. The schema is the privacy promise:
// strict, so nothing but these fields can be sent — never paths, symbol names, arguments or code — and no id
// that would tie events to a person or a machine.
import { z } from "zod";

export const TelemetryEventSchema = z.strictObject({
  v: z.literal(1),
  /** The command's name ("status", "daemon start"): one or two lowercase words, never its arguments. */
  command: z
    .string()
    .max(30)
    .regex(/^[a-z]+( [a-z]+)?$/),
  durationMs: z.number().int().min(0).max(3_600_000),
  exitCode: z.number().int().min(0).max(255),
  version: z
    .string()
    .max(30)
    .regex(/^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/),
  os: z.enum(["darwin", "linux", "win32", "other"]),
  arch: z.enum(["arm64", "x64", "other"]),
});
export type TelemetryEvent = z.infer<typeof TelemetryEventSchema>;
