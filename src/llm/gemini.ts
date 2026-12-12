import { ApiError, FunctionCallingConfigMode, GoogleGenAI, ThinkingLevel, type Content, type FinishReason, type Part } from "@google/genai";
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

interface GeminiProviderOptions {
  model: string;
  /** Defaults to process.env.GEMINI_API_KEY. */
  apiKey?: string;
  /** Injectable for tests. */
  client?: GoogleGenAI;
}

export class GeminiProvider implements LLMProvider {
  readonly name = "gemini";
  private readonly client: GoogleGenAI;
  private readonly model: string;
  /** Tags providerData so another model's parts (and thought signatures) are never replayed. */
  private readonly providerTag: string;

  constructor(opts: GeminiProviderOptions) {
    this.model = opts.model;
    this.providerTag = `gemini:${opts.model}`;
    if (opts.client) {
      this.client = opts.client;
      return;
    }
    const apiKey = opts.apiKey ?? process.env.GEMINI_API_KEY;
    if (!apiKey) throw new LLMError("GEMINI_API_KEY is not set. Add it to .env (see .env.example).", "auth");
    this.client = new GoogleGenAI({ apiKey });
  }

  async complete(request: LLMRequest, options?: CompleteOptions): Promise<LLMResponse> {
    const start = Date.now();
    let firstTokenMs: number | undefined;
    try {
      const stream = await this.client.models.generateContentStream({
        model: this.model,
        contents: toGeminiContents(request.messages, this.providerTag),
        config: {
          maxOutputTokens: 4096,
          // Default thinking cost ~6 s per voice reply vs ~1.5-2.6 s at minimal (measured 2026-12-09); safety rules live in code, not model judgement.
          // shortcut: thinkingLevel is Gemini 3+ only; switch to thinkingBudget if an older model is configured.
          thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL },
          abortSignal: options?.signal,
          ...(request.system.trim() ? { systemInstruction: request.system } : {}),
          ...(request.tools.length > 0
            ? {
                // parametersJsonSchema takes plain JSON Schema (additionalProperties included) as-is.
                tools: [
                  {
                    functionDeclarations: request.tools.map((t) => ({
                      name: t.name,
                      description: t.description,
                      parametersJsonSchema: t.inputSchema,
                    })),
                  },
                ],
                toolConfig: { functionCallingConfig: { mode: FunctionCallingConfigMode.AUTO } },
              }
            : {}),
        },
      });

      const parts: Part[] = [];
      let finishReason: FinishReason | undefined;
      let blocked = false;
      let usage: { promptTokenCount?: number; candidatesTokenCount?: number; cachedContentTokenCount?: number } | undefined;
      for await (const chunk of stream) {
        if (chunk.promptFeedback?.blockReason) blocked = true;
        if (chunk.usageMetadata) usage = chunk.usageMetadata;
        const cand = chunk.candidates?.[0];
        if (cand?.finishReason) finishReason = cand.finishReason;
        for (const part of cand?.content?.parts ?? []) {
          if (part.text && !part.thought) {
            if (firstTokenMs === undefined) firstTokenMs = Date.now() - start;
            options?.onTextDelta?.(part.text);
          }
          const prev = parts[parts.length - 1];
          if (prev && typeof prev.text === "string" && typeof part.text === "string" && !prev.thought === !part.thought && !part.functionCall) {
            prev.text += part.text;
            if (part.thoughtSignature) prev.thoughtSignature = part.thoughtSignature;
          } else {
            parts.push({ ...part });
          }
        }
      }
      return fromParts(parts, finishReason, blocked, usage, this.providerTag, Date.now() - start, firstTokenMs);
    } catch (err) {
      throw mapError(err, options?.signal);
    }
  }
}

