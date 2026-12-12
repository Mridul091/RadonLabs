// Deepgram speech adapter: live speech-to-text (WebSocket) and text-to-speech (streaming HTTP). No SDK needed.
import WebSocket from "ws";
import { MIC_SAMPLE_RATE, SPEAKER_SAMPLE_RATE, type ListenEvents, type ListenStream, type SpeechProvider } from "./types.js";

const LISTEN_URL =
  "wss://api.deepgram.com/v1/listen?model=nova-3&encoding=linear16&channels=1&interim_results=true" +
  `&sample_rate=${MIC_SAMPLE_RATE}&endpointing=300&utterance_end_ms=1500&vad_events=true&smart_format=true`;
const SPEAK_URL = `https://api.deepgram.com/v1/speak?encoding=linear16&container=none&sample_rate=${SPEAKER_SAMPLE_RATE}`;

export class DeepgramSpeech implements SpeechProvider {
  readonly name = "deepgram";

  constructor(
    private readonly apiKey: string,
    private readonly voice = "aura-2-thalia-en",
  ) {
    if (!apiKey) throw new Error("DEEPGRAM_API_KEY is not set");
  }

  listen(events: ListenEvents): ListenStream {
    const ws = new WebSocket(LISTEN_URL, { headers: { Authorization: `Token ${this.apiKey}` } });
    const early: Uint8Array[] = []; // mic audio that arrives before the socket opens
    let lastFinal = ""; // latest settled text in the current utterance
    ws.on("open", () => early.splice(0).forEach((a) => ws.send(a)));
    ws.on("unexpected-response", (_req, res) => events.onError(new Error(`Deepgram listen rejected: HTTP ${res.statusCode}`)));
    ws.on("error", (e) => events.onError(e));
    ws.on("message", (data) => {
      let m: { type?: string; is_final?: boolean; speech_final?: boolean; channel?: { alternatives?: { transcript?: string }[] } };
      try {
        m = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (m.type === "Results") {
        const text = m.channel?.alternatives?.[0]?.transcript ?? "";
        if (text) events.onTranscript(text, m.is_final === true);
        if (text && m.is_final) lastFinal = text;
        // A 300 ms pause (speech_final) ends the turn only after a finished sentence; mid-sentence pauses
        // ("more about my ... insurance term") wait for UtteranceEnd (1.5 s), which also covers noisy audio.
        // shortcut: relies on Deepgram's punctuation; upgrade to a turn-detection model if callers still get cut off.
        if (m.speech_final && endsSentence(lastFinal)) {
          lastFinal = "";
          events.onUtteranceEnd();
        }
      } else if (m.type === "UtteranceEnd") {
        lastFinal = "";
        events.onUtteranceEnd();
      }
    });
    return {
      send: (audio) => {
        if (ws.readyState === WebSocket.OPEN) ws.send(audio);
        else if (ws.readyState === WebSocket.CONNECTING) early.push(audio);
      },
      close: () => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "CloseStream" }));
        ws.close();
      },
    };
  }

  async *speak(text: string, signal: AbortSignal): AsyncGenerator<Uint8Array> {
    let res: Response;
    try {
      res = await fetch(`${SPEAK_URL}&model=${this.voice}`, {
        method: "POST",
        headers: { Authorization: `Token ${this.apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
        signal,
      });
    } catch (e) {
      if (signal.aborted) return;
      throw e;
    }
    if (!res.ok || !res.body) throw new Error(`Deepgram speak failed: HTTP ${res.status}`);
    // 16-bit samples: never split one across frames (the browser reads each frame as an Int16Array).
    let odd: Uint8Array | undefined;
    try {
      for await (const part of res.body) {
        if (signal.aborted) return;
        let chunk: Uint8Array = odd ? concat(odd, part) : part;
        odd = undefined;
        if (chunk.length % 2) {
          odd = chunk.slice(-1);
          chunk = chunk.subarray(0, -1);
        }
        if (chunk.length) yield chunk;
      }
    } catch (e) {
      if (signal.aborted) return;
      throw e;
    }
  }
}

/** Settled text that ends a sentence (Deepgram leaves the period off an unfinished one). */
export function endsSentence(text: string): boolean {
  return /[.?!]["')\]]*$/.test(text.trim());
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}
