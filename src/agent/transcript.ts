// The ONLY way text should enter a session transcript or a log line.
import type { CallSession, TraceEvent, TraceEventType, TranscriptEntry } from "./session.js";
import { redact } from "../privacy/redact.js";

export function recordTurn(
  session: CallSession,
  role: TranscriptEntry["role"],
  text: string,
): TranscriptEntry {
  const entry: TranscriptEntry = {
    at: new Date().toISOString(),
    role,
    text: redact(text, session.sensitiveValues),
  };
  session.transcript.push(entry);
  return entry;
}

/** Add values to scrub, and retroactively re-redact everything already in the transcript. */
export function addSensitiveValues(session: CallSession, values: Iterable<string>): void {
  const before = session.sensitiveValues.size;
  for (const v of values) {
    if (typeof v === "string" && v.trim().length >= 4) session.sensitiveValues.add(v);
  }
  if (session.sensitiveValues.size === before) return;
  for (const entry of session.transcript) {
    entry.text = redact(entry.text, session.sensitiveValues);
  }
  for (const event of session.events) event.data = redactData(session, event.data);
}

/** The ONLY way to add a trace event: data is redacted on the way in and re-redacted as values are learned. */
export function recordEvent(session: CallSession, type: TraceEventType, data: Record<string, unknown> = {}): TraceEvent {
  if (type === "caller_utterance") session.traceTurn = (session.traceTurn ?? 0) + 1;
  const event: TraceEvent = {
    ms: Date.now() - Date.parse(session.startedAt),
    turn: session.traceTurn ?? 0,
    type,
    data: redactData(session, data),
  };
  session.events.push(event);
  return event;
}

function redactData(session: CallSession, data: Record<string, unknown>): Record<string, unknown> {
  try {
    return sanitize(session, data, [], 0) as Record<string, unknown>;
  } catch {
    return { error: "[unserializable]" };
  }
}

const MAX_DEPTH = 20;

function sanitize(session: CallSession, value: unknown, ancestors: object[], depth: number): unknown {
  const r = (s: string): string => redact(s, session.sensitiveValues);
  if (typeof value === "string") return r(value);
  if (value === null || value === undefined || typeof value === "boolean") return value;
  if (typeof value === "number") {
    const s = String(value);
    const red = r(s);
    return red === s ? value : red;
  }
  if (typeof value === "bigint") return r(value.toString());
  if (typeof value === "symbol") return r(value.toString());
  if (typeof value === "function") return undefined;
  const obj = value as object;
  if (ancestors.includes(obj)) return "[circular]";
  if (depth >= MAX_DEPTH) return "[truncated]";
  ancestors.push(obj);
  try {
    if (obj instanceof Error) return { name: r(obj.name), message: r(obj.message) };
    if (obj instanceof Date) return Number.isNaN(obj.getTime()) ? null : obj.toISOString();
    if (Array.isArray(obj)) return obj.map((v) => sanitize(session, v, ancestors, depth + 1));
    if (obj instanceof Set) return [...obj].map((v) => sanitize(session, v, ancestors, depth + 1));
    if (obj instanceof Map) {
      return [...obj].map(([k, v]) => [
        sanitize(session, k, ancestors, depth + 1),
        sanitize(session, v, ancestors, depth + 1),
      ]);
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      out[r(k)] = sanitize(session, v, ancestors, depth + 1);
    }
    return out;
  } finally {
    ancestors.pop();
  }
}

/** Redacted string form of any value, safe to pass to a logger. */
export function redactForLog(session: CallSession, value: unknown): string {
  try {
    if (typeof value === "string") return redact(value, session.sensitiveValues);
    if (value === undefined) return "undefined";
    const clean = sanitize(session, value, [], 0);
    const s = JSON.stringify(clean) ?? String(clean);
    return redact(s, session.sensitiveValues);
  } catch {
    return "[unserializable]";
  }
}
