import WebSocket from "ws";

export interface CartesiaSynthesisOptions {
  apiKey: string;
  modelId: string;   // e.g. "sonic-2"
  voiceId: string;   // Cartesia voice UUID
  speedRate?: number;
}

export class CartesiaTtsService {
  /**
   * Synthesizes text using Cartesia Sonic TTS via REST (full audio).
   * Returns a Buffer of raw mulaw 8kHz audio (matching Plivo's expected format).
   * Use this for pre-synthesis (welcome message caching) where latency doesn't matter.
   */
  async synthesize(text: string, options: CartesiaSynthesisOptions): Promise<Buffer> {
    const { apiKey, modelId, voiceId, speedRate } = options;

    if (!voiceId) {
      throw new Error("Cartesia voiceId is not configured on this agent.");
    }

    const body: Record<string, unknown> = {
      model_id: modelId || "sonic-2",
      transcript: text,
      voice: { mode: "id", id: voiceId },
      output_format: {
        container: "raw",
        encoding: "pcm_mulaw",
        sample_rate: 8000
      },
      language: "en"
    };

    if (typeof speedRate === "number" && speedRate !== 1) {
      body.speed = speedRate;
    }

    const doFetch = () =>
      fetch("https://api.cartesia.ai/tts/bytes", {
        method: "POST",
        headers: {
          "X-API-Key": apiKey,
          "Cartesia-Version": "2026-03-01",
          "Content-Type": "application/json"
        },
        body: JSON.stringify(body)
      });

    let response = await doFetch();

    // On free tier Cartesia caps concurrent requests at 2 and returns 429
    // {error_code:"concurrency_limited"}. By the time control returns here
    // a slot has usually freed; retry once before giving up. We deliberately
    // do not add a delay — the in-flight request that held the slot will
    // resolve in microseconds, and any added wait would push end-of-turn
    // latency for the candidate.
    if (response.status === 429) {
      response = await doFetch();
    }

    if (!response.ok) {
      const errBody = await response.text();
      throw new Error(`Cartesia TTS failed (${response.status}): ${errBody}`);
    }

    const arrayBuffer = await response.arrayBuffer();
    return Buffer.from(arrayBuffer);
  }

  /**
   * Synthesizes text using Cartesia Sonic TTS via WebSocket STREAMING.
   * Calls onChunk with each audio chunk as soon as it's ready — first chunk
   * typically arrives in ~100ms instead of waiting for the entire audio.
   *
   * Pass an AbortSignal to cancel an in-flight synthesis cleanly when the
   * candidate barges in. On abort, the Cartesia WebSocket is terminated
   * immediately and the returned promise rejects with an AbortError so the
   * caller can short-circuit playback.
   */
  async synthesizeStreaming(
    text: string,
    options: CartesiaSynthesisOptions,
    onChunk: (chunk: Buffer) => void,
    abortSignal?: AbortSignal
  ): Promise<Buffer> {
    const { apiKey, modelId, voiceId, speedRate } = options;

    if (!voiceId) {
      throw new Error("Cartesia voiceId is not configured on this agent.");
    }

    if (abortSignal?.aborted) {
      const err = new Error("Cartesia streaming aborted before start");
      (err as Error & { name: string }).name = "AbortError";
      throw err;
    }

    return new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let resolved = false;
      let firstMessageLogged = false;

      const params = new URLSearchParams({
        api_key: apiKey,
        cartesia_version: "2026-03-01"
      });

      const ws = new WebSocket(`wss://api.cartesia.ai/tts/websocket?${params.toString()}`);

      const timeout = setTimeout(() => {
        if (!resolved) {
          resolved = true;
          ws.terminate();
          reject(new Error("Cartesia streaming TTS timeout (10s)"));
        }
      }, 10_000);

      const onAbort = () => {
        if (resolved) return;
        resolved = true;
        clearTimeout(timeout);
        try {
          ws.terminate();
        } catch {
          // ignore
        }
        const err = new Error("Cartesia streaming aborted");
        (err as Error & { name: string }).name = "AbortError";
        reject(err);
      };

      if (abortSignal) {
        abortSignal.addEventListener("abort", onAbort, { once: true });
      }

      // Cartesia's WS streaming protocol requires:
      //   • a context_id so the server can track this synthesis context
      //   • continue: false to commit the input as final (otherwise the
      //     server waits for more text and closes the socket empty)
      // Without those, the WS upgrades, we send the request, and Cartesia
      // immediately closes the socket without producing any audio chunks —
      // which is exactly what we saw in production.
      const contextId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

      ws.on("open", () => {
        if (abortSignal?.aborted) {
          onAbort();
          return;
        }
        const request: Record<string, unknown> = {
          context_id: contextId,
          model_id: modelId || "sonic-2",
          transcript: text,
          voice: { mode: "id", id: voiceId },
          output_format: {
            container: "raw",
            encoding: "pcm_mulaw",
            sample_rate: 8000
          },
          language: "en",
          continue: false,
          add_timestamps: false
        };

        if (typeof speedRate === "number" && speedRate !== 1) {
          request.speed = speedRate;
        }

        ws.send(JSON.stringify(request));
      });

      ws.on("message", (data) => {
        if (abortSignal?.aborted) return;
        try {
          const msg = JSON.parse(data.toString()) as Record<string, unknown>;

          // First-message diagnostic — surfaces protocol drift if Cartesia
          // ever changes the streaming response shape.
          if (!firstMessageLogged) {
            firstMessageLogged = true;
            const preview = JSON.stringify(msg).slice(0, 200);
            console.log(`[Cartesia] First WS message: ${preview}`);
          }

          // Audio chunk. Cartesia's chunk payload field has historically
          // been `data` (base64 mulaw bytes). Guard against minor schema
          // variants by checking common alternates.
          const chunkData =
            (msg.type === "chunk" && (msg.data as string | undefined)) ||
            (msg.type === "audio" && (msg.audio as string | undefined)) ||
            undefined;
          if (chunkData) {
            const audioChunk = Buffer.from(chunkData, "base64");
            if (audioChunk.length > 0) {
              chunks.push(audioChunk);
              onChunk(audioChunk);
            }
          }

          if (msg.done === true || msg.type === "done") {
            clearTimeout(timeout);
            if (!resolved) {
              resolved = true;
              if (abortSignal) abortSignal.removeEventListener("abort", onAbort);
              ws.close();
              resolve(Buffer.concat(chunks));
            }
          }

          if (msg.type === "error") {
            clearTimeout(timeout);
            if (!resolved) {
              resolved = true;
              if (abortSignal) abortSignal.removeEventListener("abort", onAbort);
              ws.close();
              reject(new Error(`Cartesia streaming TTS error: ${JSON.stringify(msg)}`));
            }
          }
        } catch {
          // Binary audio frames (some Cartesia versions send raw mulaw bytes
          // directly instead of JSON-wrapped base64). Forward them as-is.
          if (Buffer.isBuffer(data) && data.length > 0) {
            chunks.push(data);
            onChunk(data);
          }
        }
      });

      ws.on("error", (err) => {
        clearTimeout(timeout);
        if (!resolved) {
          resolved = true;
          if (abortSignal) abortSignal.removeEventListener("abort", onAbort);
          reject(new Error(`Cartesia streaming WS error: ${err.message}`));
        }
      });

      ws.on("close", () => {
        clearTimeout(timeout);
        if (!resolved) {
          resolved = true;
          if (abortSignal) abortSignal.removeEventListener("abort", onAbort);
          resolve(Buffer.concat(chunks));
        }
      });
    });
  }
}
