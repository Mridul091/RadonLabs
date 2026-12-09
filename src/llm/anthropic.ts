import Anthropic from "@anthropic-ai/sdk";
import type { Effort } from "../config.js";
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

type BetaMessage = Anthropic.Beta.Messages.BetaMessage;
type BetaMessageParam = Anthropic.Beta.Messages.BetaMessageParam;
type BetaContentBlockParam = Anthropic.Beta.Messages.BetaContentBlockParam;

const FALLBACK_BETA = "server-side-fallback-2026-07-01";

// Strict tool use rejects these keywords; zod still enforces them when the tool runs.
const UNSUPPORTED_KEYS = new Set(["minLength", "maxLength", "minimum", "maximum", "multipleOf"]);
function stripUnsupported(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(stripUnsupported);
  if (!schema || typeof schema !== "object") return schema;
  return Object.fromEntries(
    Object.entries(schema)
      .filter(([k]) => !UNSUPPORTED_KEYS.has(k))
      .map(([k, v]) => [k, k === "properties" ? Object.fromEntries(Object.entries(v as object).map(([pk, pv]) => [pk, stripUnsupported(pv)])) : stripUnsupported(v)]),
  );
}

interface AnthropicProviderOptions {
  model: string;
  effort: Effort;
  /** Injectable for tests. Defaults to `new Anthropic()` (credentials from env / auth profile). */
  client?: Anthropic;
}

export class AnthropicProvider implements LLMProvider {
  readonly name = "anthropic";
  private readonly client: Anthropic;
  private readonly model: string;
  private readonly effort: Effort;
  /** Tags providerData so another model's blocks are never replayed after LLM_MODEL changes. */
  private readonly providerTag: string;

  constructor(opts: AnthropicProviderOptions) {
    this.model = opts.model;
    this.providerTag = `anthropic:${opts.model}`;
    this.effort = opts.effort;
    this.client = opts.client ?? new Anthropic();
  }

  async complete(request: LLMRequest, options?: CompleteOptions): Promise<LLMResponse> {
    const start = Date.now();
    let firstTokenMs: number | undefined;

    // No thinking/temperature/top_p/prefill/forced tool_choice: Opus 5.5 400s on them.
    // Thinking is omitted (adaptive by default).
    const params = {
      model: this.model,
      max_tokens: 4096,
      ...(request.system.trim()
        ? {
            system: [
              { type: "text" as const, text: request.system, cache_control: { type: "ephemeral" as const } },
            ],
          }
        : {}),
      messages: toAnthropicMessages(request.messages, this.providerTag),
      ...(request.tools.length > 0
        ? {
            tools: request.tools.map((t) => ({
              name: t.name,
              description: t.description,
              strict: true,
              input_schema: stripUnsupported(t.inputSchema) as Anthropic.Beta.Messages.BetaTool.InputSchema,
            })),
            tool_choice: { type: "auto" as const },
          }
        : {}),
      output_config: { effort: this.effort },
      betas: [FALLBACK_BETA],
      fallbacks: "default" as const,
    };

    try {
      const stream = this.client.beta.messages.stream(params, { signal: options?.signal });
      stream.on("text", (delta: string) => {
        if (firstTokenMs === undefined) firstTokenMs = Date.now() - start;
        options?.onTextDelta?.(delta);
      });
      const message = await stream.finalMessage();
      return fromAnthropicMessage(message, this.providerTag, Date.now() - start, firstTokenMs);
    } catch (err) {
      throw mapError(err, options?.signal);
    }
  }
}

function toAnthropicMessages(messages: ChatMessage[], providerTag: string): BetaMessageParam[] {
  const out: BetaMessageParam[] = [];
  for (const m of messages) {
    if (m.role === "user") {
      out.push({ role: "user", content: m.content });
    } else if (m.role === "assistant") {
      if (m.providerData?.provider === providerTag && Array.isArray(m.providerData.data) && m.providerData.data.length > 0) {
        out.push({ role: "assistant", content: m.providerData.data as BetaContentBlockParam[] });
      } else {
        const blocks: BetaContentBlockParam[] = [];
        const text = m.text.trim();
        if (text) blocks.push({ type: "text", text });
        for (const c of m.toolCalls) {
          blocks.push({ type: "tool_use", id: c.id, name: c.name, input: c.input });
        }
        if (blocks.length === 0) blocks.push({ type: "text", text: "(no response)" });
        out.push({ role: "assistant", content: blocks });
      }
    } else {
      if (m.results.length === 0) continue;
      out.push({
        role: "user",
        content: m.results.map((r) => ({
          type: "tool_result" as const,
          tool_use_id: r.toolCallId,
          content: r.isError && r.content === "" ? "error" : r.content,
          ...(r.isError ? { is_error: true } : {}),
        })),
      });
    }
  }
  return out;
}

