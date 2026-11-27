import { describe, expect, it } from "vitest";
import { errorEnvelope, pageviewEvent, parseDsn, safeUrl, stackFrames } from "../src/report.ts";

describe("parseDsn", () => {
  it("maps a DSN to its envelope endpoint, with the key in the query", () => {
    expect(parseDsn("https://abc123@o1.ingest.sentry.io/4507")).toEqual({
      endpoint: "https://o1.ingest.sentry.io/api/4507/envelope/?sentry_version=7&sentry_key=abc123",
    });
    expect(parseDsn("http://k:secret@sentry.internal:9000/prefix/7")?.endpoint).toBe(
      "http://sentry.internal:9000/prefix/api/7/envelope/?sentry_version=7&sentry_key=k",
    );
    expect(parseDsn("not a dsn")).toBeNull();
    expect(parseDsn("https://o1.ingest.sentry.io/4507")).toBeNull(); // no key
    expect(parseDsn("https://k@o1.ingest.sentry.io/")).toBeNull(); // no project
  });
});

describe("stackFrames", () => {
  it("reads V8 and Firefox stacks, oldest call first, without query strings", () => {
    const v8 = [
      "TypeError: x is undefined",
      "    at inner (https://app.example/assets/index-abc.js?v=1:10:20)",
      "    at https://app.example/assets/index-abc.js:5:7",
      "    at async Object.fetch (file:///app/src/app.ts:99:3)",
    ].join("\n");
    expect(stackFrames(v8)).toEqual([
      { function: "Object.fetch", filename: "file:///app/src/app.ts", lineno: 99, colno: 3 },
      { function: "?", filename: "https://app.example/assets/index-abc.js", lineno: 5, colno: 7 },
      { function: "inner", filename: "https://app.example/assets/index-abc.js", lineno: 10, colno: 20 },
    ]);
    expect(stackFrames("outer@https://app.example/a.js:1:2\n@https://app.example/a.js:3:4")).toEqual([
      { function: "?", filename: "https://app.example/a.js", lineno: 3, colno: 4 },
      { function: "outer", filename: "https://app.example/a.js", lineno: 1, colno: 2 },
    ]);
    expect(stackFrames(undefined)).toEqual([]);
    expect(stackFrames("no frames here")).toEqual([]);
  });
});

describe("errorEnvelope", () => {
  it("is a header line, an item header and one event with only what we chose to send", () => {
    const text = errorEnvelope({
      eventId: "9ec79c33ec9942ab8353589fcb2e04dc",
      timestamp: "2026-11-27T10:00:00.000Z",
      error: { type: "TypeError", message: "x is undefined", stack: "TypeError: x\n    at f (a.js:1:2)" },
      platform: "javascript",
      release: "lanekeeper@0.1.0",
      environment: "production",
      tags: { route: "/v1/orgs/:org", request_id: "r1" },
    });
    const [header, itemHeader, payload, rest] = text.split("\n");
    expect(JSON.parse(header!)).toEqual({
      event_id: "9ec79c33ec9942ab8353589fcb2e04dc",
      sent_at: "2026-11-27T10:00:00.000Z",
    });
    expect(JSON.parse(itemHeader!)).toEqual({
      type: "event",
      length: new TextEncoder().encode(payload!).length,
    });
    expect(JSON.parse(payload!)).toEqual({
      event_id: "9ec79c33ec9942ab8353589fcb2e04dc",
      timestamp: "2026-11-27T10:00:00.000Z",
      platform: "javascript",
      level: "error",
      release: "lanekeeper@0.1.0",
      environment: "production",
      tags: { route: "/v1/orgs/:org", request_id: "r1" },
      exception: {
        values: [
          {
            type: "TypeError",
            value: "x is undefined",
            stacktrace: { frames: [{ function: "f", filename: "a.js", lineno: 1, colno: 2 }] },
          },
        ],
      },
    });
    expect(rest).toBe("");
  });

  it("keeps a long message short", () => {
    const text = errorEnvelope({
      eventId: "e",
      timestamp: "t",
      error: { type: "Error", message: "x".repeat(5000) },
      platform: "node",
      tags: {},
    });
    const payload = JSON.parse(text.split("\n")[2]!) as { exception: { values: { value: string }[] } };
    expect(payload.exception.values[0]!.value).toHaveLength(1000);
  });
});

describe("pageviews", () => {
  it("send no query, no fragment and no token-like path segments", () => {
    expect(safeUrl("https://app.lanekeeper.dev/acme/repos/xZ0NEGrcuVSMdfApGdVh?clash=abc#x")).toBe(
      "https://app.lanekeeper.dev/acme/repos/:id",
    );
    expect(safeUrl("https://app.lanekeeper.dev/invite/0123456789abcdefghijklmnopqrstuv")).toBe(
      "https://app.lanekeeper.dev/invite/:id",
    );
    expect(safeUrl("https://app.lanekeeper.dev/acme/usage")).toBe("https://app.lanekeeper.dev/acme/usage");
    expect(safeUrl("not a url")).toBe("");
  });

  it("are anonymous: no person profile, the page's URL made safe", () => {
    expect(
      pageviewEvent({ apiKey: "phc_x", distinctId: "anon-1", url: "https://app.example/a?b=c" }),
    ).toEqual({
      api_key: "phc_x",
      event: "$pageview",
      distinct_id: "anon-1",
      properties: { $current_url: "https://app.example/a", $process_person_profile: false },
    });
  });
});
