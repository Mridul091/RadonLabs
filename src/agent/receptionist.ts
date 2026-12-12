// The turn loop: model <-> tools, with safety stops that never throw to the caller.
import { LLMError } from "../llm/types.js";
import type { InsuranceRepository } from "../domain/types.js";
import type { ChatMessage, CompleteOptions, LLMProvider, LLMRequest, LLMResponse, ToolResult } from "../llm/types.js";
import { CALL_START_MESSAGE, buildSystemPrompt } from "./prompt.js";
import type { CallSession } from "./session.js";
import { executeTool, markTransfer, toolSpecs } from "./tools.js";
import { recordEvent, recordTurn } from "./transcript.js";
import { redact } from "../privacy/redact.js";

interface ReceptionistDeps {
  provider: LLMProvider;
  repo: InsuranceRepository;
  companyName: string;
  maxToolRounds?: number;
  /** Per model call; a stalled call is treated as a network error (retry line, then transfer). Default 15 s. */
  modelTimeoutMs?: number;
  /** Observability hook: called with any provider error (the caller still hears a safe apology). */
  onProviderError?: (error: unknown) => void;
}

const REFUSAL_REPLY = "I'm sorry, I can't help with that. Let me connect you with a member of our team.";
const ERROR_REPLY = "I'm sorry, I'm having technical trouble. Let me connect you with a member of our team.";
const TRUNCATED_REPLY = "I'm sorry, I lost my train of thought. Could you say that again?";
const RETRY_REPLY = "Sorry, I didn't catch that — could you say it again?";
const EMPTY_FALLBACK_REPLY = "Sorry, could you repeat that?";
const HANDOFF_LINE = "One moment, I'm connecting you with a member of our team. Thank you for your patience.";
const GOODBYE_LINE = "Thank you for calling. Goodbye.";
// Said by code, not the prompt: models skip it when asked. Covers the wait while a lookup and the next model round run.
const LOOKUP_FILLER = "One moment, let me check that.";
const LOOKUP_TOOLS = new Set(["search_faq", "verify_identity", "get_policy_details", "get_claim_status", "schedule_callback"]);
const TRANSIENT_KINDS = new Set(["rate_limit", "overloaded", "network"]);
const TOO_MANY_ROUNDS_REPLY =
  "I'm sorry, I'm having trouble completing that. Would you like me to schedule a callback with one of our agents?";

export class Receptionist {
  private readonly system: string;
  private readonly maxToolRounds: number;
  private readonly modelTimeoutMs: number;
  /** Per-session queue so start()/respond() never interleave on the same history. */
  private readonly queues = new WeakMap<CallSession, Promise<unknown>>();

  constructor(private readonly deps: ReceptionistDeps) {
    this.system = buildSystemPrompt(deps.companyName);
    this.maxToolRounds = deps.maxToolRounds ?? 6;
    this.modelTimeoutMs = deps.modelTimeoutMs ?? 15_000;
  }

  private enqueue(session: CallSession, task: () => Promise<string>): Promise<string> {
    const prev = this.queues.get(session) ?? Promise.resolve();
    const next = prev.then(task, task);
    this.queues.set(session, next.catch(() => undefined));
    return next;
  }

  async start(session: CallSession, opts?: CompleteOptions): Promise<string> {
    return this.enqueue(session, async () => {
      if (session.history.length > 0) return ""; // already started
      recordTurn(session, "system", "call started");
      session.history.push({ role: "user", content: CALL_START_MESSAGE });
      return this.timedTurn(session, opts);
    });
  }

  async respond(session: CallSession, callerText: string, opts?: CompleteOptions): Promise<string> {
    if (!callerText || !callerText.trim()) return "";
    return this.enqueue(session, async () => {
      if (session.ended) return "";
      recordTurn(session, "caller", callerText);
      recordEvent(session, "caller_utterance", { text: callerText });
      const heard = session.heardBeforeInterrupt;
      session.heardBeforeInterrupt = undefined;
      // Voice barge-in: the model's history holds its full reply, so say how much the caller actually heard.
      let content = heard === undefined ? callerText : `[The caller interrupted you. They only heard: "${heard}"]\n${callerText}`;
      if (session.unansweredInput !== undefined) content = `${session.unansweredInput}\n${content}`;
      session.unansweredInput = undefined;
      session.history.push({ role: "user", content });
      return this.timedTurn(session, opts);
    });
  }

