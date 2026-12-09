// Provider-neutral LLM interface. Nothing outside src/llm/<provider>.ts may import a vendor SDK.
// SHARED CONTRACT — owned by the lead. Do not change without the lead's approval.

/** JSON Schema for a tool's input. Must be an object schema with additionalProperties: false. */
export type JsonSchema = {
  type: "object";
  properties: Record<string, unknown>;
  required?: string[];
  additionalProperties: false;
};

export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: JsonSchema;
}

export interface ToolCall {
  id: string;
  name: string;
  input: unknown; // validate before use
}

export interface ToolResult {
  toolCallId: string;
  content: string;
  isError?: boolean;
}

export type ChatMessage =
  | { role: "user"; content: string }
  | {
      role: "assistant";
      text: string;
      toolCalls: ToolCall[];
      /**
       * Opaque provider-native payload (e.g. the raw content blocks, including thinking
       * blocks) that the same provider must be able to replay verbatim on the next request.
       * Other providers ignore it.
       */
      providerData?: { provider: string; data: unknown };
    }
  | { role: "tool_results"; results: ToolResult[] };

export interface LLMRequest {
  system: string;
  messages: ChatMessage[];
  tools: ToolSpec[];
}

export type StopReason = "end_turn" | "tool_use" | "max_tokens" | "refusal" | "other";

export interface LLMResponse {
  text: string;
  toolCalls: ToolCall[];
  stopReason: StopReason;
  providerData?: { provider: string; data: unknown };
  usage?: {
    inputTokens: number; // uncached input only
    outputTokens: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
  };
  /** Wall-clock time of the request in ms. */
  latencyMs: number;
  /** Time until the first text delta arrived, if streamed. */
  firstTokenMs?: number;
}

export interface CompleteOptions {
  /** Called with each text delta as it streams (Phase 2 voice will speak these early). */
  onTextDelta?: (delta: string) => void;
  signal?: AbortSignal;
}

export interface LLMProvider {
  readonly name: string;
  complete(request: LLMRequest, options?: CompleteOptions): Promise<LLMResponse>;
}

export class LLMError extends Error {
  constructor(
    message: string,
    readonly kind:
      | "auth"
      | "rate_limit"
      | "overloaded"
      | "bad_request"
      | "network"
      | "aborted" // caller barge-in / signal aborted — not a failure
      | "unknown",
    readonly cause?: unknown,
  ) {
    super(message);
    this.name = "LLMError";
  }
}
