// Per-call state. SHARED CONTRACT — owned by the lead.
import { randomUUID } from "node:crypto";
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
  /** Exact strings to scrub from anything stored (DOBs, policy numbers, health details seen on this call). */
  sensitiveValues: Set<string>;
  outcome?: CallOutcome;
  transferReason?: TransferReason;
  callbackId?: string;
  /** Redacted hand-off summary written by transfer_to_human. */
  transferSummary?: string;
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
    sensitiveValues: new Set(),
    ended: false,
  };
}
