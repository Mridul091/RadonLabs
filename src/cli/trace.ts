// View a saved call trace: `npm run trace [id-or-prefix]` (newest by default).
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { TraceEvent } from "../agent/session.js";

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const str = (v: unknown): string => (typeof v === "string" ? v : v === undefined ? "" : JSON.stringify(v));
const secs = (ms: number): string => `+${(ms / 1000).toFixed(1)}s`;
const quote = (v: unknown): string => `"${str(v)}"`;

function describe(e: TraceEvent): string {
  const d = e.data ?? {};
  switch (e.type) {
    case "caller_utterance":
      return `caller: ${quote(d.text)}`;
    case "model_call": {
      const tools = Array.isArray(d.tools) && d.tools.length ? ` → ${d.tools.join(", ")}` : "";
      const tok = (num(d.inputTokens) ?? 0) + (num(d.outputTokens) ?? 0);
      const first = num(d.firstTokenMs) !== undefined ? ` first word ${d.firstTokenMs}ms` : "";
      return `model #${str(d.round)}  ${str(d.latencyMs)}ms${tools}${first}${tok ? `  ${tok} tok` : ""}`;
    }
    case "model_error":
      return `MODEL ERROR #${str(d.round)} ${str(d.kind)}: ${str(d.message)}`;
    case "tool_call":
      return `tool ${str(d.name)} ${d.ok ? "ok" : "FAILED"} ${str(d.ms)}ms`;
    case "agent_say":
      return `say (${str(d.source) || "?"}) ${quote(d.text)}`;
    case "first_audio":
      return `first audio ${str(d.msSinceCallerStopped)}ms after caller stopped`;
    case "barge_in":
      return `barge-in, heard ${quote(d.heard)}`;
    case "turn_end":
      return `turn end ${str(d.ms)}ms`;
    default:
      return `${e.type} ${JSON.stringify(d)}`;
  }
}

function percentile(sorted: number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] ?? 0;
}

export function formatTrace(events: TraceEvent[], name: string): string {
  const evs = events.filter((e) => e && typeof e === "object");
  const start = evs.find((e) => e.type === "call_start")?.data ?? {};
  const end = evs.find((e) => e.type === "call_end")?.data ?? {};
  const out = [
    `Call ${name}`,
    `llm: ${str(start.llm) || "?"}  channel: ${str(start.channel) || "?"}  outcome: ${str(end.outcome) || "-"}  turns: ${str(end.turns) || "?"}  duration: ${num(end.durationMs) !== undefined ? secs(num(end.durationMs)!).slice(1) : "?"}`,
    "",
  ];
  let lastTurn: number | undefined;
  for (const e of evs) {
    if (e.type === "call_start") continue;
    const label = e.turn !== lastTurn ? `turn ${e.turn}`.padEnd(8) : " ".repeat(8);
    lastTurn = e.turn;
    out.push(`${label}${secs(num(e.ms) ?? 0).padEnd(8)}${describe(e)}`);
  }

  // Response time per turn: first_audio when present (voice), else turn_end.
  const byTurn = new Map<number, number>();
  for (const e of evs) {
    if (e.type === "turn_end" && !byTurn.has(e.turn)) byTurn.set(e.turn, num(e.data?.ms) ?? NaN);
  }
  for (const e of evs) {
    const v = num(e.data?.msSinceCallerStopped);
    if (e.type === "first_audio" && v !== undefined) byTurn.set(e.turn, v);
  }
  const times = [...byTurn.values()].filter(Number.isFinite).sort((a, b) => a - b);
  const models = evs.filter((e) => e.type === "model_call");
  const tokens = models.reduce((n, e) => n + (num(e.data?.inputTokens) ?? 0) + (num(e.data?.outputTokens) ?? 0), 0);
  // Barge-in aborts are normal, not errors.
  const errors = evs.filter((e) => (e.type === "model_error" && e.data?.kind !== "aborted") || (e.type === "tool_call" && e.data?.ok === false)).length;
  const barges = evs.filter((e) => e.type === "barge_in").length;
  const resp = times.length ? `response p50 ${percentile(times, 0.5)}ms max ${times[times.length - 1]}ms` : "response n/a";
  out.push("", `Summary: ${resp} | model calls ${models.length} | tokens ${tokens} | errors ${errors} | barge-ins ${barges}`);
  return out.join("\n");
}

async function main(): Promise<void> {
  const dir = "traces";
  const query = process.argv[2];
  const files = (await readdir(dir).catch(() => [] as string[])).filter((f) => f.endsWith(".jsonl")).sort();
  if (!files.length) return void console.log("No traces yet. Run `npm run chat` or `npm run voice` first.");
  const name = query ? files.filter((f) => f.includes(query)).pop() : files[files.length - 1];
  if (!name) return void console.log(`No trace matches "${query}". Available:\n${files.join("\n")}`);
  const text = await readFile(path.join(dir, name), "utf8");
  const events = text.split("\n").filter(Boolean).flatMap((l) => {
    try {
      return [JSON.parse(l) as TraceEvent];
    } catch {
      return [];
    }
  });
  console.log(formatTrace(events, name.replace(/\.jsonl$/, "")));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(`Could not read traces: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  });
}
