import WebSocket from "ws";

export interface CartesiaSynthesisOptions {
  apiKey: string;
  modelId: string;   // e.g. "sonic-2"
  voiceId: string;   // Cartesia voice UUID
  speedRate?: number;
}

/**
 * Translate the agent's `speedRate` (UI convention: 1.0 = normal, < 1.0 = slower,
 * > 1.0 = faster) into Cartesia Sonic's `speed` parameter.
 *
 * Cartesia Sonic models accept `speed` as a number in [-1.0, +1.0] where:
 *   -1.0 = slowest, 0.0 = normal, +1.0 = fastest.
 *
 * Without this translation, sending a UI value like 0.55 ("I want it slower")
 * is read by Cartesia as "55% toward fastest" → the voice sounds *faster*,
 * not slower, which is the bug operators kept hitting.
 *
 * Mapping: cartesiaSpeed = clamp(speedRate - 1, -1, +1).
 *   UI 1.00 → Cartesia 0.00 (normal)        — and we omit the field anyway
 *   UI 0.85 → Cartesia -0.15 (lightly slow)  — relaxed, very natural
 *   UI 0.70 → Cartesia -0.30 (medium slow)   — RECOMMENDED for screening calls
 *   UI 0.55 → Cartesia -0.45 (clearly slow)
 *   UI 0.50 → Cartesia -0.50 (slow, deliberate)
 *   UI 1.20 → Cartesia +0.20 (lightly fast)
 *   UI 1.50 → Cartesia +0.50 (fast)
 */
function mapToCartesiaSpeed(speedRate: number): number {
  return Math.max(-1, Math.min(1, speedRate - 1));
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
      body.speed = mapToCartesiaSpeed(speedRate);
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
      let sawDone = false;

      const params = new URLSearchParams({
        api_key: apiKey,
        cartesia_version: "2026-03-01"
      });

      // Connection-stage timing. If first-byte latency suddenly balloons in
      // production, these numbers tell us which stage is to blame:
      //   • wsOpenMs >> normal  → DNS or TLS handshake is slow (network egress)
      //   • firstChunkMs - wsOpenMs >> normal → Cartesia API itself is slow
      const connectStartedAt = Date.now();
      let wsOpenedAt = 0;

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
        wsOpenedAt = Date.now();
        const wsOpenMs = wsOpenedAt - connectStartedAt;
        if (wsOpenMs > 700) {
          console.warn(
            `[Cartesia] WS handshake SLOW: ${wsOpenMs}ms (DNS+TCP+TLS+upgrade). ` +
            `Healthy is <300ms. Likely network/DNS issue on this host.`
          );
        } else {
          console.log(`[Cartesia] WS handshake: ${wsOpenMs}ms`);
        }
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
          request.speed = mapToCartesiaSpeed(speedRate);
        }

        ws.send(JSON.stringify(request));
      });

      ws.on("message", (data) => {
        if (abortSignal?.aborted) return;
        try {
          const msg = JSON.parse(data.toString()) as Record<string, unknown>;

          // First-message diagnostic — surfaces protocol drift if Cartesia
          // ever changes the streaming response shape, AND tells us how long
          // Cartesia took to start producing audio AFTER the WS opened (this
          // is purely server-side; isolates Cartesia speed from network speed).
          if (!firstMessageLogged) {
            firstMessageLogged = true;
            const sinceOpenMs = wsOpenedAt > 0 ? Date.now() - wsOpenedAt : -1;
            const preview = JSON.stringify(msg).slice(0, 200);
            console.log(`[Cartesia] First WS message in ${sinceOpenMs}ms after open: ${preview}`);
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
            sawDone = true;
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
          // Premature close — Cartesia closed the WS without ever emitting a
          // `done` message. The bytes we have are partial and the sentence
          // playback will sound truncated to the candidate. Surface this so
          // the bridge can fall back to REST or at least log it visibly.
          if (!sawDone) {
            const totalBytes = chunks.reduce((n, c) => n + c.length, 0);
            console.warn(
              `[Cartesia] WS closed BEFORE 'done' — partial audio (${totalBytes}B, ${chunks.length} chunks). ` +
              `Sentence will be cut short; consider REST fallback.`
            );
            const err = new Error(`Cartesia streaming WS closed prematurely (no 'done', ${totalBytes}B partial)`);
            (err as Error & { name: string; partial: Buffer }).name = "CartesiaPrematureClose";
            (err as Error & { partial: Buffer }).partial = Buffer.concat(chunks);
            reject(err);
            return;
          }
          resolve(Buffer.concat(chunks));
        }
      });
    });
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// CartesiaTtsSession — long-lived WebSocket reused for every sentence in a
// single call.
//
// Why this exists: Cartesia's per-sentence `synthesizeStreaming` opens a fresh
// WebSocket each time, paying DNS + TCP + TLS handshake overhead on every
// sentence (200–500 ms healthy, up to 3+ s on networks doing TLS interception
// — the worst-case real-world scenario in production from India). Even on
// healthy networks, that handshake is dead weight on every reply.
//
// With a session, the WS opens once at the start of the call and stays open
// for its lifetime. Every sentence reuses the same socket and pays 0 ms of
// handshake. Cartesia's protocol natively supports this: each synthesis
// request carries a unique `context_id`, and the server tags every chunk it
// sends back with that context_id, so we can multiplex N parallel synthesis
// contexts on one connection.
//
// Resilience:
//   • If the WS closes unexpectedly (network blip, Cartesia restart), every
//     in-flight context is rejected with an error so the bridge can fall back
//     gracefully to a fresh connection on the next sentence.
//   • Pending synthesis is rejected on .close(), so call-end teardown doesn't
//     leak handlers.
//   • Aborted contexts mark themselves so late-arriving chunks are dropped
//     silently (no double-fire onChunk after abort).
// ─────────────────────────────────────────────────────────────────────────────

