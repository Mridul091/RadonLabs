// Per-call state. SHARED CONTRACT — owned by the lead.
import { randomUUID } from "node:crypto";
import { identityValues } from "../privacy/redact.js";
import type { ChatMessage } from "../llm/types.js";
import type { IsoDateTime } from "../domain/types.js";

export type CallChannel = "text" | "browser_voice" | "phone";
export type CallOutcome = "resolved" | "callback_scheduled" | "transferred" | "abandoned";
export const TRANSFER_REASONS = [
  "caller_request",
  "failed_verification",
  "upset_caller",
  "dispute",
  "cancellation",
  "medical_or_legal",
  "other",
] as const;
export type TransferReason = (typeof TRANSFER_REASONS)[number];

export interface TranscriptEntry {
  at: IsoDateTime;
  role: "caller" | "agent" | "tool" | "system";
  /** ALWAYS redacted before being stored here. */
  text: string;
}

export const TRACE_EVENT_TYPES = [
  "call_start", // entry point: { channel, llm, speech? }
  "caller_utterance", // { text }
  "model_call", // { round, latencyMs, firstTokenMs?, stopReason, inputTokens?, outputTokens?, tools: string[], textChars }
  "model_error", // { round, kind, message }
  "tool_call", // { name, ok, ms, result } (result cut to 300 chars)
  "agent_say", // { text, source: "model" | "fixed" | "filler" }
  "first_audio", // voice: { msSinceCallerStopped }
  "barge_in", // voice: { heard }
  "turn_end", // { ms }
  "call_end", // { outcome?, transferReason?, verified, durationMs, turns }
] as const;
export type TraceEventType = (typeof TRACE_EVENT_TYPES)[number];

export interface TraceEvent {
  /** ms since the call started. */
  ms: number;
  /** Caller turn number: 0 = greeting, then 1, 2, ... (set by caller_utterance). */
  turn: number;
  type: TraceEventType;
  /** ALWAYS redacted (written only via recordEvent). */
  data: Record<string, unknown>;
}

export interface CallSession {
  id: string;
  channel: CallChannel;
  startedAt: IsoDateTime;
  endedAt?: IsoDateTime;
  callerPhone?: string; // caller ID, when known
  /** Set only by the verify_identity tool on a successful match. */
  verifiedHolderId?: string;
  failedVerificationAttempts: number;
  /** Raw LLM history. In-memory only; never persisted or logged. */
  history: ChatMessage[];
  /** Redacted, persistable transcript. */
  transcript: TranscriptEntry[];
  /** Redacted trace events (see TraceEvent), saved to traces/ when the call ends. */
  events: TraceEvent[];
  /** Current caller turn number for trace events. */
  traceTurn?: number;
  /** Exact strings to scrub from anything stored (DOBs, policy numbers, health details seen on this call). */
  sensitiveValues: Set<string>;
  outcome?: CallOutcome;
  transferReason?: TransferReason;
  callbackId?: string;
  /** Redacted hand-off summary written by transfer_to_human. */
  transferSummary?: string;
  /** Voice: what the caller heard of the agent's last reply before cutting in; told to the model on the next turn. */
  heardBeforeInterrupt?: string;
  /** Voice: the user message an aborted turn never answered; prepended to the next one so the caller's words aren't lost. */
  unansweredInput?: string;
  /** Voice: per turn, ms from caller finishing speaking to the agent's first audio. */
  turnLatenciesMs?: number[];
  /** Consecutive turns that failed with a transient provider error. */
  providerFailureStreak?: number;
  ended: boolean;
}

export const MAX_VERIFICATION_ATTEMPTS = 3;

export function createSession(channel: CallChannel = "text", callerPhone?: string): CallSession {
  return {
    id: randomUUID(),
    channel,
    startedAt: new Date().toISOString(),
    callerPhone,
    failedVerificationAttempts: 0,
    history: [],
    transcript: [],
    events: [],
    // Caller ID is the caller's phone: scrub it from the start.
    sensitiveValues: new Set(callerPhone ? identityValues({ phone: callerPhone }) : []),
    ended: false,
  };
}