  /** Run the loop and record turn_end (also on early returns). The caller_utterance event, if any, is already in. */
  private async timedTurn(session: CallSession, opts?: CompleteOptions): Promise<string> {
    const t0 = Date.now();
    try {
      return await this.loop(session, opts);
    } finally {
      recordEvent(session, "turn_end", { ms: Date.now() - t0 });
    }
  }

  /**
   * provider.complete with a time limit, so a stalled model never means endless silence on a call.
   * Aborts the request, and also stops waiting even if an adapter ignores the signal.
   */
  // Trace round numbers: 0.. for the turn's tool loop; -1 for the final goodbye call.
  private async complete(session: CallSession, round: number, request: LLMRequest, opts?: CompleteOptions): Promise<LLMResponse> {
    try {
      const res = await this.rawComplete(request, opts);
      recordEvent(session, "model_call", {
        round,
        latencyMs: res.latencyMs,
        ...(res.firstTokenMs !== undefined ? { firstTokenMs: res.firstTokenMs } : {}),
        stopReason: res.stopReason,
        ...(res.usage ? { inputTokens: res.usage.inputTokens, outputTokens: res.usage.outputTokens } : {}),
        tools: res.toolCalls.map((c) => c.name),
        textChars: res.text.length,
      });
      return res;
    } catch (e) {
      recordEvent(session, "model_error", {
        round,
        kind: e instanceof LLMError ? e.kind : "unknown",
        message: e instanceof Error ? e.message : String(e),
      });
      throw e;
    }
  }

  private rawComplete(request: LLMRequest, opts?: CompleteOptions): Promise<LLMResponse> {
    // Caller already cut in (turns are queued, so this happens): don't start a call nobody will hear.
    if (opts?.signal?.aborted) return Promise.reject(new LLMError("Caller interrupted", "aborted"));
    const timer = new AbortController();
    const signal = opts?.signal ? AbortSignal.any([opts.signal, timer.signal]) : timer.signal;
    let timedOut = false;
    return new Promise<LLMResponse>((resolve, reject) => {
      const t = setTimeout(() => {
        timedOut = true;
        timer.abort();
        reject(new LLMError(`Model call timed out after ${this.modelTimeoutMs} ms`, "network"));
      }, this.modelTimeoutMs);
      const onTextDelta = opts?.onTextDelta;
      this.deps.provider
        .complete(request, {
          signal,
          // Late text from a timed-out call must not be spoken after the retry line.
          ...(onTextDelta ? { onTextDelta: (d: string) => void (timedOut || onTextDelta(d)) } : {}),
        })
        .then(resolve, reject) // no-ops once the timeout has rejected
        .finally(() => clearTimeout(t));
    });
  }

  private reportError(e: unknown): void {
    try {
      this.deps.onProviderError?.(e);
    } catch {
      // observability hook must never break the call
    }
  }

