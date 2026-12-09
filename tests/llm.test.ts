import Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import { ApiError, type GoogleGenAI } from "@google/genai";
import { AnthropicProvider, GeminiProvider, LLMError, ScriptedProvider, createProvider } from "../src/llm/index.js";
import type { LLMRequest } from "../src/llm/index.js";
import { toolSpecs } from "../src/agent/tools.js";

const baseReq: LLMRequest = { system: "You are a receptionist.", messages: [], tools: [] };

describe("ScriptedProvider", () => {
  it("consumes steps, fills defaults, assigns ids, streams text, records requests", async () => {
    const p = new ScriptedProvider([
      { toolCalls: [{ id: "", name: "lookup", input: { a: 1 } }] },
      (req) => ({ text: `saw ${req.messages.length}` }),
    ]);
    const deltas: string[] = [];
    const r1 = await p.complete(baseReq, { onTextDelta: (d) => deltas.push(d) });
    expect(r1.stopReason).toBe("tool_use");
    expect(r1.toolCalls[0]!.id).toBeTruthy();
    expect(r1.text).toBe("");
    const r2 = await p.complete({ ...baseReq, messages: [{ role: "user", content: "hi" }] }, {
      onTextDelta: (d) => deltas.push(d),
    });
    expect(r2).toMatchObject({ text: "saw 1", stopReason: "end_turn", toolCalls: [] });
    expect(deltas).toEqual(["saw 1"]);
    expect(p.requests).toHaveLength(2);
  });

  it("throws when exhausted, unless fallbackWhenExhausted", async () => {
    await expect(new ScriptedProvider([]).complete(baseReq)).rejects.toThrow(/exhausted/);
    const p = createProvider({ llmProvider: "scripted", llmModel: "x", llmEffort: "low", companyName: "c" });
    expect((await p.complete(baseReq)).text).toBe("(scripted provider: no script loaded)");
  });
});

function fakeClient(message: unknown, textDeltas: string[] = []) {
  const captured: { params?: any; opts?: any } = {};
  const client = {
    beta: {
      messages: {
        stream(params: unknown, opts: unknown) {
          captured.params = params;
          captured.opts = opts;
          const handlers: Array<(d: string) => void> = [];
          return {
            on(ev: string, fn: (d: string) => void) {
              if (ev === "text") handlers.push(fn);
              return this;
            },
            async finalMessage() {
              for (const d of textDeltas) handlers.forEach((h) => h(d));
              return message;
            },
          };
        },
      },
    },
  } as unknown as Anthropic;
  return { client, captured };
}

const msg = (content: unknown[], stop_reason: string) => ({
  content,
  stop_reason,
  usage: { input_tokens: 10, output_tokens: 5 },
});

