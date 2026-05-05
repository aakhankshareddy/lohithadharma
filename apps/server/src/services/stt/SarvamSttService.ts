import WebSocket from "ws";
import type {
  TranscriptCallback,
  UtteranceEndCallback,
  SpeechStartedCallback
} from "./DeepgramService.js";

interface SarvamMessage {
  type?: string;
  data?: {
    request_id?: string;
    transcript?: string;
    event?: string;
    signal_type?: string;
    occured_at?: number;
    metrics?: {
      audio_duration?: number;
      processing_latency?: number;
    };
  };
  event?: string;
  error?: unknown;
}

// Mulaw decode table — maps 0..255 to signed 16-bit PCM
const MULAW_DECODE = new Int16Array(256);
(function buildTable() {
  for (let i = 0; i < 256; i++) {
    let mu = ~i & 0xff;
    const sign = mu & 0x80 ? -1 : 1;
    mu &= 0x7f;
    const exponent = (mu >> 4) & 0x07;
    const mantissa = mu & 0x0f;
    let sample = ((mantissa << 1) + 33) << (exponent + 2);
    sample -= 0x84;
    MULAW_DECODE[i] = sign * sample;
  }
})();

/**
 * Convert mulaw 8kHz (from Plivo) → PCM s16le 8kHz (for Sarvam).
 * Sarvam supports 8kHz natively as a connection parameter, so we don't
 * need to upsample — just decode mulaw bytes to 16-bit PCM samples.
 */
function mulawToPcm16(mulaw: Buffer): Buffer {
  const numSamples = mulaw.length;
  const pcm = Buffer.alloc(numSamples * 2);
  for (let i = 0; i < numSamples; i++) {
    pcm.writeInt16LE(MULAW_DECODE[mulaw[i]], i * 2);
  }
  return pcm;
}

/**
 * Detects Sarvam's speech-start VAD signal. The actual on-wire shape is:
 *   {"type":"events","data":{"signal_type":"START_SPEECH","occured_at":...}}
 * Heuristic fallbacks are kept in case Sarvam adds variants later.
 */
function isSpeechStartedEvent(msg: SarvamMessage): boolean {
  if (msg.type === "events") {
    const sig = (msg.data?.signal_type ?? "").toUpperCase();
    if (sig === "START_SPEECH") return true;
  }
  const t = (msg.type ?? "").toLowerCase();
  const e = (msg.event ?? msg.data?.event ?? "").toLowerCase();
  if (t.includes("speech_started") || t.includes("speechstart")) return true;
  if (e.includes("speech_started") || e.includes("speechstart")) return true;
  return false;
}

/** Detects Sarvam's end-of-speech VAD signal — recognized so we can drop it
 *  silently instead of treating it as an unknown message. */
function isSpeechEndedEvent(msg: SarvamMessage): boolean {
  if (msg.type !== "events") return false;
  return (msg.data?.signal_type ?? "").toUpperCase() === "END_SPEECH";
}