function mapStopReason(reason: string | null): StopReason {
  switch (reason) {
    case "end_turn":
    case "tool_use":
    case "max_tokens":
    case "refusal":
      return reason;
    default:
      return "other";
  }
}

type AnyBlock = { type: string; [k: string]: unknown };

/**
 * Server-side fallback replay rule: after a mid-output fallback, omit thinking,
 * redacted_thinking and tool_use blocks, any server_tool_use without its matching
 * server tool result, and any other unrecognized model-internal block type that appear
 * before the final `fallback` block. Text, paired server-tool blocks and everything
 * after the boundary echo normally; the fallback block stays where it was.
 */
function filterForReplay(content: AnyBlock[], boundary: number): AnyBlock[] {
  if (boundary < 0) return content;
  const resultFor = new Set<string>();
  for (const b of content) {
    if (b.type.endsWith("_tool_result") && typeof b.tool_use_id === "string") resultFor.add(b.tool_use_id);
  }
  const serverUseIds = new Set<string>();
  for (const b of content) {
    if (b.type === "server_tool_use" && typeof b.id === "string" && resultFor.has(b.id)) serverUseIds.add(b.id);
  }
  return content.filter((b, i) => {
    if (i >= boundary) return true;
    if (b.type === "text" || b.type === "fallback") return true;
    if (b.type === "server_tool_use") return serverUseIds.has(b.id as string);
    if (b.type.endsWith("_tool_result")) return serverUseIds.has(b.tool_use_id as string);
    return false; // thinking, redacted_thinking, tool_use, unrecognized
  });
}

function fromAnthropicMessage(
  message: BetaMessage,
  providerTag: string,
  latencyMs: number,
  firstTokenMs: number | undefined,
): LLMResponse {
  const content = message.content as unknown as AnyBlock[];
  let boundary = -1;
  content.forEach((b, i) => {
    if (b.type === "fallback") boundary = i;
  });
  // Pre-boundary text may already have been streamed via onTextDelta before the fallback
  // happened; `text` below only contains post-boundary text, so Phase 2 (voice) must handle
  // the duplicate/discarded early output. Pre-boundary tool calls must never execute.
  let text = "";
  const toolCalls: ToolCall[] = [];
  for (let i = boundary + 1; i < content.length; i++) {
    const block = content[i]!;
    if (block.type === "text") text += block.text as string;
    else if (block.type === "tool_use") {
      toolCalls.push({ id: block.id as string, name: block.name as string, input: block.input });
    }
  }
  const replay = filterForReplay(content, boundary);
  const u = message.usage;
  return {
    text,
    toolCalls,
    stopReason: mapStopReason(message.stop_reason),
    ...(replay.length > 0 ? { providerData: { provider: providerTag, data: replay } } : {}),
    usage: {
      inputTokens: u.input_tokens,
      outputTokens: u.output_tokens,
      ...(typeof u.cache_read_input_tokens === "number" ? { cacheReadTokens: u.cache_read_input_tokens } : {}),
      ...(typeof u.cache_creation_input_tokens === "number" ? { cacheWriteTokens: u.cache_creation_input_tokens } : {}),
    },
    latencyMs,
    ...(firstTokenMs !== undefined ? { firstTokenMs } : {}),
  };
}

function isOverloadedBody(body: unknown): boolean {
  const b = body as { type?: unknown; error?: { type?: unknown } } | null | undefined;
  return b?.type === "overloaded_error" || b?.error?.type === "overloaded_error";
}

function mapError(err: unknown, signal?: AbortSignal): unknown {
  if (err instanceof LLMError) return err;
  const msg = err instanceof Error ? err.message : String(err);
  if (err instanceof Anthropic.APIUserAbortError || signal?.aborted) {
    return new LLMError("Anthropic request aborted", "aborted", err);
  }
  if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) {
    return new LLMError(`Anthropic auth failed: ${msg}`, "auth", err);
  }
  if (err instanceof Anthropic.RateLimitError) {
    return new LLMError(`Anthropic rate limited: ${msg}`, "rate_limit", err);
  }
  if (
    err instanceof Anthropic.OverloadedError ||
    (err instanceof Anthropic.APIError && (err.status === 529 || isOverloadedBody(err.error)))
  ) {
    return new LLMError(`Anthropic overloaded: ${msg}`, "overloaded", err);
  }
  if (err instanceof Anthropic.BadRequestError) {
    return new LLMError(`Anthropic rejected the request: ${msg}`, "bad_request", err);
  }
  if (err instanceof Anthropic.APIConnectionError) {
    return new LLMError(`Anthropic connection error: ${msg}`, "network", err);
  }
  return new LLMError(`Anthropic call failed: ${msg}`, "unknown", err);
}
