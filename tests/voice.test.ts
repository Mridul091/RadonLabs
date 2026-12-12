import { describe, expect, it } from "vitest";
import { Receptionist } from "../src/agent/receptionist.js";
import { createSession } from "../src/agent/session.js";
import { InMemoryRepository } from "../src/data/repository.js";
import { LLMError, ScriptedProvider, type LLMProvider, type LLMRequest, type ScriptStep } from "../src/llm/index.js";
import { VoiceCall } from "../src/voice/call.js";
import { ScriptedSpeech } from "../src/voice/scripted.js";
import { SentenceBuffer } from "../src/voice/sentences.js";
import type { ServerMessage } from "../src/voice/types.js";

const dec = new TextDecoder();
const verifyCall = {
  id: "c1",
  name: "verify_identity",
  input: { full_name: "Maria Gonzalez", date_of_birth: "March 17, 1984", policy_number: "HL-H-100234", phone: null, zip_code: null },
};

function setup(script: ScriptStep[], speechOpts?: { chunks?: number; delayMs?: number }) {
  const provider = new ScriptedProvider(script);
  const receptionist = new Receptionist({ provider, repo: new InMemoryRepository(), companyName: "Harborline Insurance" });
  const speech = new ScriptedSpeech(speechOpts);
  const session = createSession("browser_voice");
  const sent: (ServerMessage | Uint8Array)[] = [];
  const logs: string[] = [];
  const call = new VoiceCall({ receptionist, speech, session, send: (m) => sent.push(m), log: (l) => logs.push(l) });
  const msgs = () => sent.filter((m): m is ServerMessage => !(m instanceof Uint8Array));
  const audioText = () => sent.filter((m): m is Uint8Array => m instanceof Uint8Array).map((b) => dec.decode(b)).join("");
  return { provider, speech, session, call, sent, logs, msgs, audioText };
}

async function waitFor(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(cond()).toBe(true);
}

describe("SentenceBuffer", () => {
  it("splits on [.!?] + whitespace and on newline, keeping the tail until flush", () => {
    const b = new SentenceBuffer();
    expect(b.push("Hello the")).toEqual([]);
    expect(b.push("re. How are you? Fine")).toEqual(["Hello there.", "How are you?"]);
    expect(b.push("!")).toEqual([]); // no whitespace after yet
    expect(b.push("\n")).toEqual(["Fine!"]);
    expect(b.push("No boundary 3.5 here")).toEqual([]);
    expect(b.flush()).toEqual(["No boundary 3.5 here"]);
    expect(b.flush()).toEqual([]);
    expect(b.push("\n\n  \n")).toEqual([]);
  });
});