interface ContextHandlers {
  onChunk: (chunk: Buffer) => void;
  onDone: () => void;
  onError: (err: Error) => void;
  aborted: boolean;
}

export class CartesiaTtsSession {
  private ws: WebSocket | null = null;
  private opening: Promise<void> | null = null;
  private contexts = new Map<string, ContextHandlers>();
  private closed = false;
  private firstHandshakeMs = 0;

  constructor(private readonly apiKey: string) {}

  /**
   * Open the WS if not already open. Idempotent — concurrent callers share
   * the same in-flight open promise. Call this eagerly (right after the call
   * session begins) so the handshake overlaps with Plivo's connect time.
   */
  async ensureOpen(): Promise<void> {
    if (this.closed) throw new Error("CartesiaTtsSession is closed");
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return;
    if (this.opening) return this.opening;

    this.opening = new Promise<void>((resolve, reject) => {
      const params = new URLSearchParams({
        api_key: this.apiKey,
        cartesia_version: "2026-03-01"
      });
      const handshakeStart = Date.now();
      const ws = new WebSocket(`wss://api.cartesia.ai/tts/websocket?${params.toString()}`);

      const timeout = setTimeout(() => {
        try { ws.terminate(); } catch { /* ignore */ }
        this.opening = null;
        reject(new Error("Cartesia session WS open timeout (10s)"));
      }, 10_000);

      ws.on("open", () => {
        clearTimeout(timeout);
        this.firstHandshakeMs = Date.now() - handshakeStart;
        this.ws = ws;
        ws.on("message", (data) => this.onMessage(data));
        ws.on("error", (err) => this.onSocketError(err));
        ws.on("close", () => this.onSocketClose());
        if (this.firstHandshakeMs > 700) {
          console.warn(
            `[Cartesia] Session WS handshake SLOW: ${this.firstHandshakeMs}ms — but this is paid ONCE per call now (was once per sentence)`
          );
        } else {
          console.log(`[Cartesia] Session WS open in ${this.firstHandshakeMs}ms — will be reused for every sentence in this call`);
        }
        resolve();
      });

      ws.on("error", (err) => {
        clearTimeout(timeout);
        this.opening = null;
        reject(new Error(`Cartesia session WS error: ${err.message}`));
      });
    });

    try {
      await this.opening;
    } finally {
      this.opening = null;
    }
  }

