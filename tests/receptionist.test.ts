import { describe, expect, it } from "vitest";
import { Receptionist } from "../src/agent/receptionist.js";
import { createSession } from "../src/agent/session.js";
import { InMemoryRepository } from "../src/data/repository.js";
import { LLMError, ScriptedProvider, type LLMProvider, type ScriptStep } from "../src/llm/index.js";

const verifyCall = {
  id: "c1",
  name: "verify_identity",
  input: { full_name: "Maria Gonzalez", date_of_birth: "March 17, 1984", policy_number: "HL-H-100234", phone: null, zip_code: null },
};

function setup(script: ScriptStep[], maxToolRounds?: number) {
  const provider = new ScriptedProvider(script);
  const repo = new InMemoryRepository();
  const bot = new Receptionist({ provider, repo, companyName: "Harborline Insurance", maxToolRounds });
  const session = createSession("text");
  return { provider, repo, bot, session };
}
const transcriptText = (s: { transcript: { text: string }[] }) => s.transcript.map((t) => t.text).join("\n");

describe("Receptionist conversations", () => {
  it("policy question: verify then read policy, tool results batched per round", async () => {
    const { bot, session, provider } = setup([
      { text: "Thanks for calling. How can I help?" },
      { toolCalls: [verifyCall] },
      { toolCalls: [{ id: "c2", name: "get_policy_details", input: { product: "health" } }, { id: "c3", name: "search_faq", input: { query: "deductible" } }] },
      { text: "Your deductible is one thousand dollars." },
    ]);
    expect(await bot.start(session)).toBe("Thanks for calling. How can I help?");
    const reply = await bot.respond(session, "Hi, I'm Maria Gonzalez, born March 17, 1984. What's my deductible? Policy HL-H-100234");
    expect(reply).toBe("One moment, let me check that. Your deductible is one thousand dollars.");
    expect(session.verifiedHolderId).toBe("PH-0001");
    const batches = session.history.filter((m) => m.role === "tool_results");
    expect(batches).toHaveLength(2);
    expect(batches[1]!.role === "tool_results" && batches[1]!.results.map((r) => r.toolCallId)).toEqual(["c2", "c3"]);
    const last = provider.requests.at(-1)!.messages.at(-1)!;
    expect(last.role === "tool_results" && last.results[0]!.content).toContain("Gold PPO");

    const t = transcriptText(session);
    for (const bad of ["1984-03-17", "03/17/1984", "3/17/1984", "March 17, 1984", "17 March 1984", "HL-H-100234"]) {
      expect(t).not.toContain(bad);
    }
    expect(t).toContain("[DOB]");
  });

  it("claim status: never leaks health description into the transcript", async () => {
    const { bot, session } = setup([
      { text: "Hello" },
      { toolCalls: [verifyCall] },
      { toolCalls: [{ id: "c2", name: "get_claim_status", input: { claim_number: null } }] },
      { text: "Your claim is under review. The knee MRI claim, MRI of left knee, is pending." },
    ]);
    await bot.start(session);
    const reply = await bot.respond(session, "claim status? dob 03/17/1984");
    expect(reply).toContain("under review");
    const t = transcriptText(session);
    expect(t).not.toContain("MRI of left knee");
    expect(t).not.toContain("03/17/1984");
    expect(session.transcript.some((e) => e.role === "tool" && e.text.startsWith("get_claim_status"))).toBe(true);
  });

  it("callback: sets outcome and id, then ends", async () => {
    const { bot, session } = setup([
      { text: "Hello" },
      { toolCalls: [{ id: "c1", name: "schedule_callback", input: { caller_name: "Sam", phone: "555-555-0188", reason: "quote", preferred_time: "tomorrow" } }] },
      { toolCalls: [{ id: "c2", name: "end_call", input: { resolved: true } }], text: "You're booked. Goodbye!" },
      { text: "" },
    ]);
    await bot.start(session);
    const reply = await bot.respond(session, "Please call me back tomorrow");
    expect(reply).toContain("Goodbye");
    expect(session).toMatchObject({ outcome: "callback_scheduled", callbackId: "CB-0001", ended: true });
    expect(await bot.respond(session, "hello?")).toBe("");
  });

  it("transfer: ends the call and doesn't call the model afterwards", async () => {
    const { bot, session, provider } = setup([
      { text: "Hello" },
      { toolCalls: [{ id: "c1", name: "transfer_to_human", input: { reason: "caller_request", summary: "wants a person" } }] },
      { text: "Transferring you now." },
    ]);
    await bot.start(session);
    expect(await bot.respond(session, "Get me a human")).toBe("Transferring you now.");
    expect(session).toMatchObject({ outcome: "transferred", transferReason: "caller_request", ended: true });
    const n = provider.requests.length;
    expect(await bot.respond(session, "wait")).toBe("");
    expect(provider.requests).toHaveLength(n);
  });

  it("failed verification x3 surfaces the lock instruction to the model", async () => {
    const bad = (id: string) => ({ toolCalls: [{ id, name: "verify_identity", input: { ...verifyCall.input, date_of_birth: "1999-01-01" } }] });
    const { bot, session, provider } = setup([
      { text: "Hello" }, bad("a"), bad("b"), bad("c"),
      { text: "Connecting you now." },
    ]);
    await bot.start(session);
    const reply = await bot.respond(session, "my dob is 1999-01-01");
    expect(reply).toBe("One moment, let me check that. Connecting you now.");
    expect(provider.requests.at(-1)!.tools).toEqual([]);
    expect(session.ended).toBe(true);
    expect(session.history.at(-1)).toMatchObject({ role: "assistant", text: "Connecting you now." });
    const lockedMsg = provider.requests.map((r) => r.messages.at(-1)).find((m) => m?.role === "tool_results" && m.results[0]!.content.includes("Verification locked"));
    expect(lockedMsg).toBeDefined();
    expect(session.transferReason).toBe("failed_verification");
    expect(transcriptText(session)).not.toContain("1999-01-01");
  });

  it("refusal stop transfers", async () => {
    const { bot, session } = setup([{ text: "Hello" }, { stopReason: "refusal", text: "" }]);
    await bot.start(session);
    const reply = await bot.respond(session, "something");
    expect(reply).toBe("I'm sorry, I can't help with that. Let me connect you with a member of our team.");
    expect(session).toMatchObject({ outcome: "transferred", transferReason: "other", ended: true });
  });

  it("max_tokens with tool calls does not run the tools", async () => {
    const { bot, session } = setup([
      { text: "Hello" },
      { stopReason: "max_tokens", toolCalls: [{ id: "x", name: "transfer_to_human", input: { reason: "other", summary: "s" } }] },
    ]);
    await bot.start(session);
    const reply = await bot.respond(session, "hi");
    expect(reply).toMatch(/say that again/);
    expect(session.ended).toBe(false);
    expect(session.history.at(-1)).toMatchObject({ role: "assistant", toolCalls: [] });
  });

  it("exceeding maxToolRounds apologises and offers a callback", async () => {
    const loop = { toolCalls: [{ id: "", name: "search_faq", input: { query: "hours" } }] };
    const { bot, session } = setup([{ text: "Hello" }, loop, loop, loop], 2);
    await bot.start(session);
    const reply = await bot.respond(session, "hours?");
    expect(reply).toMatch(/callback/);
    expect(session.history.filter((m) => m.role === "tool_results")).toHaveLength(2);
    expect(session.history.at(-1)).toMatchObject({ role: "assistant", toolCalls: [] });
  });

  it("LLMError becomes a spoken apology and a transfer", async () => {
    const { bot, session } = setup([
      { text: "Hello" },
      () => {
        throw new LLMError("down", "unknown");
      },
    ]);
    await bot.start(session);
    const reply = await bot.respond(session, "hi");
    expect(reply).toMatch(/technical trouble/);
    expect(session).toMatchObject({ outcome: "transferred", transferReason: "other", ended: true });
  });

  it("aborted LLMError returns empty with no transfer", async () => {
    const { bot, session } = setup([
      { text: "Hello" },
      () => {
        throw new LLMError("aborted", "aborted");
      },
    ]);
    await bot.start(session);
    expect(await bot.respond(session, "hi")).toBe("");
    expect(session.ended).toBe(false);
  });

  it("system prompt is identical on every request", async () => {
    const { bot, session, provider } = setup([
      { text: "Hello" },
      { toolCalls: [verifyCall] },
      { text: "Verified." },
    ]);
    await bot.start(session);
    await bot.respond(session, "verify me");
    expect(provider.requests.length).toBe(3);
    expect(new Set(provider.requests.map((r) => r.system)).size).toBe(1);
    expect(provider.requests[0]!.tools.length).toBeGreaterThan(0);
  });

  it("transient errors ask to repeat; two in a row transfer; success resets the streak", async () => {
    const boom = () => {
      throw new LLMError("slow", "overloaded");
    };
    const { bot, session } = setup([{ text: "Hello" }, boom, { text: "ok" }, boom, boom]);
    await bot.start(session);
    expect(await bot.respond(session, "a")).toBe("Sorry, I didn't catch that — could you say it again?");
    expect(session.ended).toBe(false);
    expect(await bot.respond(session, "b")).toBe("ok");
    expect(await bot.respond(session, "c")).toMatch(/didn't catch/);
    expect(await bot.respond(session, "d")).toMatch(/technical trouble/);
    expect(session).toMatchObject({ outcome: "transferred", ended: true });
    // history alternates validly
    const roles = session.history.map((m) => m.role);
    for (let i = 1; i < roles.length; i++) expect(roles[i]).not.toBe(roles[i - 1]);
  });

  it("onProviderError that throws never escapes", async () => {
    const provider = new ScriptedProvider([{ text: "Hello" }, () => { throw new LLMError("x", "unknown"); }]);
    const bot = new Receptionist({
      provider, repo: new InMemoryRepository(), companyName: "H",
      onProviderError: () => { throw new Error("hook bug"); },
    });
    const session = createSession("text");
    await bot.start(session);
    await expect(bot.respond(session, "hi")).resolves.toMatch(/technical trouble/);
  });

  it("empty model reply is replaced by a spoken fallback in history", async () => {
    const { bot, session } = setup([{ text: "Hello" }, { text: "   " }]);
    await bot.start(session);
    expect(await bot.respond(session, "hi")).toBe("Sorry, could you repeat that?");
    expect(session.history.at(-1)).toMatchObject({ role: "assistant", text: "Sorry, could you repeat that?" });
  });

  it("abort pops the unanswered user message but keeps the transcript line", async () => {
    const { bot, session } = setup([{ text: "Hello" }, () => { throw new LLMError("a", "aborted"); }]);
    await bot.start(session);
    const before = session.history.length;
    await bot.respond(session, "interrupt me");
    expect(session.history).toHaveLength(before);
    expect(transcriptText(session)).toContain("interrupt me");
  });

  it("blank input returns empty without touching history; start twice is a no-op", async () => {
    const { bot, session, provider } = setup([{ text: "Hello" }]);
    expect(await bot.start(session)).toBe("Hello");
    expect(await bot.start(session)).toBe("");
    expect(await bot.respond(session, "  \n")).toBe("");
    expect(session.history).toHaveLength(2);
    expect(provider.requests).toHaveLength(1);
  });

  it("serialises concurrent respond calls on one session", async () => {
    const { bot, session } = setup([{ text: "Hello" }, { text: "one" }, { text: "two" }]);
    await bot.start(session);
    const [a, b] = await Promise.all([bot.respond(session, "first"), bot.respond(session, "second")]);
    expect([a, b]).toEqual(["one", "two"]);
    expect(session.history.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant", "user", "assistant"]);
  });

  it("a tool that ends the call blocks later tool calls in the same round", async () => {
    const { bot, session } = setup([
      { text: "Hello" },
      { toolCalls: [
        { id: "t", name: "transfer_to_human", input: { reason: "caller_request", summary: "s" } },
        { id: "cb", name: "schedule_callback", input: { caller_name: "S", phone: "555-555-0188", reason: "r", preferred_time: "t" } },
      ] },
      { text: "Bye" },
    ]);
    await bot.start(session);
    expect(await bot.respond(session, "human please")).toBe("Bye");
    expect(session.callbackId).toBeUndefined();
    expect(session.outcome).toBe("transferred");
  });

  it("goodbye failure falls back to the fixed handoff line", async () => {
    const { bot, session } = setup([
      { text: "Hello" },
      { toolCalls: [{ id: "t", name: "transfer_to_human", input: { reason: "upset_caller", summary: "s" } }] },
      () => { throw new LLMError("down", "network"); },
    ]);
    await bot.start(session);
    expect(await bot.respond(session, "angry")).toMatch(/connecting you with a member of our team/);
    expect(session.history.at(-1)!.role).toBe("assistant");
  });

  it("says the lookup line once per turn, and not when the model already spoke", async () => {
    const { bot, session } = setup([
      { text: "Hello" },
      { toolCalls: [{ id: "f1", name: "search_faq", input: { query: "hours" } }] },
      { toolCalls: [{ id: "f2", name: "search_faq", input: { query: "weekend" } }] },
      { text: "We're open nine to five." },
      { text: "Sure, checking.", toolCalls: [{ id: "f3", name: "search_faq", input: { query: "grace" } }] },
      { text: "Thirty days." },
    ]);
    await bot.start(session);
    const streamed: string[] = [];
    expect(await bot.respond(session, "hours?", { onTextDelta: (d) => streamed.push(d) })).toBe(
      "One moment, let me check that. We're open nine to five.",
    );
    expect(streamed.join("")).toContain("One moment, let me check that.\n");
    expect(await bot.respond(session, "grace period?")).toBe("Sure, checking. Thirty days.");
  });

  it("does not ask for a second goodbye when the model said one with end_call", async () => {
    const { bot, session, provider } = setup([
      { text: "Hello" },
      { text: "Have a great day. Goodbye.", toolCalls: [{ id: "e", name: "end_call", input: { resolved: true } }] },
    ]);
    await bot.start(session);
    expect(await bot.respond(session, "that's all")).toBe("Have a great day. Goodbye.");
    expect(provider.requests).toHaveLength(2);
  });

  it("verify lockout with model text still gets the hand-off line", async () => {
    const bad = (id: string) => ({ id, name: "verify_identity", input: { full_name: "Nobody Real", date_of_birth: "1999-01-01", policy_number: "HL-H-000000", phone: null, zip_code: null } });
    const { bot, session } = setup([
      { text: "Hello" },
      { toolCalls: [bad("v1")] },
      { toolCalls: [bad("v2")] },
      { text: "Let me check that for you.", toolCalls: [bad("v3")] },
      { text: "" },
    ]);
    await bot.start(session);
    const reply = await bot.respond(session, "try again");
    expect(session).toMatchObject({ ended: true, transferReason: "failed_verification" });
    expect(reply).toMatch(/connecting you with a member of our team/);
  });
});

describe("model call time limit", () => {
  /** Greets, then every later call stalls; streams late text after `lateMs` and ignores the abort signal. */
  function stallingBot(lateMs?: number) {
    let n = 0;
    const signals: AbortSignal[] = [];
    const provider: LLMProvider = {
      name: "stall",
      async complete(_req, opts) {
        if (n++ === 0) return { text: "Hello", toolCalls: [], stopReason: "end_turn", latencyMs: 0 };
        if (opts?.signal) signals.push(opts.signal);
        if (lateMs !== undefined) setTimeout(() => opts?.onTextDelta?.("LATE TEXT"), lateMs);
        return new Promise(() => {}); // never settles
      },
    };
    const bot = new Receptionist({ provider, repo: new InMemoryRepository(), companyName: "Harborline Insurance", modelTimeoutMs: 30 });
    return { bot, session: createSession(), signals };
  }

  it("first stall gets the retry line, a second in a row transfers", async () => {
    const { bot, session, signals } = stallingBot();
    await bot.start(session);
    expect(await bot.respond(session, "hours?")).toMatch(/could you say it again/);
    expect(signals[0]!.aborted).toBe(true); // the stalled request was cancelled
    expect(session.ended).toBe(false);
    expect(await bot.respond(session, "hours?")).toMatch(/technical trouble/);
    expect(session).toMatchObject({ ended: true, outcome: "transferred" });
  });

  it("text that arrives after the time limit is never streamed", async () => {
    const { bot, session } = stallingBot(60);
    await bot.start(session);
    const streamed: string[] = [];
    await bot.respond(session, "hi", { onTextDelta: (d) => streamed.push(d) });
    await new Promise((r) => setTimeout(r, 80));
    expect(streamed.join("")).not.toContain("LATE TEXT");
    expect(streamed.join("")).toMatch(/could you say it again/);
  });

  it("a caller barge-in is still an abort, not a timeout", async () => {
    const { bot, session } = stallingBot();
    await bot.start(session);
    const ac = new AbortController();
    const provider = (bot as unknown as { deps: { provider: LLMProvider } }).deps.provider;
    provider.complete = (_req, opts) =>
      new Promise((_res, rej) => opts?.signal?.addEventListener("abort", () => rej(new LLMError("aborted", "aborted"))));
    const p = bot.respond(session, "wait", { signal: ac.signal });
    ac.abort();
    expect(await p).toBe("");
    expect(session.providerFailureStreak ?? 0).toBe(0);
  });
});