describe("VoiceCall", () => {
  it("speaks and captions the greeting", async () => {
    const t = setup([{ text: "Thanks for calling. How can I help?" }]);
    await t.call.start();
    expect(t.speech.spoken).toEqual(["Thanks for calling.", "How can I help?"]);
    expect(t.audioText()).toBe("Thanks for calling.How can I help?");
    expect(t.msgs().filter((m) => m.type === "caption")).toEqual([
      { type: "caption", role: "agent", text: "Thanks for calling.", final: true },
      { type: "caption", role: "agent", text: "How can I help?", final: true },
    ]);
  });

  it("caller utterance gets a reply spoken in sentence order, and mic audio reaches STT", async () => {
    const t = setup([{ text: "Hello." }, { text: "First. Second. Third." }]);
    await t.call.start();
    t.call.audio(new Uint8Array([1, 2]));
    expect(t.speech.audioIn).toHaveLength(1);
    t.speech.interim("what");
    t.speech.final("what are my hours");
    t.speech.endUtterance();
    await waitFor(() => t.speech.spoken.length === 4);
    expect(t.speech.spoken.slice(1)).toEqual(["First.", "Second.", "Third."]);
    expect(t.msgs()).toContainEqual({ type: "caption", role: "caller", text: "what", final: false });
    expect(t.msgs()).toContainEqual({ type: "caption", role: "caller", text: "what are my hours", final: true });
  });

  it("barge-in clears audio, stops later sentences, and tells the model what was heard", async () => {
    const t = setup(
      [{ text: "Hello." }, { text: "First sentence. Second sentence. Third sentence." }, { text: "Sure." }],
      { chunks: 3, delayMs: 20 },
    );
    await t.call.start();
    t.speech.final("tell me");
    t.speech.endUtterance();
    await waitFor(() => t.audioText().includes("First"));
    t.speech.interim("wait, stop");
    expect(t.msgs().at(-1)).toEqual({ type: "caption", role: "caller", text: "wait, stop", final: false });
    expect(t.msgs()).toContainEqual({ type: "clear" });
    expect(t.session.heardBeforeInterrupt).toBe("First sentence.");
    expect(t.session.transcript.some((e) => e.role === "system" && e.text === "agent interrupted")).toBe(true);
    await new Promise((r) => setTimeout(r, 100));
    expect(t.speech.spoken).toEqual(["Hello.", "First sentence."]);

    t.speech.final("wait");
    t.speech.endUtterance();
    await waitFor(() => t.provider.requests.length === 3);
    const last = t.provider.requests[2]!.messages.at(-1)!;
    expect(last.role === "user" && last.content).toContain("interrupted");
    expect(last.role === "user" && last.content).toContain("First sentence.");
    expect(t.session.heardBeforeInterrupt).toBeUndefined();
  });

  it("records turn latency without transcript text in the log", async () => {
    const t = setup([{ text: "Hello." }, { text: "Secret reply words." }]);
    await t.call.start();
    expect(t.session.turnLatenciesMs).toBeUndefined(); // greeting has no t0
    t.speech.final("quite private words");
    t.speech.endUtterance();
    await waitFor(() => t.session.turnLatenciesMs?.length === 1);
    expect(t.logs.some((l) => /^turn latency \d+ms$/.test(l))).toBe(true);
    expect(t.logs.join("\n")).not.toMatch(/private|Secret/);
  });

  it("sends ended and closes the listen stream when the agent ends the call", async () => {
    const t = setup([
      { text: "Hello." },
      { toolCalls: [{ id: "c1", name: "end_call", input: { resolved: true } }], text: "Bye now." },
      { text: "" },
    ]);
    await t.call.start();
    t.speech.final("that's all");
    t.speech.endUtterance();
    await waitFor(() => t.msgs().some((m) => m.type === "ended"));
    expect(t.speech.listenClosed).toBe(true);
    expect(t.session.ended).toBe(true);
    const types = t.sent.map((m) => (m instanceof Uint8Array ? "audio" : m.type));
    expect(types.at(-1)).toBe("ended");
    expect(t.speech.spoken).toContain("Bye now.");
  });

  it("hangup is idempotent, aborts, marks abandoned and stops sending", async () => {
    const t = setup([{ text: "Hello there. More words." }], { chunks: 3, delayMs: 20 });
    const started = t.call.start();
    await waitFor(() => t.audioText().length > 0);
    t.call.hangup();
    t.call.hangup();
    await started;
    expect(t.session).toMatchObject({ outcome: "abandoned", ended: true });
    expect(t.speech.listenClosed).toBe(true);
    const n = t.sent.length;
    await new Promise((r) => setTimeout(r, 80));
    expect(t.sent).toHaveLength(n);
    expect(t.speech.spoken).toEqual(["Hello there."]);
  });

  it("hangup keeps an existing outcome", async () => {
    const t = setup([{ text: "Hi." }]);
    await t.call.start();
    t.session.outcome = "resolved";
    t.call.hangup();
    expect(t.session.outcome).toBe("resolved");
  });

  it("a listen error ends the call; logs never contain the raw DOB", async () => {
    const t = setup([{ text: "Hello." }, { toolCalls: [verifyCall] }, { text: "Verified." }]);
    await t.call.start();
    t.speech.final("I'm Maria Gonzalez, born 03/17/1984, policy HL-H-100234");
    t.speech.endUtterance();
    await waitFor(() => t.speech.spoken.includes("Verified."));
    expect(t.session.verifiedHolderId).toBeDefined();
    t.speech.fail(new Error("stream broke for 03/17/1984"));
    expect(t.session).toMatchObject({ ended: true });
    expect(t.speech.listenClosed).toBe(true);
    const all = t.logs.join("\n");
    expect(all).toContain("speech error");
    expect(all).not.toContain("03/17/1984");
    expect(all).not.toContain("Maria");
  });

  it("a throwing speak() is logged and does not break the turn", async () => {
    const t = setup([{ text: "Hello. Again." }]);
    // eslint-disable-next-line require-yield
    t.speech.speak = async function* () {
      throw new Error("tts down");
    };
    await t.call.start();
    expect(t.logs.filter((l) => l.includes("speech error"))).toHaveLength(2);
  });

  it("a single interim word (noise/echo) does not interrupt the agent", async () => {
    const t = setup([{ text: "Hello." }, { text: "One. Two." }], { chunks: 3, delayMs: 10 });
    await t.call.start();
    t.speech.final("tell me");
    t.speech.endUtterance();
    await waitFor(() => t.audioText().includes("One"));
    t.speech.interim("uh");
    await waitFor(() => t.speech.spoken.includes("Two."));
    expect(t.msgs()).not.toContainEqual({ type: "clear" });
  });
});

