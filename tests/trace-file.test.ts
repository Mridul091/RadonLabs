import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { formatTrace } from "../src/cli/trace.js";
import { createSession, type TraceEvent } from "../src/agent/session.js";
import { saveTrace } from "../src/agent/trace-file.js";
import { recordEvent } from "../src/agent/transcript.js";

describe("saveTrace", () => {
  it("writes one JSON line per event, adds call_end once, and never writes a raw DOB", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "trace-"));
    const s = createSession("text");
    s.sensitiveValues.add("1985-03-14");
    recordEvent(s, "call_start", { channel: "text", llm: "scripted:x" });
    recordEvent(s, "caller_utterance", { text: "my birthday is 1985-03-14" });
    const file = await saveTrace(s, dir);
    await saveTrace(s, dir);
    const raw = await readFile(file, "utf8");
    const lines = raw.trim().split("\n").map((l) => JSON.parse(l) as TraceEvent);
    expect(lines).toHaveLength(3);
    expect(lines.filter((e) => e.type === "call_end")).toHaveLength(1);
    expect(raw).not.toContain("1985-03-14");
    expect(path.basename(file)).toMatch(/^\d{8}-\d{6}-[0-9a-f]{8}\.jsonl$/);
  });
});

describe("formatTrace", () => {
  const ev = (ms: number, turn: number, type: string, data: Record<string, unknown>) => ({ ms, turn, type, data }) as TraceEvent;
  it("renders turns, sources and a latency summary", () => {
    const out = formatTrace(
      [
        ev(0, 0, "call_start", { channel: "browser_voice", llm: "groq:m" }),
        ev(18400, 2, "caller_utterance", { text: "office hours?" }),
        ev(18400, 2, "model_call", { round: 1, latencyMs: 355, tools: ["search_faq"], inputTokens: 1400, outputTokens: 80 }),
        ev(18400, 2, "agent_say", { text: "One moment.", source: "filler" }),
        ev(18800, 2, "tool_call", { name: "search_faq", ok: true, ms: 2, result: "x" }),
        ev(19200, 2, "first_audio", { msSinceCallerStopped: 690 }),
        ev(19300, 2, "turn_end", { ms: 900 }),
        ev(19400, 2, "call_end", { outcome: "resolved", turns: 2, durationMs: 19400 }),
      ],
      "abc",
    );
    expect(out).toContain("turn 2");
    expect(out).toContain("say (filler)");
    expect(out).toContain("model #1");
    expect(out).toContain("1480 tok");
    expect(out).toContain("p50 690ms max 690ms");
    expect(out).toContain("outcome: resolved");
  });
  it("survives unknown types and missing fields", () => {
    const out = formatTrace([{ type: "weird" } as unknown as TraceEvent, ev(1, 0, "model_call", {})], "x");
    expect(out).toContain("weird");
    expect(out).toContain("response n/a");
  });
});

describe("formatTrace error count", () => {
  it("does not count barge-in aborts as errors", () => {
    const ev = (type: TraceEvent["type"], data: Record<string, unknown>): TraceEvent => ({ ms: 0, turn: 1, type, data });
    const out = formatTrace([ev("model_error", { kind: "aborted" }), ev("model_error", { kind: "network" })], "x");
    expect(out).toContain("errors 1");
  });
});
