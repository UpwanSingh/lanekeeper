import { describe, expect, it } from "vitest";
import { TelemetryEventSchema } from "../src/telemetry.ts";

const event = {
  v: 1,
  command: "policy test",
  durationMs: 812,
  exitCode: 0,
  version: "0.1.0",
  os: "darwin",
  arch: "arm64",
};

describe("TelemetryEventSchema", () => {
  it("accepts exactly the documented fields", () => {
    expect(TelemetryEventSchema.parse(event)).toEqual(event);
  });

  it("refuses anything else, so a path, symbol or code can't ride along", () => {
    expect(TelemetryEventSchema.safeParse({ ...event, file: "src/auth.ts" }).success).toBe(false);
    expect(TelemetryEventSchema.safeParse({ ...event, args: ["--org", "acme"] }).success).toBe(false);
  });

  it("allows only command names, never arguments or paths", () => {
    for (const command of ["status", "daemon start", "audit export"])
      expect(TelemetryEventSchema.safeParse({ ...event, command }).success, command).toBe(true);
    for (const command of ["claim src/auth.ts", "check ./src", "status --json", "a b c", "", "x".repeat(40)])
      expect(TelemetryEventSchema.safeParse({ ...event, command }).success, command).toBe(false);
  });

  it("keeps numbers and labels in range", () => {
    expect(TelemetryEventSchema.safeParse({ ...event, durationMs: -1 }).success).toBe(false);
    expect(TelemetryEventSchema.safeParse({ ...event, exitCode: 300 }).success).toBe(false);
    expect(TelemetryEventSchema.safeParse({ ...event, os: "my-laptop" }).success).toBe(false);
    expect(TelemetryEventSchema.safeParse({ ...event, version: "1.0.0 /home/sam" }).success).toBe(false);
  });
});