  /**
   * Synthesize one sentence on this session's WS. Streams chunks to onChunk
   * and resolves with the concatenated audio when Cartesia signals done.
   */
  async synthesize(
    text: string,
    options: { modelId: string; voiceId: string; speedRate?: number },
    onChunk: (chunk: Buffer) => void,
    abortSignal?: AbortSignal
  ): Promise<Buffer> {
    if (!options.voiceId) {
      throw new Error("Cartesia voiceId is not configured on this agent.");
    }
    await this.ensureOpen();
    if (this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error("Cartesia session WS is not open");
    }
    if (abortSignal?.aborted) {
      const err = new Error("Cartesia synthesis aborted before start");
      (err as Error & { name: string }).name = "AbortError";
      throw err;
    }

    const contextId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    const collected: Buffer[] = [];

    return new Promise<Buffer>((resolve, reject) => {
      let settled = false;

      const ctx: ContextHandlers = {
        onChunk: (chunk) => {
          if (settled || ctx.aborted) return;
          collected.push(chunk);
          try { onChunk(chunk); } catch { /* swallow handler errors */ }
        },
        onDone: () => {
          if (settled) return;
          settled = true;
          this.contexts.delete(contextId);
          if (abortSignal) abortSignal.removeEventListener("abort", onAbort);
          resolve(Buffer.concat(collected));
        },
        onError: (err) => {
          if (settled) return;
          settled = true;
          this.contexts.delete(contextId);
          if (abortSignal) abortSignal.removeEventListener("abort", onAbort);
          reject(err);
        },
        aborted: false
      };

      const onAbort = () => {
        if (settled) return;
        ctx.aborted = true;
        settled = true;
        this.contexts.delete(contextId);
        const err = new Error("Cartesia synthesis aborted");
        (err as Error & { name: string }).name = "AbortError";
        reject(err);
      };

      this.contexts.set(contextId, ctx);
      if (abortSignal) abortSignal.addEventListener("abort", onAbort, { once: true });

      const request: Record<string, unknown> = {
        context_id: contextId,
        model_id: options.modelId || "sonic-2",
        transcript: text,
        voice: { mode: "id", id: options.voiceId },
        output_format: { container: "raw", encoding: "pcm_mulaw", sample_rate: 8000 },
        language: "en",
        continue: false,
        add_timestamps: false
      };
      if (typeof options.speedRate === "number" && options.speedRate !== 1) {
        request.speed = mapToCartesiaSpeed(options.speedRate);
      }

      try {
        this.ws!.send(JSON.stringify(request));
      } catch (err) {
        ctx.onError(err as Error);
      }
    });
  }

  /** Close the session, rejecting any in-flight synthesis. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const ctx of this.contexts.values()) {
      try { ctx.onError(new Error("Cartesia session closed")); } catch { /* ignore */ }
    }
    this.contexts.clear();
    if (this.ws) {
      try {
        if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
          this.ws.close();
        }
      } catch { /* ignore */ }
      this.ws = null;
    }
  }

  private onMessage(data: WebSocket.RawData): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(data.toString()) as Record<string, unknown>;
    } catch {
      // Cartesia in some configs emits raw binary frames. Without a context_id
      // we can't multiplex these, so the session falls back to dropping them.
      // (Production has been on JSON-wrapped chunks; if that ever changes,
      // we'd need a header-frame protocol or one context per WS.)
      return;
    }

    const ctxId = typeof msg.context_id === "string" ? msg.context_id : undefined;
    if (!ctxId) return;
    const ctx = this.contexts.get(ctxId);
    if (!ctx || ctx.aborted) return;

    if (msg.type === "error") {
      ctx.onError(new Error(`Cartesia error: ${JSON.stringify(msg).slice(0, 200)}`));
      return;
    }

    const chunkData =
      (msg.type === "chunk" && (msg.data as string | undefined)) ||
      (msg.type === "audio" && (msg.audio as string | undefined)) ||
      undefined;
    if (chunkData) {
      const audio = Buffer.from(chunkData, "base64");
      if (audio.length > 0) ctx.onChunk(audio);
    }

    if (msg.done === true || msg.type === "done") {
      ctx.onDone();
    }
  }

  private onSocketError(err: Error): void {
    console.error(`[Cartesia] Session WS error: ${err.message} (rejecting ${this.contexts.size} in-flight contexts)`);
    for (const ctx of this.contexts.values()) {
      try { ctx.onError(err); } catch { /* ignore */ }
    }
    this.contexts.clear();
  }

  private onSocketClose(): void {
    if (!this.closed && this.contexts.size > 0) {
      console.warn(`[Cartesia] Session WS closed with ${this.contexts.size} active contexts — rejecting them`);
      const err = new Error("Cartesia WS closed mid-synthesis");
      for (const ctx of this.contexts.values()) {
        try { ctx.onError(err); } catch { /* ignore */ }
      }
    }
    this.contexts.clear();
    this.ws = null;
    this.opening = null;
  }
}
