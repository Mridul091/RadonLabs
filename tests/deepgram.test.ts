import { afterEach, describe, expect, it, vi } from "vitest";
import { DeepgramSpeech, endsSentence } from "../src/voice/deepgram.js";

afterEach(() => vi.unstubAllGlobals());

function bodyOf(parts: number[][]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(c) {
      for (const p of parts) c.enqueue(new Uint8Array(p));
      c.close();
    },
  });
}

describe("DeepgramSpeech.speak", () => {
  it("never splits a 16-bit sample across frames", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(bodyOf([[1, 2, 3], [4], [5, 6, 7], [8]]))));
    const out: number[][] = [];
    for await (const c of new DeepgramSpeech("k").speak("hi", new AbortController().signal)) out.push([...c]);
    expect(out.every((c) => c.length % 2 === 0)).toBe(true);
    expect(out.flat()).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it("throws on an HTTP error, but stops quietly when aborted", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("no", { status: 401 })));
    await expect(new DeepgramSpeech("k").speak("hi", new AbortController().signal).next()).rejects.toThrow("401");
    const ac = new AbortController();
    ac.abort();
    vi.stubGlobal("fetch", vi.fn(async () => { throw new DOMException("aborted", "AbortError"); }));
    expect((await new DeepgramSpeech("k").speak("hi", ac.signal).next()).done).toBe(true);
  });

  it("refuses to start without a key", () => {
    expect(() => new DeepgramSpeech("")).toThrow("DEEPGRAM_API_KEY");
  });
});

describe("endsSentence", () => {
  it("tells a finished sentence from a mid-sentence pause", () => {
    expect(endsSentence("insurance term.")).toBe(true);
    expect(endsSentence("What are your hours? ")).toBe(true);
    expect(endsSentence('He said "stop!"')).toBe(true);
    expect(endsSentence("So I want to know more about my")).toBe(false);
    expect(endsSentence("")).toBe(false);
  });
});