export class SarvamSttService {
  /**
   * Opens a Sarvam streaming STT WebSocket session.
   * Accepts raw mulaw 8kHz audio from Plivo, converts to PCM s16le 8kHz for Sarvam.
   * Sarvam emits one transcript per utterance (its own VAD detects end-of-speech),
   * so each transcript is treated as final and triggers onUtteranceEnd.
   *
   * With `vad_signals=true` enabled, Sarvam also emits speech-start events
   * during user speech. We use these to drive barge-in (the only signal we
   * have, since Sarvam doesn't emit interim transcripts).
   *
   * `high_vad_sensitivity=true` makes Sarvam's VAD react faster on both
   * ends of an utterance — speech-start fires sooner (better barge-in),
   * and end-of-speech is detected sooner (lower turn latency).
   */
  startStreamingSession(
    apiKey: string,
    model: string, // "saaras:v3" (default) or "saarika:v2.5"
    languageCode: string, // e.g. "en-IN", "hi-IN", or "unknown"
    onTranscript: TranscriptCallback,
    onError?: (err: Error) => void,
    onClose?: () => void,
    onUtteranceEnd?: UtteranceEndCallback,
    onSpeechStarted?: SpeechStartedCallback
  ): WebSocket {
    // We deliberately do NOT enable `high_vad_sensitivity` here. In testing
    // it makes Sarvam end utterances mid-sentence ("I'm working that next." →
    // ["I'm working that next.", "Next"]), causing the bridge to fire LLM
    // calls on incomplete input. Sarvam's default VAD holds utterances
    // together better and still ends them quickly enough.
    const params = new URLSearchParams({
      "language-code": languageCode || "en-IN",
      model: model || "saaras:v3",
      mode: "transcribe",
      sample_rate: "8000",
      input_audio_codec: "pcm_s16le",
      vad_signals: "true"
    });

    const url = `wss://api.sarvam.ai/speech-to-text/ws?${params.toString()}`;
    console.log(
      `[Sarvam] Connecting: ${url} ` +
      `(key starts with: ${apiKey.slice(0, 8)}..., language=${languageCode}, model=${model})`
    );

    const ws = new WebSocket(url, {
      headers: { "Api-Subscription-Key": apiKey }
    });

    ws.on("unexpected-response", (_request, response) => {
      let body = "";
      response.on("data", (chunk) => {
        body += chunk.toString();
      });
      response.on("end", () => {
        const details = body.trim() || response.statusMessage || "Unknown Sarvam error";
        console.error(`[Sarvam] Unexpected response ${response.statusCode}: ${details}`);
      });
    });

    ws.on("open", () => {
      console.log("[Sarvam] WebSocket connected");
    });

    ws.on("message", (data) => {
      try {
        const msg = JSON.parse(data.toString()) as SarvamMessage;

        if (msg.type === "error" || msg.error) {
          console.error("[Sarvam] Server error:", data.toString());
          return;
        }

        // VAD speech-start event — drives barge-in and continuation grace.
        if (isSpeechStartedEvent(msg)) {
          onSpeechStarted?.();
          return;
        }

        // VAD speech-end event — informational only; transcript arrival
        // already drives turn-end logic. Drop silently.
        if (isSpeechEndedEvent(msg)) return;

        if (msg.type === "data" && msg.data?.transcript) {
          const transcript = msg.data.transcript.trim();
          if (transcript) {
            // Sarvam emits per-utterance transcripts after its own VAD detects
            // end-of-speech. Treat each as both isFinal and speechFinal, then
            // fire onUtteranceEnd so the bridge processes the turn immediately.
            onTranscript(transcript, true, true);
            onUtteranceEnd?.();
          }
        }
      } catch {
        // ignore parse errors (binary frames, keepalives, etc.)
      }
    });

    ws.on("error", (err) => {
      console.error("[Sarvam] WebSocket error:", err.message);
      onError?.(err);
    });

    ws.on("close", () => {
      console.log("[Sarvam] WebSocket closed");
      onClose?.();
    });

    return ws;
  }

  /**
   * Send audio to Sarvam STT.
   * Input: raw mulaw 8kHz chunk (from Plivo).
   * Converts to PCM s16le 8kHz, base64-encodes, and sends as a JSON audio message.
   */
  sendAudio(ws: WebSocket, mulawChunk: Buffer): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    const pcm = mulawToPcm16(mulawChunk);
    // Sarvam's audio.encoding is a strict enum that only accepts "audio/wav".
    // The actual wire format is set via the input_audio_codec connection
    // param (pcm_s16le), so the bytes here are raw PCM — the "audio/wav"
    // label is just what the validator wants to see.
    const message = {
      audio: {
        data: pcm.toString("base64"),
        sample_rate: "8000",
        encoding: "audio/wav"
      }
    };
    ws.send(JSON.stringify(message));
  }

  /**
   * Finalize and close the STT session.
   * Sarvam rejects flush messages without an `audio` field ("audio must not
   * be None"), and there's no documented standalone flush format that works,
   * so we just close the socket gracefully — Sarvam flushes any buffered
   * audio on its end automatically.
   */
  close(ws: WebSocket): void {
    if (ws.readyState === WebSocket.OPEN) {
      try {
        ws.close();
      } catch {
        // ignore
      }
      setTimeout(() => {
        if (ws.readyState !== WebSocket.CLOSED) {
          ws.terminate();
        }
      }, 1000);
    }
  }
}