  private async loop(session: CallSession, opts?: CompleteOptions): Promise<string> {
    const spoken: string[] = [];
    const say = (text: string, source: "model" | "fixed" | "filler"): void => {
      if (!text.trim()) return;
      recordTurn(session, "agent", text);
      recordEvent(session, "agent_say", { text, source });
      spoken.push(text);
    };
    const finish = (): string => spoken.join(" ");
    /** Speak a line and keep history valid by recording it as the assistant turn. */
    const reply = (text: string, source: "model" | "fixed" = "fixed"): string => {
      session.history.push({ role: "assistant", text, toolCalls: [] });
      say(text, source);
      opts?.onTextDelta?.(`${text}\n`); // fixed lines are spoken too; "\n" marks a sentence boundary for voice
      return finish();
    };

    let filled = false;
    for (let round = 0; ; round++) {
      let res;
      try {
        res = await this.complete(
          session,
          round,
          { system: this.system, messages: [...session.history], tools: toolSpecs },
          opts,
        );
      } catch (e) {
        if (e instanceof LLMError && e.kind === "aborted") {
          // Caller barge-in: drop the unanswered user message, or close the dangling tool round.
          const last = session.history.at(-1);
          if (last?.role === "user") {
            session.history.pop();
            session.unansweredInput = last.content; // a second barge-in must not drop what the caller said
          }
          else if (last?.role === "tool_results") {
            session.history.push({ role: "assistant", text: finish() || "(interrupted)", toolCalls: [] });
          }
          return finish();
        }
        this.reportError(e);
        if (session.ended) return finish();
        if (e instanceof LLMError && TRANSIENT_KINDS.has(e.kind)) {
          session.providerFailureStreak = (session.providerFailureStreak ?? 0) + 1;
          if (session.providerFailureStreak < 2) return reply(RETRY_REPLY);
        }
        markTransfer(session, "other");
        return reply(ERROR_REPLY);
      }
      session.providerFailureStreak = 0;

      if (res.stopReason === "refusal") {
        if (session.ended) return finish();
        markTransfer(session, "other");
        return reply(REFUSAL_REPLY);
      }
      if (res.stopReason === "max_tokens" && res.toolCalls.length > 0) {
        return reply(TRUNCATED_REPLY); // tool calls may be incomplete: do not run them
      }
      if (res.toolCalls.length > 0 && round >= this.maxToolRounds) {
        return reply(TOO_MANY_ROUNDS_REPLY);
      }
      if (res.toolCalls.length === 0 && !res.text.trim()) {
        return reply(EMPTY_FALLBACK_REPLY);
      }

      const assistant: ChatMessage = {
        role: "assistant",
        text: res.text,
        toolCalls: res.toolCalls,
        ...(res.providerData ? { providerData: res.providerData } : {}),
      };
      session.history.push(assistant);
      say(res.text, "model");
      if (res.text) opts?.onTextDelta?.("\n"); // end of this round's streamed text (next round may follow a tool call)

      if (res.toolCalls.length === 0) return finish();
      const endsCall = res.toolCalls.some((c) => c.name === "end_call" || c.name === "transfer_to_human");
      if (!filled && !endsCall && !res.text.trim() && res.toolCalls.some((c) => LOOKUP_TOOLS.has(c.name))) {
        filled = true; // once per turn, even across several lookup rounds
        say(LOOKUP_FILLER, "filler");
        opts?.onTextDelta?.(`${LOOKUP_FILLER}\n`);
      }

      const results: ToolResult[] = [];
      for (const call of res.toolCalls) {
        // Once a tool ends the call, executeTool answers "Call already ended." for the rest.
        const t1 = Date.now();
        const result = await executeTool({ repo: this.deps.repo, session }, call);
        results.push(result);
        recordEvent(session, "tool_call", { name: call.name, ok: !result.isError, ms: Date.now() - t1, result: redact(result.content, session.sensitiveValues).slice(0, 300) }); // redact before cutting: a cut value would escape redaction
        recordTurn(session, "tool", `${call.name}${result.isError ? " (error)" : ""}: ${result.content}`);
      }
      session.history.push({ role: "tool_results", results });

      // The model already said its goodbye/hand-off line alongside end_call or transfer: don't ask for another.
      // (A verify_identity lockout also ends the call; that still needs goodbye()'s hand-off line.)
      if (session.ended) return endsCall && res.text.trim() ? finish() : this.goodbye(session, opts, reply);
    }
  }

  /** One last model call (no tools) for a goodbye line; falls back to a fixed line. */
  private async goodbye(
    session: CallSession,
    opts: CompleteOptions | undefined,
    reply: (text: string, source?: "model" | "fixed") => string,
  ): Promise<string> {
    let line = "";
    let source: "model" | "fixed" = "model";
    try {
      // Not streamed: reply() speaks the chosen line, so streaming here would speak it twice.
      const g = await this.complete(
        session,
        -1,
        { system: this.system, messages: [...session.history], tools: [] },
        { signal: opts?.signal },
      );
      if (g.stopReason !== "refusal") line = g.text.trim();
    } catch (e) {
      // Caller cut in during the goodbye: the call is over and nothing more will be heard, so record nothing.
      if (e instanceof LLMError && e.kind === "aborted") return "";
      this.reportError(e);
    }
    if (!line) {
      line = session.outcome === "transferred" ? HANDOFF_LINE : GOODBYE_LINE;
      source = "fixed";
    }
    return reply(line, source);
  }
}
