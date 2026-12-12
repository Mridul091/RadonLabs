import Groq from "groq-sdk";
import type { ChatCompletionChunk, ChatCompletionMessageParam } from "groq-sdk/resources/chat/completions";
import {
  LLMError,
  type ChatMessage,
  type CompleteOptions,
  type LLMProvider,
  type LLMRequest,
  type LLMResponse,
  type StopReason,
  type ToolCall,
} from "./types.js";

interface GroqProviderOptions {
  model: string;
  /** Defaults to process.env.GROQ_API_KEY. */
  apiKey?: string;
  /** Injectable for tests. */
  client?: Groq;
}

export class GroqProvider implements LLMProvider {
  readonly name = "groq";
  private readonly client: Groq;
  private readonly model: string;

  constructor(opts: GroqProviderOptions) {
    this.model = opts.model;
    if (opts.client) {
      this.client = opts.client;
      return;
    }
    const apiKey = opts.apiKey ?? process.env.GROQ_API_KEY;
    if (!apiKey) throw new LLMError("GROQ_API_KEY is not set. Add it to .env (see .env.example).", "auth");
    this.client = new Groq({ apiKey });
  }

  async complete(request: LLMRequest, options?: CompleteOptions): Promise<LLMResponse> {
    const start = Date.now();
    let firstTokenMs: number | undefined;
    try {
      const stream = await abortable(this.client.chat.completions.create(
        {
          model: this.model,
          messages: toGroqMessages(request),
          stream: true,
          max_completion_tokens: 4096,
          // Low reasoning keeps voice latency down. Reasoning comes back as a separate field ("parsed") so the
          // stream shows where the model starts a new think-and-reply cycle (see the loop below); it is never used.
          reasoning_effort: "low",
          reasoning_format: "parsed",
          ...(request.tools.length > 0
            ? {
                tools: request.tools.map((t) => ({
                  type: "function" as const,
                  function: { name: t.name, description: t.description, parameters: t.inputSchema },
                })),
                tool_choice: "auto" as const,
              }
            : {}),
        },
        { signal: options?.signal },
      ), options?.signal);

      let text = "";
      let finishReason: string | null | undefined;
      let usage: NonNullable<NonNullable<ChatCompletionChunk["x_groq"]>["usage"]> | undefined;
      const calls: { id: string; name: string; args: string }[] = [];
      for await (const chunk of stream) {
        if (chunk.x_groq?.usage) usage = chunk.x_groq.usage;
        const choice = chunk.choices?.[0];
        if (!choice) continue;
        if (choice.finish_reason) finishReason = choice.finish_reason;
        const delta = choice.delta;
        // gpt-oss sometimes doesn't stop after its reply: it reasons again and adds more replies (even invented
        // caller turns and tool calls), all concatenated. Reasoning after output has started marks that next
        // cycle, so keep only the first reply. Breaking out also cancels the rest of the request.
        if (delta?.reasoning && (text || calls.length > 0)) break;
        // delta.reasoning is otherwise ignored: it must never be spoken or stored.
        if (delta?.content) {
          if (firstTokenMs === undefined) firstTokenMs = Date.now() - start;
          text += delta.content;
          options?.onTextDelta?.(delta.content);
        }
        for (const tc of delta?.tool_calls ?? []) {
          const call = (calls[tc.index] ??= { id: "", name: "", args: "" });
          if (tc.id) call.id = tc.id;
          if (tc.function?.name) call.name += tc.function.name;
          if (tc.function?.arguments) call.args += tc.function.arguments;
        }
      }
      // The SDK ends the stream quietly on abort; a barge-in must still surface as "aborted", not as a short reply.
      if (options?.signal?.aborted) throw new LLMError("Groq request aborted", "aborted");

      const toolCalls: ToolCall[] = [];
      const used = new Set<string>();
      calls.forEach((c, i) => {
        if (!c) return;
        let id = c.id;
        for (let n = i + 1; !id || used.has(id); n++) id = `groq_call_${n}`;
        used.add(id);
        toolCalls.push({ id, name: c.name, input: parseArgs(c.args) });
      });

      let stopReason: StopReason;
      // Truncation first: tool calls cut off at the token limit must not run.
      if (finishReason === "length") stopReason = "max_tokens";
      else if (finishReason === "content_filter") stopReason = "refusal";
      else if (toolCalls.length > 0) stopReason = "tool_use";
      else if (finishReason === "stop" || finishReason === undefined || finishReason === null) stopReason = "end_turn";
      else stopReason = "other";

      const cached = usage?.prompt_tokens_details?.cached_tokens;
      return {
        text,
        toolCalls,
        stopReason,
        ...(usage
          ? {
              usage: {
                inputTokens: usage.prompt_tokens - (cached ?? 0), // prompt_tokens includes cached
                outputTokens: usage.completion_tokens,
                ...(typeof cached === "number" ? { cacheReadTokens: cached } : {}),
              },
            }
          : {}),
        latencyMs: Date.now() - start,
        ...(firstTokenMs !== undefined ? { firstTokenMs } : {}),
      };
    } catch (err) {
      throw mapError(err, options?.signal);
    }
  }
}