function toGeminiContents(messages: ChatMessage[], providerTag: string): Content[] {
  const out: Content[] = [];
  const toolNames = new Map<string, string>();
  for (const m of messages) {
    if (m.role === "user") {
      out.push({ role: "user", parts: [{ text: m.content }] });
    } else if (m.role === "assistant") {
      for (const c of m.toolCalls) toolNames.set(c.id, c.name);
      const data = m.providerData?.data as Content | undefined;
      if (m.providerData?.provider === providerTag && data && Array.isArray(data.parts) && data.parts.length > 0) {
        out.push(data);
      } else {
        const parts: Part[] = [];
        const text = m.text.trim();
        if (text) parts.push({ text });
        for (const c of m.toolCalls) {
          parts.push({ functionCall: { id: c.id, name: c.name, args: (c.input ?? {}) as Record<string, unknown> } });
        }
        if (parts.length === 0) parts.push({ text: "(no response)" });
        out.push({ role: "model", parts });
      }
    } else {
      if (m.results.length === 0) continue;
      out.push({
        role: "user",
        parts: m.results.map((r) => ({
          functionResponse: {
            id: r.toolCallId,
            name: toolNames.get(r.toolCallId) ?? "unknown_tool",
            response: r.isError ? { error: r.content } : { result: r.content },
          },
        })),
      });
    }
  }
  return out;
}

const REFUSAL = new Set<string>(["SAFETY", "PROHIBITED_CONTENT", "BLOCKLIST", "SPII", "RECITATION"]);

function fromParts(
  parts: Part[],
  finishReason: FinishReason | undefined,
  blocked: boolean,
  usage: { promptTokenCount?: number; candidatesTokenCount?: number; cachedContentTokenCount?: number } | undefined,
  providerTag: string,
  latencyMs: number,
  firstTokenMs: number | undefined,
): LLMResponse {
  let text = "";
  const toolCalls: ToolCall[] = [];
  for (const p of parts) {
    if (p.text && !p.thought) text += p.text;
    if (p.functionCall) {
      const used = new Set(toolCalls.map((c) => c.id));
      let id = p.functionCall.id;
      for (let n = toolCalls.length + 1; !id || used.has(id); n++) id = `gemini_call_${n}`;
      toolCalls.push({ id, name: p.functionCall.name ?? "", input: p.functionCall.args ?? {} });
    }
  }
  let stopReason: StopReason;
  if (blocked || (finishReason && REFUSAL.has(finishReason))) stopReason = "refusal";
  else if (finishReason === "MAX_TOKENS") stopReason = "max_tokens";
  else if (finishReason === "STOP" || finishReason === undefined) stopReason = toolCalls.length > 0 ? "tool_use" : "end_turn";
  else stopReason = "other";

  const cached = usage?.cachedContentTokenCount;
  return {
    text,
    toolCalls,
    stopReason,
    ...(parts.length > 0 ? { providerData: { provider: providerTag, data: { role: "model", parts } satisfies Content } } : {}),
    ...(usage
      ? {
          usage: {
            inputTokens: (usage.promptTokenCount ?? 0) - (cached ?? 0), // promptTokenCount includes cached
            outputTokens: usage.candidatesTokenCount ?? 0,
            ...(typeof cached === "number" ? { cacheReadTokens: cached } : {}),
          },
        }
      : {}),
    latencyMs,
    ...(firstTokenMs !== undefined ? { firstTokenMs } : {}),
  };
}

function mapError(err: unknown, signal?: AbortSignal): unknown {
  if (err instanceof LLMError) return err;
  const msg = err instanceof Error ? err.message : String(err);
  if (signal?.aborted || (err instanceof Error && err.name === "AbortError")) {
    return new LLMError("Gemini request aborted", "aborted", err);
  }
  if (err instanceof ApiError) {
    if (err.status === 401 || err.status === 403) return new LLMError(`Gemini auth failed: ${msg}`, "auth", err);
    if (err.status === 429) return new LLMError(`Gemini rate limited: ${msg}`, "rate_limit", err);
    if (err.status === 503 || err.status === 529) return new LLMError(`Gemini overloaded: ${msg}`, "overloaded", err);
    if (err.status === 400) return new LLMError(`Gemini rejected the request: ${msg}`, "bad_request", err);
  }
  if (err instanceof TypeError) return new LLMError(`Gemini connection error: ${msg}`, "network", err);
  return new LLMError(`Gemini call failed: ${msg}`, "unknown", err);
}