describe("AnthropicProvider", () => {
  it("strips keywords strict tool use rejects from the real tool schemas", async () => {
    const { client, captured } = fakeClient(msg([{ type: "text", text: "ok" }], "end_turn"));
    await new AnthropicProvider({ model: "m", effort: "low", client }).complete({ system: "S", messages: [{ role: "user", content: "hi" }], tools: toolSpecs });
    const sent = JSON.stringify(captured.params.tools);
    for (const k of ["minLength", "maxLength", "minimum", "maximum"]) expect(sent).not.toContain(`"${k}"`);
    expect(sent).toContain('"additionalProperties":false');
    expect(JSON.stringify(toolSpecs)).toContain('"maxLength"'); // source schemas keep them for zod
  });

  it("translates request params and messages", async () => {
    const thinkingBlocks = [
      { type: "thinking", thinking: "hmm", signature: "sig" },
      { type: "tool_use", id: "t1", name: "lookup", input: { q: 1 } },
    ];
    const { client, captured } = fakeClient(msg([{ type: "text", text: "ok" }], "end_turn"));
    const p = new AnthropicProvider({ model: "claude-opus-5-5", effort: "low", client });
    const ac = new AbortController();
    await p.complete(
      {
        system: "SYS",
        tools: [
          {
            name: "lookup",
            description: "d",
            inputSchema: { type: "object", properties: {}, additionalProperties: false },
          },
        ],
        messages: [
          { role: "user", content: "hello" },
          { role: "assistant", text: "", toolCalls: [], providerData: { provider: "anthropic:claude-opus-5-5", data: thinkingBlocks } },
          {
            role: "tool_results",
            results: [
              { toolCallId: "t1", content: "r1" },
              { toolCallId: "t2", content: "boom", isError: true },
            ],
          },
          { role: "assistant", text: "hi", toolCalls: [{ id: "x", name: "n", input: {} }], providerData: { provider: "other", data: 1 } },
        ],
      },
      { signal: ac.signal },
    );
    const params = captured.params;
    expect(params.system).toEqual([{ type: "text", text: "SYS", cache_control: { type: "ephemeral" } }]);
    expect(params.tools[0].strict).toBe(true);
    expect(params.tools[0].input_schema.additionalProperties).toBe(false);
    expect(params.tool_choice).toEqual({ type: "auto" });
    expect(params.output_config).toEqual({ effort: "low" });
    expect(params.max_tokens).toBe(4096);
    for (const k of ["thinking", "temperature", "top_p", "top_k"]) expect(params).not.toHaveProperty(k);
    expect(params.betas).toContain("server-side-fallback-2026-07-01");
    expect(params.fallbacks).toBe("default");
    expect(captured.opts.signal).toBe(ac.signal);

    expect(params.messages).toHaveLength(4);
    expect(params.messages[1].content).toBe(thinkingBlocks); // verbatim
    expect(params.messages[2]).toEqual({
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "t1", content: "r1" },
        { type: "tool_result", tool_use_id: "t2", content: "boom", is_error: true },
      ],
    });
    expect(params.messages[3].content).toEqual([
      { type: "text", text: "hi" },
      { type: "tool_use", id: "x", name: "n", input: {} },
    ]);
  });

  it("maps tool-use responses, deltas, usage and providerData", async () => {
    const content = [
      { type: "text", text: "Let me " },
      { type: "text", text: "check." },
      { type: "tool_use", id: "t9", name: "lookup", input: { a: 1 } },
    ];
    const { client } = fakeClient(msg(content, "tool_use"), ["Let me ", "check."]);
    const p = new AnthropicProvider({ model: "m", effort: "high", client });
    const deltas: string[] = [];
    const r = await p.complete(baseReq, { onTextDelta: (d) => deltas.push(d) });
    expect(r.text).toBe("Let me check.");
    expect(r.toolCalls).toEqual([{ id: "t9", name: "lookup", input: { a: 1 } }]);
    expect(r.stopReason).toBe("tool_use");
    expect(r.usage).toEqual({ inputTokens: 10, outputTokens: 5 });
    expect(r.providerData).toEqual({ provider: "anthropic:m", data: content });
    expect(r.firstTokenMs).toBeDefined();
    expect(deltas).toEqual(["Let me ", "check."]);
  });

  it.each([
    ["end_turn", "end_turn"],
    ["max_tokens", "max_tokens"],
    ["refusal", "refusal"],
    ["pause_turn", "other"],
    [null, "other"],
  ])("maps stop_reason %s -> %s", async (sdk, expected) => {
    const { client } = fakeClient(msg([], sdk as string));
    const r = await new AnthropicProvider({ model: "m", effort: "low", client }).complete(baseReq);
    expect(r.stopReason).toBe(expected);
  });

  it("maps SDK errors to LLMError kinds", async () => {
    const h = new Headers();
    const cases: Array<[unknown, string]> = [
      [new Anthropic.AuthenticationError(401, {}, "no", h), "auth"],
      [new Anthropic.RateLimitError(429, {}, "slow", h), "rate_limit"],
      [new Anthropic.OverloadedError(529, {}, "busy", h), "overloaded"],
      [new Anthropic.BadRequestError(400, {}, "bad", h), "bad_request"],
      [new Anthropic.APIConnectionError({ message: "down" }), "network"],
      [new Error("weird"), "unknown"],
    ];
    for (const [err, kind] of cases) {
      const client = {
        beta: { messages: { stream: () => ({ on() { return this; }, finalMessage: () => Promise.reject(err) }) } },
      } as unknown as Anthropic;
      const p = new AnthropicProvider({ model: "m", effort: "low", client });
      await expect(p.complete(baseReq)).rejects.toSatisfy((e) => e instanceof LLMError && e.kind === kind);
    }
  });

  const mk = (model = "m") => (client: Anthropic) => new AnthropicProvider({ model, effort: "low", client });

  it("handles fallback blocks: drops pre-boundary thinking/tool_use, executes only post-boundary calls", async () => {
    const fb = { type: "fallback", from: {}, to: {}, trigger: {} };
    const content = [
      { type: "thinking", thinking: "t", signature: "s" },
      { type: "text", text: "early " },
      { type: "tool_use", id: "pre", name: "lookup", input: {} },
      fb,
      { type: "text", text: "late" },
      { type: "tool_use", id: "post", name: "lookup", input: { a: 1 } },
    ];
    const { client } = fakeClient(msg(content, "tool_use"));
    const r = await mk()(client).complete(baseReq);
    expect(r.toolCalls).toEqual([{ id: "post", name: "lookup", input: { a: 1 } }]);
    expect(r.text).toBe("late");
    expect(r.providerData).toEqual({
      provider: "anthropic:m",
      data: [content[1], fb, content[4], content[5]],
    });
  });

  it("keeps paired server tool blocks and drops unpaired / unknown pre-boundary blocks", async () => {
    const fb = { type: "fallback" };
    const content = [
      { type: "server_tool_use", id: "s1", name: "web_search", input: {} },
      { type: "web_search_tool_result", tool_use_id: "s1", content: [] },
      { type: "server_tool_use", id: "s2", name: "web_search", input: {} },
      { type: "mystery_internal", x: 1 },
      fb,
      { type: "text", text: "x" },
    ];
    const { client } = fakeClient(msg(content, "end_turn"));
    const r = await mk()(client).complete(baseReq);
    expect((r.providerData!.data as unknown[])).toEqual([content[0], content[1], fb, content[5]]);
  });

  it("returns no providerData for empty content", async () => {
    const { client } = fakeClient(msg([], "end_turn"));
    expect((await mk()(client).complete(baseReq)).providerData).toBeUndefined();
  });

  it("omits tools/tool_choice when no tools, and system when empty", async () => {
    const { client, captured } = fakeClient(msg([], "end_turn"));
    await mk()(client).complete({ ...baseReq, system: "  " });
    expect(captured.params).not.toHaveProperty("tools");
    expect(captured.params).not.toHaveProperty("tool_choice");
    expect(captured.params).not.toHaveProperty("system");
  });

  it("sanitizes history: whitespace text, empty assistant, empty tool_results, empty error content", async () => {
    const { client, captured } = fakeClient(msg([], "end_turn"));
    await mk()(client).complete({
      ...baseReq,
      messages: [
        { role: "assistant", text: "  hi  ", toolCalls: [] },
        { role: "assistant", text: "   ", toolCalls: [] },
        { role: "tool_results", results: [] },
        { role: "tool_results", results: [{ toolCallId: "a", content: "", isError: true }] },
      ],
    });
    const m = captured.params.messages;
    expect(m).toHaveLength(3);
    expect(m[0].content).toEqual([{ type: "text", text: "hi" }]);
    expect(m[1].content).toEqual([{ type: "text", text: "(no response)" }]);
    expect(m[2].content).toEqual([{ type: "tool_result", tool_use_id: "a", content: "error", is_error: true }]);
  });

  it("rebuilds from text/toolCalls when providerData tag mismatches the model", async () => {
    const { client, captured } = fakeClient(msg([], "end_turn"));
    await mk("model-b")(client).complete({
      ...baseReq,
      messages: [
        {
          role: "assistant",
          text: "yo",
          toolCalls: [],
          providerData: { provider: "anthropic:model-a", data: [{ type: "thinking", thinking: "x", signature: "s" }] },
        },
      ],
    });
    expect(captured.params.messages[0].content).toEqual([{ type: "text", text: "yo" }]);
  });

  it("maps abort to LLMError aborted", async () => {
    const mkErr = (err: unknown) =>
      ({ beta: { messages: { stream: () => ({ on() { return this; }, finalMessage: () => Promise.reject(err) }) } } }) as unknown as Anthropic;
    await expect(mk()(mkErr(new Anthropic.APIUserAbortError())).complete(baseReq)).rejects.toSatisfy(
      (e) => e instanceof LLMError && e.kind === "aborted",
    );
    const ac = new AbortController();
    ac.abort();
    await expect(mk()(mkErr(new Error("x"))).complete(baseReq, { signal: ac.signal })).rejects.toSatisfy(
      (e) => e instanceof LLMError && e.kind === "aborted",
    );
  });

  it("maps 529 InternalServerError to overloaded", async () => {
    const err = new Anthropic.InternalServerError(529, {}, "busy", new Headers());
    const client = {
      beta: { messages: { stream: () => ({ on() { return this; }, finalMessage: () => Promise.reject(err) }) } },
    } as unknown as Anthropic;
    await expect(mk()(client).complete(baseReq)).rejects.toSatisfy((e) => e instanceof LLMError && e.kind === "overloaded");
  });

  it("reports cache usage", async () => {
    const m = { content: [], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 30, cache_creation_input_tokens: 4 } };
    const { client } = fakeClient(m);
    expect((await mk()(client).complete(baseReq)).usage).toEqual({
      inputTokens: 1, outputTokens: 2, cacheReadTokens: 30, cacheWriteTokens: 4,
    });
  });
});