/** Invalid JSON is passed through as the raw string so tool validation rejects it (never throws). */
function parseArgs(raw: string): unknown {
  if (!raw.trim()) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function toGroqMessages(request: LLMRequest): ChatCompletionMessageParam[] {
  const out: ChatCompletionMessageParam[] = [];
  if (request.system.trim()) out.push({ role: "system", content: request.system });
  for (const m of request.messages as ChatMessage[]) {
    if (m.role === "user") {
      out.push({ role: "user", content: m.content });
    } else if (m.role === "assistant") {
      out.push({
        role: "assistant",
        content: m.text,
        ...(m.toolCalls.length > 0
          ? {
              tool_calls: m.toolCalls.map((c) => ({
                id: c.id,
                type: "function" as const,
                function: { name: c.name, arguments: JSON.stringify(c.input ?? {}) },
              })),
            }
          : {}),
      });
    } else {
      for (const r of m.results) {
        out.push({ role: "tool", tool_call_id: r.toolCallId, content: r.isError ? `Error: ${r.content}` : r.content });
      }
    }
  }
  return out;
}

/** Reject as soon as the signal aborts: the SDK's 429 retry sleep ignores the signal and would hold up the caller's next turn. */
function abortable<T>(p: PromiseLike<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return Promise.resolve(p);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new LLMError("Groq request aborted", "aborted"));
    // Always attach to p first: a request rejecting after we stopped waiting must not become an unhandled rejection.
    Promise.resolve(p)
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", onAbort));
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
}

function mapError(err: unknown, signal?: AbortSignal): unknown {
  if (err instanceof LLMError) return err;
  const msg = err instanceof Error ? err.message : String(err);
  if (signal?.aborted || err instanceof Groq.APIUserAbortError || (err instanceof Error && err.name === "AbortError")) {
    return new LLMError("Groq request aborted", "aborted", err);
  }
  if (err instanceof Groq.APIConnectionError) return new LLMError(`Groq connection error: ${msg}`, "network", err);
  if (err instanceof Groq.APIError) {
    const s = err.status;
    if (s === 401 || s === 403) return new LLMError(`Groq auth failed: ${msg}`, "auth", err);
    if (s === 429) return new LLMError(`Groq rate limited: ${msg}`, "rate_limit", err);
    if (s !== undefined && s >= 500) return new LLMError(`Groq overloaded: ${msg}`, "overloaded", err);
    if (s === 400 || s === 404 || s === 422) return new LLMError(`Groq rejected the request: ${msg}`, "bad_request", err);
  }
  return new LLMError(`Groq call failed: ${msg}`, "unknown", err);
}
