import type {
  CompleteOptions,
  LLMProvider,
  LLMRequest,
  LLMResponse,
  ToolCall,
} from "./types.js";

type StepFields = Partial<Pick<LLMResponse, "text" | "toolCalls" | "stopReason">>;
export type ScriptStep = StepFields | ((req: LLMRequest) => StepFields);

export interface ScriptedProviderOptions {
  /** When the script runs out, return a harmless end_turn reply instead of throwing. */
  fallbackWhenExhausted?: boolean;
}

/** Deterministic provider for offline tests and demos. */
export class ScriptedProvider implements LLMProvider {
  readonly name = "scripted";
  /** Every request received, in order. */
  readonly requests: LLMRequest[] = [];
  private index = 0;
  private idCounter = 0;

  constructor(
    private readonly script: ScriptStep[] = [],
    private readonly options: ScriptedProviderOptions = {},
  ) {}

  async complete(request: LLMRequest, options?: CompleteOptions): Promise<LLMResponse> {
    const start = Date.now();
    this.requests.push(structuredClone(request));

    const step = this.script[this.index++];
    let fields: StepFields;
    if (step === undefined) {
      if (!this.options.fallbackWhenExhausted) {
        throw new Error(
          `ScriptedProvider: script exhausted (request #${this.requests.length}, script has ${this.script.length} steps)`,
        );
      }
      fields = { text: "(scripted provider: no script loaded)" };
    } else {
      fields = typeof step === "function" ? step(request) : step;
    }

    const text = fields.text ?? "";
    const toolCalls: ToolCall[] = (fields.toolCalls ?? []).map((c) => ({
      ...c,
      id: c.id || `scripted_call_${++this.idCounter}`,
    }));
    const stopReason = fields.stopReason ?? (toolCalls.length > 0 ? "tool_use" : "end_turn");

    if (text) options?.onTextDelta?.(text);
    const latencyMs = Date.now() - start;
    return { text, toolCalls, stopReason, latencyMs, firstTokenMs: latencyMs };
  }
}
