// The turn loop: model <-> tools, with safety stops that never throw to the caller.
import { LLMError } from "../llm/types.js";
import type { InsuranceRepository } from "../domain/types.js";
import type { ChatMessage, CompleteOptions, LLMProvider, ToolResult } from "../llm/types.js";
import { CALL_START_MESSAGE, buildSystemPrompt } from "./prompt.js";
import type { CallSession } from "./session.js";
import { executeTool, markTransfer, toolSpecs } from "./tools.js";
import { recordTurn } from "./transcript.js";

interface ReceptionistDeps {
  provider: LLMProvider;
  repo: InsuranceRepository;
  companyName: string;
  maxToolRounds?: number;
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
const TRANSIENT_KINDS = new Set(["rate_limit", "overloaded", "network"]);
const TOO_MANY_ROUNDS_REPLY =
  "I'm sorry, I'm having trouble completing that. Would you like me to schedule a callback with one of our agents?";

export class Receptionist {
  private readonly system: string;
  private readonly maxToolRounds: number;
  /** Per-session queue so start()/respond() never interleave on the same history. */
  private readonly queues = new WeakMap<CallSession, Promise<unknown>>();

  constructor(private readonly deps: ReceptionistDeps) {
    this.system = buildSystemPrompt(deps.companyName);
    this.maxToolRounds = deps.maxToolRounds ?? 6;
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
      return this.loop(session, opts);
    });
  }

  async respond(session: CallSession, callerText: string, opts?: CompleteOptions): Promise<string> {
    if (!callerText || !callerText.trim()) return "";
    return this.enqueue(session, async () => {
      if (session.ended) return "";
      recordTurn(session, "caller", callerText);
      session.history.push({ role: "user", content: callerText });
      return this.loop(session, opts);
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
    const say = (text: string): void => {
      if (!text.trim()) return;
      recordTurn(session, "agent", text);
      spoken.push(text);
    };
    const finish = (): string => spoken.join(" ");
    /** Speak a line and keep history valid by recording it as the assistant turn. */
    const reply = (text: string): string => {
      session.history.push({ role: "assistant", text, toolCalls: [] });
      say(text);
      return finish();
    };

    for (let round = 0; ; round++) {
      let res;
      try {
        res = await this.deps.provider.complete(
          { system: this.system, messages: [...session.history], tools: toolSpecs },
          opts,
        );
      } catch (e) {
        if (e instanceof LLMError && e.kind === "aborted") {
          // Caller barge-in: drop the unanswered user message, or close the dangling tool round.
          const last = session.history.at(-1);
          if (last?.role === "user") session.history.pop();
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
      say(res.text);

      if (res.toolCalls.length === 0) return finish();

      const results: ToolResult[] = [];
      for (const call of res.toolCalls) {
        // Once a tool ends the call, executeTool answers "Call already ended." for the rest.
        const result = await executeTool({ repo: this.deps.repo, session }, call);
        results.push(result);
        recordTurn(session, "tool", `${call.name}${result.isError ? " (error)" : ""}: ${result.content}`);
      }
      session.history.push({ role: "tool_results", results });

      if (session.ended) return this.goodbye(session, opts, reply);
    }
  }

  /** One last model call (no tools) for a goodbye line; falls back to a fixed line. */
  private async goodbye(
    session: CallSession,
    opts: CompleteOptions | undefined,
    reply: (text: string) => string,
  ): Promise<string> {
    let line = "";
    try {
      const g = await this.deps.provider.complete(
        { system: this.system, messages: [...session.history], tools: [] },
        opts,
      );
      if (g.stopReason !== "refusal") line = g.text.trim();
    } catch (e) {
      if (!(e instanceof LLMError && e.kind === "aborted")) this.reportError(e);
    }
    if (!line) line = session.outcome === "transferred" ? HANDOFF_LINE : GOODBYE_LINE;
    return reply(line);
  }
}