/** Provider whose nth call (0-based) is in `hang`: it waits for abort, then throws like a real adapter. */
function abortableProvider(replies: Record<number, string>, hang: number[], endCallAt?: number) {
  const requests: LLMRequest[] = [];
  const provider: LLMProvider = {
    name: "test",
    async complete(req, opts) {
      const n = requests.push(structuredClone(req)) - 1;
      if (hang.includes(n)) {
        await new Promise<void>((resolve) => opts?.signal?.addEventListener("abort", () => resolve(), { once: true }));
        throw new LLMError("aborted", "aborted");
      }
      if (n === endCallAt) {
        return { text: "", toolCalls: [{ id: "e1", name: "end_call", input: { resolved: true } }], stopReason: "tool_use", latencyMs: 0 };
      }
      const text = replies[n] ?? "";
      if (text) opts?.onTextDelta?.(text);
      return { text, toolCalls: [], stopReason: "end_turn", latencyMs: 0 };
    },
  };
  return { provider, requests };
}

function voiceSetup(provider: LLMProvider, speechOpts?: { chunks?: number; delayMs?: number }) {
  const receptionist = new Receptionist({ provider, repo: new InMemoryRepository(), companyName: "Harborline Insurance" });
  const speech = new ScriptedSpeech(speechOpts);
  const session = createSession("browser_voice");
  const sent: (ServerMessage | Uint8Array)[] = [];
  const call = new VoiceCall({ receptionist, speech, session, send: (m) => sent.push(m), log: () => {} });
  return { speech, session, call, sent };
}

describe("VoiceCall barge-in edge cases", () => {
  it("a second barge-in before the model answers keeps the caller's earlier words and the heard note", async () => {
    const { provider, requests } = abortableProvider({ 0: "Hello. How can I help you today?", 2: "Got it." }, [1]);
    const t = voiceSetup(provider, { chunks: 3, delayMs: 20 });
    const greeting = t.call.start();
    await waitFor(() => t.speech.spoken.length === 1);
    t.speech.final("my policy is HL-H-100234"); // interrupts the greeting
    t.speech.endUtterance(); // turn B: model hangs
    await waitFor(() => requests.length === 2);
    t.speech.final("and my claim"); // interrupts B before it answered
    t.speech.endUtterance();
    await waitFor(() => requests.length === 3);
    await greeting;
    const last = requests[2]!.messages.at(-1)!;
    const content = last.role === "user" ? last.content : "";
    expect(content).toContain("my policy is HL-H-100234");
    expect(content).toContain("and my claim");
    expect(content).toContain('They only heard: "Hello."');
    expect(t.session.unansweredInput).toBeUndefined();
  });

  it("caller cutting in during the goodbye records no goodbye line that was never heard", async () => {
    const { provider } = abortableProvider({ 0: "Hello." }, [2], 1);
    const t = voiceSetup(provider);
    await t.call.start();
    t.speech.final("that's all, bye");
    t.speech.endUtterance();
    await waitFor(() => t.session.ended);
    t.speech.final("oh wait one more thing"); // aborts the goodbye model call
    await waitFor(() => t.sent.some((m) => !(m instanceof Uint8Array) && m.type === "ended"));
    const agentLines = t.session.transcript.filter((e) => e.role === "agent").map((e) => e.text);
    expect(agentLines).toEqual(["Hello."]);
  });
});
