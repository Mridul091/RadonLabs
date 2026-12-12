// Offline SpeechProvider for tests: tests play the caller via interim()/final()/endUtterance().
import type { ListenEvents, SpeechProvider } from "./types.js";

export class ScriptedSpeech implements SpeechProvider {
  readonly name = "scripted";
  /** Every text passed to speak(), in order. */
  readonly spoken: string[] = [];
  /** Mic audio received from the call. */
  readonly audioIn: Uint8Array[] = [];
  listenClosed = false;
  private events?: ListenEvents;

  /** Each spoken text is yielded as `chunks` pieces with `delayMs` between them (so tests can barge in mid-speech). */
  constructor(private readonly opts: { chunks?: number; delayMs?: number } = {}) {}

  listen(events: ListenEvents) {
    this.events = events;
    return {
      send: (audio: Uint8Array) => void this.audioIn.push(audio),
      close: () => void (this.listenClosed = true),
    };
  }

  interim(text: string): void {
    this.events?.onTranscript(text, false);
  }
  final(text: string): void {
    this.events?.onTranscript(text, true);
  }
  endUtterance(): void {
    this.events?.onUtteranceEnd();
  }
  fail(error: unknown): void {
    this.events?.onError(error);
  }

  async *speak(text: string, signal: AbortSignal): AsyncGenerator<Uint8Array> {
    this.spoken.push(text);
    const bytes = new TextEncoder().encode(text);
    const size = Math.max(1, Math.ceil(bytes.length / Math.max(1, this.opts.chunks ?? 1)));
    for (let i = 0; i < bytes.length; i += size) {
      if (signal.aborted) return;
      yield bytes.slice(i, i + size);
      if (this.opts.delayMs) await new Promise((r) => setTimeout(r, this.opts.delayMs));
    }
  }
}