describe("ScriptedProvider request recording", () => {
  it("snapshots requests", async () => {
    const p = new ScriptedProvider([{ text: "a" }]);
    const req: LLMRequest = { ...baseReq, messages: [{ role: "user", content: "hi" }] };
    await p.complete(req);
    req.messages.push({ role: "user", content: "later" });
    expect(p.requests[0]!.messages).toHaveLength(1);
  });
});

function geminiClient(chunks: unknown[], err?: unknown) {
  const captured: { params?: any } = {};
  const client = {
    models: {
      async generateContentStream(params: unknown) {
        captured.params = params;
        if (err) throw err;
        return (async function* () { yield* chunks; })();
      },
    },
  } as unknown as GoogleGenAI;
  return { client, captured };
}
const chunk = (parts: unknown[], finishReason?: string, extra: object = {}) => ({
  candidates: [{ content: { role: "model", parts }, ...(finishReason ? { finishReason } : {}) }],
  ...extra,
});
const gem = (client: GoogleGenAI, model = "g") => new GeminiProvider({ model, client });

describe("GeminiProvider", () => {
  it("translates request: system, tools, tool_results names, replay vs rebuild", async () => {
    const replay = { role: "model", parts: [{ functionCall: { name: "lookup", args: { q: 1 } }, thoughtSignature: "SIG" }] };
    const { client, captured } = geminiClient([chunk([{ text: "ok" }], "STOP")]);
    const ac = new AbortController();
    await gem(client).complete(
      {
        system: "SYS",
        tools: toolSpecs,
        messages: [
          { role: "user", content: "hello" },
          { role: "assistant", text: "", toolCalls: [{ id: "c1", name: "lookup", input: { q: 1 } }], providerData: { provider: "gemini:g", data: replay } },
          { role: "tool_results", results: [{ toolCallId: "c1", content: "r1" }, { toolCallId: "zz", content: "boom", isError: true }] },
          { role: "assistant", text: "hi", toolCalls: [{ id: "x", name: "n", input: {} }], providerData: { provider: "gemini:other", data: replay } },
        ],
      },
      { signal: ac.signal },
    );
    const { contents, config } = captured.params;
    expect(captured.params.model).toBe("g");
    expect(config.systemInstruction).toBe("SYS");
    expect(config.maxOutputTokens).toBe(4096);
    expect(config.abortSignal).toBe(ac.signal);
    expect(config.toolConfig).toEqual({ functionCallingConfig: { mode: "AUTO" } });
    for (const k of ["temperature", "thinkingConfig"]) expect(config).not.toHaveProperty(k);
    const decls = config.tools[0].functionDeclarations;
    expect(decls.map((d: any) => d.name)).toEqual(toolSpecs.map((t) => t.name));
    expect(decls[0].parametersJsonSchema.additionalProperties).toBe(false);
    expect(JSON.stringify(decls)).not.toContain("$schema");
    expect(contents[1]).toBe(replay); // verbatim, thoughtSignature intact
    expect(contents[2]).toEqual({
      role: "user",
      parts: [
        { functionResponse: { id: "c1", name: "lookup", response: { result: "r1" } } },
        { functionResponse: { id: "zz", name: "unknown_tool", response: { error: "boom" } } },
      ],
    });
    expect(contents[3]).toEqual({
      role: "model",
      parts: [{ text: "hi" }, { functionCall: { id: "x", name: "n", args: {} } }],
    });
  });

  it("omits tools and system when empty", async () => {
    const { client, captured } = geminiClient([chunk([{ text: "a" }], "STOP")]);
    await gem(client).complete({ ...baseReq, system: " " });
    for (const k of ["tools", "toolConfig", "systemInstruction"]) expect(captured.params.config).not.toHaveProperty(k);
  });

  it("streams text deltas skipping thoughts, merges chunks, keeps signatures, reports usage", async () => {
    const { client } = geminiClient([
      chunk([{ text: "thinking", thought: true }, { text: "Let me " }]),
      chunk([{ text: "check." }, { functionCall: { name: "lookup", args: { a: 1 } }, thoughtSignature: "S2" }], "STOP", {
        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 7, cachedContentTokenCount: 40 },
      }),
    ]);
    const deltas: string[] = [];
    const r = await gem(client).complete(baseReq, { onTextDelta: (d) => deltas.push(d) });
    expect(deltas).toEqual(["Let me ", "check."]);
    expect(r.text).toBe("Let me check.");
    expect(r.toolCalls).toEqual([{ id: "gemini_call_1", name: "lookup", input: { a: 1 } }]);
    expect(r.stopReason).toBe("tool_use");
    expect(r.usage).toEqual({ inputTokens: 60, outputTokens: 7, cacheReadTokens: 40 });
    expect(r.firstTokenMs).toBeDefined();
    expect(r.providerData).toEqual({
      provider: "gemini:g",
      data: {
        role: "model",
        parts: [
          { text: "thinking", thought: true },
          { text: "Let me check." },
          { functionCall: { name: "lookup", args: { a: 1 } }, thoughtSignature: "S2" },
        ],
      },
    });
  });

  it("keeps given call ids and generates unique ones otherwise", async () => {
    const { client } = geminiClient([
      chunk([
        { functionCall: { id: "gemini_call_2", name: "a", args: {} } },
        { functionCall: { name: "b" } },
        { functionCall: { name: "c", args: {} } },
      ], "STOP"),
    ]);
    const r = await gem(client).complete(baseReq);
    const ids = r.toolCalls.map((c) => c.id);
    expect(ids[0]).toBe("gemini_call_2");
    expect(new Set(ids).size).toBe(3);
    expect(r.toolCalls[1]!.input).toEqual({});
  });

  it.each([
    ["STOP", "end_turn"],
    ["MAX_TOKENS", "max_tokens"],
    ["SAFETY", "refusal"],
    ["PROHIBITED_CONTENT", "refusal"],
    ["RECITATION", "refusal"],
    ["MALFORMED_FUNCTION_CALL", "other"],
  ])("maps finishReason %s -> %s", async (fr, expected) => {
    const { client } = geminiClient([chunk([{ text: "x" }], fr)]);
    expect((await gem(client).complete(baseReq)).stopReason).toBe(expected);
  });

  it("treats promptFeedback.blockReason as refusal with no providerData", async () => {
    const { client } = geminiClient([{ promptFeedback: { blockReason: "SAFETY" } }]);
    const r = await gem(client).complete(baseReq);
    expect(r.stopReason).toBe("refusal");
    expect(r.providerData).toBeUndefined();
  });

  it("maps errors to LLMError kinds", async () => {
    const cases: Array<[unknown, string]> = [
      [new ApiError({ message: "no", status: 401 }), "auth"],
      [new ApiError({ message: "no", status: 403 }), "auth"],
      [new ApiError({ message: "slow", status: 429 }), "rate_limit"],
      [new ApiError({ message: "busy", status: 503 }), "overloaded"],
      [new ApiError({ message: "bad", status: 400 }), "bad_request"],
      [new TypeError("fetch failed"), "network"],
      [new ApiError({ message: "x", status: 500 }), "unknown"],
    ];
    for (const [err, kind] of cases) {
      const { client } = geminiClient([], err);
      await expect(gem(client).complete(baseReq)).rejects.toSatisfy((e) => e instanceof LLMError && e.kind === kind);
    }
    const ac = new AbortController();
    ac.abort();
    const { client } = geminiClient([], new Error("x"));
    await expect(gem(client).complete(baseReq, { signal: ac.signal })).rejects.toSatisfy((e) => e instanceof LLMError && e.kind === "aborted");
  });

  it("requires an API key", () => {
    const saved = process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_API_KEY;
    try {
      expect(() => new GeminiProvider({ model: "g" })).toThrow(/GEMINI_API_KEY/);
      expect(() => new GeminiProvider({ model: "g" })).toThrowError(expect.objectContaining({ kind: "auth" }));
    } finally {
      if (saved !== undefined) process.env.GEMINI_API_KEY = saved;
    }
  });
});
