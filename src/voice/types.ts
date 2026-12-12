// Speech provider contract. SHARED CONTRACT — owned by the lead.
// Audio in:  16 kHz mono 16-bit little-endian PCM (linear16) from the browser mic.
// Audio out: 24 kHz mono 16-bit little-endian PCM (linear16) to the browser speaker.
export const MIC_SAMPLE_RATE = 16000;
export const SPEAKER_SAMPLE_RATE = 24000;

export interface ListenEvents {
  /** Partial (isFinal=false) or settled (isFinal=true) text for the current stretch of speech. */
  onTranscript(text: string, isFinal: boolean): void;
  /** The caller has stopped talking: settled text since the last call is one complete utterance. */
  onUtteranceEnd(): void;
  onError(error: unknown): void;
}

export interface ListenStream {
  send(audio: Uint8Array): void;
  close(): void;
}

/** Speech-to-text + text-to-speech. Vendor SDKs are imported only in src/voice/ adapters. */
export interface SpeechProvider {
  readonly name: string;
  listen(events: ListenEvents): ListenStream;
  /** Audio for one sentence, as it is generated. Stops (without throwing) when signal aborts. */
  speak(text: string, signal: AbortSignal): AsyncIterable<Uint8Array>;
}

/** Server -> browser control messages (JSON text frames). Audio goes as binary frames. */
export type ServerMessage =
  | { type: "caption"; role: "caller" | "agent"; text: string; final: boolean }
  | { type: "clear" } // caller barged in: drop queued audio now
  | { type: "ended" };
// Browser -> server: binary frames are mic audio; the only text frame is {"type":"hangup"}.
