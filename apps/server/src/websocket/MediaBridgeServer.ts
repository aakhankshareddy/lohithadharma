import type { Server } from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import { CallSessionStore } from "./CallSessionStore.js";
import { DeepgramService } from "../services/stt/DeepgramService.js";
import { CartesiaSttService } from "../services/stt/CartesiaSttService.js";
import { SarvamSttService } from "../services/stt/SarvamSttService.js";
import { OpenAIService } from "../services/llm/OpenAIService.js";
import { GroqService } from "../services/llm/GroqService.js";
import { CerebrasService } from "../services/llm/CerebrasService.js";
import { GeminiService } from "../services/llm/GeminiService.js";
import { ElevenLabsService } from "../services/tts/ElevenLabsService.js";
import { CartesiaTtsService, CartesiaTtsSession } from "../services/tts/CartesiaTtsService.js";
import { SarvamTtsService } from "../services/tts/SarvamTtsService.js";
import { GeminiLiveService } from "../services/gemini/GeminiLiveService.js";
import { AnalyticsService } from "../services/analytics/AnalyticsService.js";
import { prisma } from "../db/prisma.js";
import type { ConversationMessage } from "../services/llm/OpenAIService.js";
import {
  resolveLlmCredential,
  resolveSttCredential,
  resolveTtsCredential,
  resolveGeminiCredential,
  type ResolvedCredential
} from "../services/credentials/CredentialResolver.js";

// Real-time voice screening pipeline.
// Load-bearing invariants:
//   - Every candidate utterance goes through the LLM (no canned replies except call-control).
//   - TTS is streamed chunk-by-chunk to Plivo; barge-in aborts LLM + TTS + clears Plivo audio.
//   - Sarvam VAD waits ~500ms; bridge adds 100-450ms grace before firing the LLM turn.

const BRIDGE_VERBOSE = process.env.MEDIABRIDGE_VERBOSE !== "0";
const log: (...args: unknown[]) => void = BRIDGE_VERBOSE
  ? console.log.bind(console)
  : () => {};

const convo = (...args: unknown[]) => console.log(...args);

const sessionStore = new CallSessionStore();
const deepgramService = new DeepgramService();
const cartesiaSttService = new CartesiaSttService();
const sarvamSttService = new SarvamSttService();
const openaiService = new OpenAIService();
const groqService = new GroqService();
const cerebrasService = new CerebrasService();
const geminiLlmService = new GeminiService();
const elevenLabsService = new ElevenLabsService();
const cartesiaTtsService = new CartesiaTtsService();
const sarvamTtsService = new SarvamTtsService();
const analyticsService = new AnalyticsService();

const welcomeAudioCache = new Map<string, Buffer>();
const WELCOME_CACHE_MAX_ENTRIES = 128;

function welcomeCacheKey(
  text: string,
  ttsProvider: string,
  ttsModel: string,
  voiceId: string,
  speedRate: number
): string {
  return [
    ttsProvider,
    ttsModel,
    voiceId,
    Math.round(speedRate * 100) / 100,
    text.trim()
  ].join("|");
}

interface PlivoMediaMessage {
  event: string;
  sequenceNumber?: string;
  streamSid?: string;
  start?: {
    streamSid: string;
    callSid: string;
    tracks: string[];
    mediaFormat: { encoding: string; sampleRate: number; channels: number };
  };
  media?: {
    track: string;
    chunk: string;
    timestamp: string;
    payload: string; // base64-encoded mulaw audio
  };
  stop?: {
    streamSid: string;
    callSid: string;
  };
}

interface AgentConfig {
  id: string;
  organizationId: string;
  name: string;
  language: string;
  conversationEngine: string;
  geminiModel: string;
  geminiVoice: string;
  systemPrompt: string;
  welcomeMessage: string;
  finalMessage: string | null;
  llmProvider: string;
  llmModel: string;
  llmTemperature: number;
  llmMaxTokens: number;
  llmCredentialId: string | null;
  sttProvider: string;
  sttModel: string;
  sttCredentialId: string | null;
  ttsProvider: string;
  ttsModel: string;
  ttsVoiceId: string | null;
  ttsCredentialId: string | null;
  geminiCredentialId: string | null;
  ttsStability: number;
  ttsSimilarityBoost: number;
  ttsStyleExaggeration: number;
  ttsSpeedRate: number;
  ttsSampleRate: number;
  keywords: string | null;
  hangupOnSilence: boolean;
  hangupOnSilenceSeconds: number;
  callTimeoutSeconds: number;
  summarizationEnabled: boolean;
  extractionEnabled: boolean;
  extractionPrompt: string | null;
  preciseTranscript: boolean;
  interruptAfterWords: number;
  responseRate: string;
  endpointingMs: number;
  linearDelayMs: number;
  userOnlineDetection: boolean;
}

interface ResolvedCredentials {
  llm: ResolvedCredential;
  llmProvider: "openai" | "groq" | "cerebras" | "gemini";
  stt: ResolvedCredential;
  tts: ResolvedCredential;
  gemini: ResolvedCredential;
}

async function resolveCredentialsForAgent(agent: AgentConfig): Promise<ResolvedCredentials> {
  const llmProvider: "openai" | "groq" | "cerebras" | "gemini" =
    agent.llmProvider === "groq"
      ? "groq"
      : agent.llmProvider === "cerebras"
        ? "cerebras"
        : agent.llmProvider === "gemini"
          ? "gemini"
          : "openai";
  const [llm, stt, tts, gemini] = await Promise.all([
    resolveLlmCredential(agent.organizationId, llmProvider, agent.llmCredentialId),
    resolveSttCredential(agent.organizationId, agent.sttProvider, agent.sttCredentialId),
    resolveTtsCredential(agent.organizationId, agent.ttsProvider, agent.ttsCredentialId),
    resolveGeminiCredential(agent.organizationId, agent.geminiCredentialId)
  ]);
  return { llm, llmProvider, stt, tts, gemini };
}

// Synthesize the welcome audio while the candidate's phone is ringing so the
// media-WS open path is a cache hit (saves ~3-4s of Cartesia TLS+synthesis).
export async function prewarmWelcomeAudio(agentId: string): Promise<void> {
  const t0 = Date.now();
  try {
    const agentRow = await prisma.agent.findUnique({ where: { id: agentId } });
    if (!agentRow) return;
    const agent = agentRow as unknown as AgentConfig;

    const text = (agent.welcomeMessage ?? "").trim();
    if (!text) return;
    if (agent.ttsProvider !== "cartesia") return;

    const creds = await resolveCredentialsForAgent(agent);
    const voiceId = agent.ttsVoiceId ?? creds.tts.defaultVoiceId ?? "";
    if (!voiceId || !creds.tts.apiKey) return;

    const cacheKey = welcomeCacheKey(
      text,
      agent.ttsProvider,
      agent.ttsModel,
      voiceId,
      agent.ttsSpeedRate ?? 1
    );
    if (welcomeAudioCache.has(cacheKey)) {
      console.log(`[prewarm] Welcome already cached for "${agent.name}" — skipping`);
      return;
    }

    console.log(`[prewarm] Rendering welcome for "${agent.name}" while phone is ringing…`);
    const audio = await cartesiaTtsService.synthesize(text, {
      apiKey: creds.tts.apiKey,
      modelId: agent.ttsModel,
      voiceId,
      speedRate: agent.ttsSpeedRate ?? 1
    });

    if (!audio || audio.length < 4_000) {
      console.warn(`[prewarm] Welcome render returned ${audio?.length ?? 0}B — not caching (likely error)`);
      return;
    }

    if (welcomeAudioCache.size >= WELCOME_CACHE_MAX_ENTRIES) {
      const oldest = welcomeAudioCache.keys().next().value;
      if (oldest) welcomeAudioCache.delete(oldest);
    }
    welcomeAudioCache.set(cacheKey, audio);
    console.log(
      `[prewarm] Welcome cached (${audio.length}B) for "${agent.name}" in ${Date.now() - t0}ms — ` +
      `next call will play instantly (${welcomeAudioCache.size}/${WELCOME_CACHE_MAX_ENTRIES} entries)`
    );
  } catch (err) {
    console.warn(`[prewarm] Welcome pre-render failed (will fall back to live stream): ${(err as Error).message}`);
  }
}

export function createMediaBridgeServer(server: Server) {
  const wss = new WebSocketServer({ noServer: true });

  server.on("upgrade", (request, socket, head) => {
    if (!request.url?.startsWith("/ws/media/")) {
      socket.destroy();
      return;
    }

    wss.handleUpgrade(request, socket, head, (ws) => {
      const callId = request.url!.split("/ws/media/")[1]?.split("?")[0] ?? "unknown";
      void handleCallSession(ws, callId);
    });
  });

  return wss;
}

// ============================================================================
// Pipeline call session
// ============================================================================
async function handleCallSession(ws: WebSocket, callId: string): Promise<void> {
  const call = await prisma.call.findUnique({
    where: { id: callId },
    include: { agent: true }
  });

  if (!call?.agent) {
    console.error(`[MediaBridge] Call ${callId} not found or has no agent. Closing.`);
    ws.close(1008, "Call not found");
    return;
  }

  const agent: AgentConfig = call.agent as unknown as AgentConfig;
  sessionStore.create(callId, agent.id);

  await prisma.call.update({
    where: { id: callId },
    data: { status: "in-progress", answeredAt: new Date() }
  });

  const creds = await resolveCredentialsForAgent(agent);
  log(
    `[MediaBridge] Session started call=${callId} agent="${agent.name}" engine=${agent.conversationEngine} ` +
    `llm=${creds.llmProvider}/${agent.llmModel} stt=${agent.sttProvider}/${agent.sttModel} ` +
    `tts=${agent.ttsProvider}/${agent.ttsModel} ` +
    `creds: llm=${creds.llm.source} stt=${creds.stt.source} tts=${creds.tts.source}`
  );

  if (agent.ttsSpeedRate < 0.6 || agent.ttsSpeedRate > 1.4) {
    console.warn(
      `[MediaBridge] CONFIG NOTE: ttsSpeedRate=${agent.ttsSpeedRate}. ` +
      `(1.0=normal, 0.7=medium-slow, 0.5=very slow, 1.3=fast). ` +
      `Cartesia internally clamps the equivalent slider to [-1, +1].`
    );
  }
  if (creds.llmProvider === "groq" && /70b/i.test(agent.llmModel)) {
    console.warn(
      `[MediaBridge] CONFIG NOTE: Using Groq ${agent.llmModel} — high quality but ~3x slower first-token than ` +
      `llama-3.1-8b-instant. Switch in the agent's LLM config if response latency is the priority.`
    );
  }

  if (agent.conversationEngine === "gemini-live") {
    handleGeminiSession(ws, callId, agent, creds);
    return;
  }

  type Phase = "connecting" | "speaking" | "listening" | "thinking" | "interrupted" | "ending";

  type ActiveResponse = {
    aborted: boolean;
    llmAbort: AbortController;
    ttsAbort: AbortController;
    // 0 = candidate has heard zero bytes of agent audio yet. Any "barge-in"
    // detected before this is non-zero is phantom (VAD jitter / handsfree echo)
    // and must not abort the in-flight TTS.
    firstAudioSentAt: number;
    endAfterReply: boolean;
  };

  const conversationHistory: ConversationMessage[] = [];
  let sequenceNumber = 0;
  let phase: Phase = "connecting";
  let pendingUtterance = "";
  let utteranceTimer: ReturnType<typeof setTimeout> | null = null;
  let silenceTimer: ReturnType<typeof setTimeout> | null = null;
  let callTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
  let checkInTimer: ReturnType<typeof setTimeout> | null = null;
  let sttWs: WebSocket | null = null;
  let isClosed = false;
  let isTerminating = false;
  let streamSid = "";
  let welcomeSent = false;
  let welcomeStreaming = false;
  let welcomeFinishedAt = 0;
  let checkInFired = false;
  let activeResponse: ActiveResponse | null = null;
  let speechStartedAt = 0;
  let lastSpeechEndedAt = 0;
  let lastTranscriptNormalized = "";
  let lastTranscriptAt = 0;
  let interruptionCount = 0;
  let plivoMediaEventsReceived = 0;
  let sttBytesForwarded = 0;
  let firstMediaAt = 0;
  let lastMediaAt = 0;
  const POST_WELCOME_CHECKIN_MS = 6000;

  const recentAgentSpeech: Array<{ normalized: string; at: number }> = [];

  const PLAYBACK_TAIL_MS = 120;
  // Welcome on speakerphone can echo back through the candidate's mic for over
  // a second; shorter guards let phantom transcripts through.
  const POST_SPEECH_ECHO_GUARD_MS = 1500;
  const DUPLICATE_STT_WINDOW_MS = 800;
  const ECHO_GUARD_WINDOW_MS = 1500;
  const INTERRUPT_LOCKOUT_MS = 180;
  const FAST_RESPONSE_TARGET_MS = 1800;
  const END_CALL_SENTINEL = "<<END_CALL>>";

  function sarvamLangCode(lang: string): string {
    switch ((lang ?? "").toLowerCase()) {
      case "hindi":    return "hi-IN";
      case "tamil":    return "ta-IN";
      case "telugu":   return "te-IN";
      case "kannada":  return "kn-IN";
      case "malayalam":return "ml-IN";
      case "marathi":  return "mr-IN";
      case "gujarati": return "gu-IN";
      case "bengali":  return "bn-IN";
      case "punjabi":  return "pa-IN";
      case "odia":     return "od-IN";
      default:         return "en-IN";
    }
  }

  function normalize(text: string): string {
    return text
      .trim()
      .toLowerCase()
      .replace(/[.,!?"'`()\[\]{}:;-]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  function countWords(text: string): number {
    const n = normalize(text);
    return n ? n.split(/\s+/).filter(Boolean).length : 0;
  }

  function rememberAgentSpeech(text: string): void {
    const n = normalize(text);
    if (!n) return;
    recentAgentSpeech.push({ normalized: n, at: Date.now() });
    while (recentAgentSpeech.length > 0 && Date.now() - recentAgentSpeech[0]!.at > 10_000) {
      recentAgentSpeech.shift();
    }
  }

  function isLikelyAgentEcho(text: string): boolean {
    const n = normalize(text);
    if (!n) return false;
    const words = [...new Set(n.split(/\s+/).filter(Boolean))];
    if (words.length === 0) return false;
    const now = Date.now();
    return recentAgentSpeech.some((seg) => {
      if (now - seg.at > ECHO_GUARD_WINDOW_MS) return false;
      const segWords = new Set(seg.normalized.split(/\s+/).filter(Boolean));
      let common = 0;
      for (const w of words) if (segWords.has(w)) common++;
      if (words.length <= 2) return common === words.length;
      return common >= 2 && common / words.length >= 0.75;
    });
  }

  function sanitize(text: string): string {
    return text.replace(/\s+/g, " ").trim();
  }

  // Mechanical STT noise: a single word repeated >=5x consecutively is a known
  // STT decoder loop (Sarvam saaras has been observed emitting "amount amount
  // amount…" 100+ times on background noise). Pure noise filter, not content.
  function isStuckRepetitionLoop(text: string): boolean {
    const words = text.toLowerCase().trim().split(/\s+/).filter(Boolean);
    if (words.length < 6) return false;
    let runWord = "";
    let runLen = 0;
    let maxRun = 0;
    for (const w of words) {
      if (w === runWord) { runLen++; } else { runWord = w; runLen = 1; }
      if (runLen > maxRun) maxRun = runLen;
    }
    return maxRun >= 5;
  }

  // Mechanical: a single STT fragment longer than this is overwhelmingly a
  // hallucination (real candidate utterances arrive as sub-30-word chunks).
  const RAW_TRANSCRIPT_MAX_WORDS = 60;

  function stripEndCallSentinel(text: string): { spoken: string; endRequested: boolean } {
    if (!text.includes(END_CALL_SENTINEL)) {
      return { spoken: text, endRequested: false };
    }
    const cleaned = text.split(END_CALL_SENTINEL).join(" ").replace(/\s+/g, " ").trim();
    return { spoken: cleaned, endRequested: true };
  }

  function resetSilenceTimer(): void {
    if (!agent.hangupOnSilence) return;
    if (silenceTimer) clearTimeout(silenceTimer);
    silenceTimer = setTimeout(() => {
      if (!isClosed) void endCall("silence-timeout");
    }, agent.hangupOnSilenceSeconds * 1000);
  }

  function sendAudioChunkToPlivo(chunk: Buffer): void {
    if (isClosed || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({
      event: "playAudio",
      media: {
        contentType: "audio/x-mulaw",
        sampleRate: 8000,
        payload: chunk.toString("base64")
      }
    }));
  }

  function clearPlivoAudio(): void {
    if (isClosed || ws.readyState !== WebSocket.OPEN || !streamSid) return;
    ws.send(JSON.stringify({ event: "clearAudio", streamId: streamSid }));
  }

  async function streamSentenceToPlivo(
    text: string,
    abortSignal: AbortSignal,
    onFirstChunk?: () => void,
    collectChunks?: Buffer[]
  ): Promise<{ status: "completed" | "interrupted"; bytesSent: number; firstChunkAt: number }> {
    let firstChunkAt = 0;
    let totalBytes = 0;

    if (!text.trim() || isClosed) {
      return { status: "completed", bytesSent: 0, firstChunkAt: 0 };
    }
    if (!creds.tts.apiKey) {
      console.error(`[MediaBridge] TTS credential missing for ${agent.ttsProvider}`);
      return { status: "completed", bytesSent: 0, firstChunkAt: 0 };
    }
    const voiceId = agent.ttsVoiceId ?? creds.tts.defaultVoiceId ?? "";
    if (!voiceId) {
      console.error(`[MediaBridge] TTS voiceId not configured`);
      return { status: "completed", bytesSent: 0, firstChunkAt: 0 };
    }

    const ttsStartAt = Date.now();
    const onChunk = (chunk: Buffer) => {
      if (abortSignal.aborted || isClosed) return;
      if (firstChunkAt === 0) {
        firstChunkAt = Date.now();
        log(`[MediaBridge] First TTS chunk → Plivo (+${chunk.length}B)`);
        convo(`[TTS] First chunk from ${agent.ttsProvider} in ${firstChunkAt - ttsStartAt}ms (+${chunk.length}B)`);
        if (onFirstChunk) {
          try { onFirstChunk(); } catch { /* ignore */ }
        }
      }
      totalBytes += chunk.length;
      if (collectChunks) collectChunks.push(chunk);
      sendAudioChunkToPlivo(chunk);
    };

    try {
      if (agent.ttsProvider === "cartesia") {
        log(`[MediaBridge] TTS stream start (cartesia): "${text.slice(0, 60)}${text.length > 60 ? "…" : ""}"`);
        if (cartesiaSession) {
          await cartesiaSession.synthesize(
            text,
            { modelId: agent.ttsModel, voiceId, speedRate: agent.ttsSpeedRate },
            onChunk,
            abortSignal
          );
        } else {
          await cartesiaTtsService.synthesizeStreaming(
            text,
            {
              apiKey: creds.tts.apiKey,
              modelId: agent.ttsModel,
              voiceId,
              speedRate: agent.ttsSpeedRate
            },
            onChunk,
            abortSignal
          );
        }
        if (totalBytes === 0 && !abortSignal.aborted && !isClosed) {
          console.warn(
            `[MediaBridge] Cartesia streaming returned 0 bytes — falling back to REST for "${text.slice(0, 40)}…"`
          );
          const audio = await cartesiaTtsService.synthesize(text, {
            apiKey: creds.tts.apiKey,
            modelId: agent.ttsModel,
            voiceId,
            speedRate: agent.ttsSpeedRate
          });
          if (audio && audio.length > 0 && !abortSignal.aborted) {
            // 32KB ≈ 4s of mulaw 8kHz — small enough that barge-in mid-playback
            // can still drop most pending audio via clearAudio.
            const CHUNK = 32_000;
            for (let i = 0; i < audio.length; i += CHUNK) {
              if (abortSignal.aborted) break;
              onChunk(audio.subarray(i, Math.min(i + CHUNK, audio.length)));
            }
          }
        }
      } else if (agent.ttsProvider === "sarvam") {
        log(`[MediaBridge] TTS REST (sarvam): "${text.slice(0, 60)}${text.length > 60 ? "…" : ""}"`);
        const audio = await sarvamTtsService.synthesize(text, {
          apiKey: creds.tts.apiKey,
          modelId: agent.ttsModel,
          voiceId,
          speedRate: agent.ttsSpeedRate,
          sampleRate: agent.ttsSampleRate,
          language: sarvamLangCode(agent.language)
        });
        if (audio && !abortSignal.aborted) onChunk(audio);
      } else {
        log(`[MediaBridge] TTS REST (elevenlabs): "${text.slice(0, 60)}${text.length > 60 ? "…" : ""}"`);
        const audio = await elevenLabsService.synthesize(text, {
          voiceId,
          modelId: agent.ttsModel,
          apiKey: creds.tts.apiKey,
          stability: agent.ttsStability,
          similarityBoost: agent.ttsSimilarityBoost,
          styleExaggeration: agent.ttsStyleExaggeration,
          speedRate: agent.ttsSpeedRate
        });
        if (audio && !abortSignal.aborted) onChunk(audio);
      }
    } catch (err) {
      const e = err as Error & { name?: string };
      if (abortSignal.aborted || e?.name === "AbortError") {
        log(`[MediaBridge] TTS aborted mid-stream (${totalBytes}B forwarded)`);
        return { status: "interrupted", bytesSent: totalBytes, firstChunkAt };
      }
      if (e?.name === "CartesiaPrematureClose") {
        console.error(`[MediaBridge] Cartesia WS closed prematurely after ${totalBytes}B — sentence cut short: "${text.slice(0, 80)}"`);
        convo(`[TTS] PREMATURE CLOSE from cartesia after ${totalBytes}B — sentence cut short: "${text.slice(0, 80)}"`);
        return { status: "completed", bytesSent: totalBytes, firstChunkAt };
      }
      console.error("[MediaBridge] TTS stream error:", e?.message ?? String(err));
      convo(`[TTS] ERROR from ${agent.ttsProvider} after ${totalBytes}B: ${e?.message ?? String(err)}`);
      return { status: "completed", bytesSent: totalBytes, firstChunkAt };
    }

    if (abortSignal.aborted) {
      return { status: "interrupted", bytesSent: totalBytes, firstChunkAt };
    }

    // mulaw 8kHz = 8000 bytes/s; wait out remaining playback before yielding
    // so the next sentence doesn't overlap.
    if (totalBytes > 0 && firstChunkAt > 0) {
      const totalPlaybackMs = Math.ceil(totalBytes / 8) + PLAYBACK_TAIL_MS;
      const elapsed = Date.now() - firstChunkAt;
      const remaining = Math.max(0, totalPlaybackMs - elapsed);
      if (remaining > 0) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            abortSignal.removeEventListener("abort", onAbort);
            resolve();
          }, remaining);
          const onAbort = () => {
            clearTimeout(timer);
            resolve();
          };
          abortSignal.addEventListener("abort", onAbort, { once: true });
        });
      }
    }

    return {
      status: abortSignal.aborted ? "interrupted" : "completed",
      bytesSent: totalBytes,
      firstChunkAt
    };
  }

  async function speakSentenceLive(
    sentence: string,
    response: ActiveResponse
  ): Promise<"completed" | "interrupted"> {
    if (response.aborted || isClosed) return "interrupted";

    phase = "speaking";
    speechStartedAt = Date.now();
    response.firstAudioSentAt = 0;
    rememberAgentSpeech(sentence);

    const result = await streamSentenceToPlivo(
      sentence,
      response.ttsAbort.signal,
      () => { response.firstAudioSentAt = Date.now(); }
    );

    lastSpeechEndedAt = Date.now();
    const playbackMs = result.bytesSent > 0 ? Math.ceil(result.bytesSent / 8) : 0;
    if (result.status === "interrupted") {
      log(`[MediaBridge] Sentence interrupted → listening`);
      convo(`[TTS] Sentence INTERRUPTED after ${result.bytesSent}B (~${playbackMs}ms): "${sentence.slice(0, 80)}"`);
    } else {
      log(`[MediaBridge] Sentence done (${result.bytesSent}B) → listening`);
      convo(`[TTS] Sentence done ${result.bytesSent}B (~${playbackMs}ms playback): "${sentence.slice(0, 80)}"`);
    }
    if (!response.aborted) phase = "listening";
    return result.status;
  }

  async function streamWelcomeMessage(): Promise<void> {
    if (welcomeSent) return;
    welcomeSent = true;

    const text = agent.welcomeMessage.trim();
    if (!text) {
      log(`[MediaBridge] No welcome configured — bridging to LLM bootstrap`);
      void processUserUtterance(
        "The call has just started. Begin the conversation as instructed in your prompt."
      );
      return;
    }

    log(`[MediaBridge] Welcome: streaming live (no cache) — "${text.slice(0, 60)}${text.length > 60 ? "…" : ""}"`);
    convo(
      `\n┌─[AGENT WELCOME]──────────────────────────────────────────\n` +
      `│ "${text}"\n` +
      `│ tts=${agent.ttsProvider}/${agent.ttsModel} voice=${agent.ttsVoiceId ?? creds.tts.defaultVoiceId ?? "-"}\n` +
      `└──────────────────────────────────────────────────────────`
    );

    const ttsAbort = new AbortController();
    const llmAbort = new AbortController();
    const response: ActiveResponse = {
      aborted: false,
      llmAbort,
      ttsAbort,
      firstAudioSentAt: 0,
      endAfterReply: false
    };
    activeResponse = response;

    // Welcome is uninterruptible — Sarvam phantom VAD events and mistranscribed
    // echo (e.g. "Okay", "Bye") would otherwise cut the agent off mid-welcome.
    welcomeStreaming = true;
    phase = "speaking";
    speechStartedAt = Date.now();
    rememberAgentSpeech(text);

    const cacheVoiceId = agent.ttsVoiceId ?? creds.tts.defaultVoiceId ?? "";
    const cacheKey = welcomeCacheKey(
      text,
      agent.ttsProvider,
      agent.ttsModel,
      cacheVoiceId,
      agent.ttsSpeedRate ?? 1
    );
    const cached = welcomeAudioCache.get(cacheKey);

    let result;
    if (cached && cached.length > 4_000) {
      const sendStart = Date.now();
      log(`[MediaBridge] Welcome from cache (${cached.length}B) — instant dispatch (skipping Cartesia)`);
      convo(`[AGENT WELCOME] CACHE HIT (${cached.length}B) — dispatching to Plivo immediately`);

      response.firstAudioSentAt = Date.now();
      const CHUNK = 32_000;
      for (let off = 0; off < cached.length; off += CHUNK) {
        if (isClosed || ttsAbort.signal.aborted) break;
        sendAudioChunkToPlivo(cached.subarray(off, Math.min(off + CHUNK, cached.length)));
      }
      const dispatchMs = Date.now() - sendStart;
      const playbackMs = Math.ceil(cached.length / 8) + PLAYBACK_TAIL_MS;
      convo(`[TTS] Welcome dispatched in ${dispatchMs}ms; expected playback ${playbackMs}ms`);

      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, playbackMs);
        ttsAbort.signal.addEventListener("abort", () => { clearTimeout(t); resolve(); }, { once: true });
      });

      result = { status: "completed" as const, bytesSent: cached.length, firstChunkAt: response.firstAudioSentAt };
    } else {
      const collected: Buffer[] = [];
      try {
        result = await streamSentenceToPlivo(
          text,
          ttsAbort.signal,
          () => { response.firstAudioSentAt = Date.now(); },
          collected
        );
      } catch (err) {
        console.error("[MediaBridge] Welcome streaming error:", (err as Error).message);
        result = { status: "completed" as const, bytesSent: 0, firstChunkAt: 0 };
      }

      if (
        result.status === "completed" &&
        !ttsAbort.signal.aborted &&
        collected.length > 0
      ) {
        const fullAudio = Buffer.concat(collected);
        if (fullAudio.length > 4_000) {
          if (welcomeAudioCache.size >= WELCOME_CACHE_MAX_ENTRIES) {
            const oldest = welcomeAudioCache.keys().next().value;
            if (oldest) welcomeAudioCache.delete(oldest);
          }
          welcomeAudioCache.set(cacheKey, fullAudio);
          log(`[MediaBridge] Welcome cached (${fullAudio.length}B) — next call will be instant`);
          convo(`[AGENT WELCOME] CACHED for next call (${fullAudio.length}B, ${welcomeAudioCache.size}/${WELCOME_CACHE_MAX_ENTRIES} entries)`);
        }
      }
    }

    welcomeStreaming = false;
    lastSpeechEndedAt = Date.now();
    if (activeResponse === response) activeResponse = null;
    phase = "listening";

    if (result.status === "completed") {
      sequenceNumber++;
      const seq = sequenceNumber;
      prisma.callTurn.create({
        data: { callId, speaker: "assistant", sequence: seq, text }
      }).catch((err) => console.error("[MediaBridge] DB write error:", (err as Error).message));
      sessionStore.append(callId, `Agent: ${text}`);
      conversationHistory.push({ role: "assistant", content: text });
      welcomeFinishedAt = Date.now();
      log(`[MediaBridge] Welcome delivered (${result.bytesSent}B) — listening, check-in armed at ${POST_WELCOME_CHECKIN_MS}ms`);
      armCheckInTimer();
    } else {
      log(`[MediaBridge] Welcome interrupted by candidate`);
    }

    resetSilenceTimer();
  }

  async function processUserUtterance(transcript: string): Promise<void> {
    if (!transcript.trim() || isClosed || isTerminating) return;

    convo(
      `\n┌─[CANDIDATE]──────────────────────────────────────────────\n` +
      `│ "${transcript}"\n` +
      `│ historyTurns=${conversationHistory.length} pendingPhase=${phase}\n` +
      `└──────────────────────────────────────────────────────────`
    );

    const PENDING_MAX_WORDS = 40;
    const appendPending = (next: string): void => {
      const merged = pendingUtterance ? `${pendingUtterance} ${next}` : next;
      const words = merged.trim().split(/\s+/);
      pendingUtterance =
        words.length > PENDING_MAX_WORDS
          ? words.slice(-PENDING_MAX_WORDS).join(" ")
          : merged;
    };

    if (phase === "thinking" && activeResponse) {
      appendPending(transcript);
      log(`[MediaBridge] Buffered during thinking (no audio yet): "${transcript}"`);
      return;
    }
    if (phase === "speaking" && activeResponse) {
      if (activeResponse.firstAudioSentAt === 0) {
        appendPending(transcript);
        log(`[MediaBridge] Buffered before any agent audio reached candidate: "${transcript}"`);
        return;
      }
      log(`[MediaBridge] Real barge-in during speaking — aborting + merging: "${transcript}"`);
      appendPending(transcript);
      activeResponse.aborted = true;
      activeResponse.llmAbort.abort();
      activeResponse.ttsAbort.abort();
      clearPlivoAudio();
      phase = "interrupted";
      return;
    }

    phase = "thinking";
    if (silenceTimer) clearTimeout(silenceTimer);

    const utteranceReceivedAt = Date.now();
    const llmAbort = new AbortController();
    const ttsAbort = new AbortController();
    const response: ActiveResponse = {
      aborted: false,
      llmAbort,
      ttsAbort,
      firstAudioSentAt: 0,
      endAfterReply: false
    };
    activeResponse = response;

    let llmStallTimer: ReturnType<typeof setTimeout> | null = null;

    try {
      sequenceNumber++;
      prisma.callTurn.create({
        data: { callId, speaker: "user", sequence: sequenceNumber, text: transcript }
      }).catch((err) => console.error("[MediaBridge] DB write error:", (err as Error).message));
      sessionStore.append(callId, `Candidate: ${transcript}`);
      conversationHistory.push({ role: "user", content: transcript });

      if (!creds.llm.apiKey) {
        console.error(`[MediaBridge] LLM credential missing — cannot reply`);
        return;
      }

      // Last 4 turns (≈2 Q+A pairs) is enough context for the next reply —
      // phase detection lives in the system prompt, not in long history.
      // Halving this from 8 cuts ~40% of input tokens per turn and shaves
      // 150-300ms off Groq first-token latency.
      const HISTORY_WINDOW = 4;
      const llmHistory =
        conversationHistory.length > HISTORY_WINDOW
          ? conversationHistory.slice(-HISTORY_WINDOW)
          : conversationHistory;

      const llmService =
        creds.llmProvider === "groq"
          ? groqService
          : creds.llmProvider === "cerebras"
            ? cerebrasService
            : creds.llmProvider === "gemini"
              ? geminiLlmService
              : openaiService;

      log(`[MediaBridge] LLM stream start (${creds.llmProvider}/${agent.llmModel})`);
      convo(
        `[LLM] Stream start: provider=${creds.llmProvider} model=${agent.llmModel} ` +
        `temp=${agent.llmTemperature} maxTokens=${agent.llmMaxTokens} ` +
        `historyMsgs=${llmHistory.length}`
      );

      let playbackChain: Promise<void> = Promise.resolve();
      const spokenSentences: string[] = [];
      let endCallRequested = false;
      let firstSentenceQueued = false;
      let sawFirstToken = false;
      let firstAudioAtMs = 0;

      const onSentenceCallback = (rawSentence: string) => {
          if (response.aborted || isClosed) return;
          if (!sawFirstToken) {
            sawFirstToken = true;
            if (llmStallTimer) clearTimeout(llmStallTimer);
            llmStallTimer = null;
            log(`[MediaBridge] First LLM token in ${Date.now() - utteranceReceivedAt}ms`);
          }
          const sanitized = sanitize(rawSentence);
          if (!sanitized) return;

          const { spoken, endRequested } = stripEndCallSentinel(sanitized);
          if (endRequested && !endCallRequested) {
            endCallRequested = true;
            isTerminating = true;
            pendingUtterance = "";
            if (utteranceTimer) clearTimeout(utteranceTimer);
            log(`[MediaBridge] LLM emitted ${END_CALL_SENTINEL} — will end call after this reply plays`);
          }

          if (!spoken) return;
          const sentence = spoken;

          log(`[MediaBridge] LLM sentence: "${sentence}"`);
          convo(`[LLM] Sentence (+${Date.now() - utteranceReceivedAt}ms): "${sentence}"`);

          playbackChain = playbackChain.then(async () => {
            if (response.aborted || isClosed) return;
            if (!firstSentenceQueued) {
              firstSentenceQueued = true;
              const lat = Date.now() - utteranceReceivedAt;
              log(
                `[MediaBridge] First TTS dispatch +${lat}ms` +
                (lat <= FAST_RESPONSE_TARGET_MS ? " (within target)" : " (over target)")
              );
            }
            const result = await speakSentenceLive(sentence, response);
            if (firstAudioAtMs === 0 && response.firstAudioSentAt > 0) {
              firstAudioAtMs = response.firstAudioSentAt - utteranceReceivedAt;
              convo(`[TURN] First audio reached candidate in ${firstAudioAtMs}ms (perceived response latency)`);
            }
            if (result === "completed" && !response.aborted) {
              spokenSentences.push(sentence);
            }
          }).catch((err) => {
            const e = err as Error;
            if (!response.aborted) {
              console.error(`[MediaBridge] Playback chain error:`, e.message);
            }
          });
      };

      // Per-provider first-token deadlines. Calibrated from observed baselines:
      //   Groq Llama-8b ~300ms, Cerebras ~300ms, OpenAI gpt-4o-mini ~600ms,
      //   Gemini Flash-Lite ~1100-1700ms (its system-prompt ingest is slower).
      // The deadline must give headroom over baseline so a normal-but-slow turn
      // is not killed by the watchdog. Groq raised to 6000ms because India-to-US
      // network latency on some ISPs makes a single round trip 3-4s before any
      // tokens stream — 1500ms was killing every turn on these networks.
      const STALL_DEADLINE_BY_PROVIDER: Record<string, number> = {
        groq: 6000,
        cerebras: 1500,
        openai: 2500,
        gemini: 3500
      };
      const STALL_DEADLINE_MS =
        STALL_DEADLINE_BY_PROVIDER[creds.llmProvider] ?? 2000;
      const MAX_LLM_ATTEMPTS = 2;
      const effectiveMaxTokens = Math.max(120, agent.llmMaxTokens);

      let fullReply = "";
      for (let attempt = 1; attempt <= MAX_LLM_ATTEMPTS; attempt++) {
        if (response.aborted || isClosed || sawFirstToken) break;
        const innerAbort = new AbortController();
        const onOuterAbort = () => innerAbort.abort();
        response.llmAbort.signal.addEventListener("abort", onOuterAbort);
        let stallFired = false;
        if (llmStallTimer) clearTimeout(llmStallTimer);
        llmStallTimer = setTimeout(() => {
          if (sawFirstToken || response.aborted || isClosed) return;
          stallFired = true;
          const willRetry = attempt < MAX_LLM_ATTEMPTS;
          console.warn(
            `[MediaBridge] LLM stall #${attempt} (>${STALL_DEADLINE_MS}ms, ${creds.llmProvider}/${agent.llmModel}) — ` +
            (willRetry ? "retrying on fresh socket" : "giving up")
          );
          convo(`[LLM] STALL #${attempt} after ${STALL_DEADLINE_MS}ms — ${willRetry ? "retry" : "give up"}`);
          try { innerAbort.abort(); } catch { /* ignore */ }
        }, STALL_DEADLINE_MS);

        // On retry, trim history aggressively — smaller context = faster
        // first-token, which is exactly what we need to recover from a stall.
        const historyForAttempt =
          attempt === 1 ? llmHistory : llmHistory.slice(-4);

        try {
          fullReply = await llmService.streamNextTurn(
            agent.systemPrompt,
            historyForAttempt,
            agent.llmModel,
            agent.llmTemperature,
            effectiveMaxTokens,
            onSentenceCallback,
            creds.llm.apiKey,
            innerAbort.signal
          );
          if (llmStallTimer) clearTimeout(llmStallTimer);
          llmStallTimer = null;
          response.llmAbort.signal.removeEventListener("abort", onOuterAbort);
          break;
        } catch (err) {
          if (llmStallTimer) clearTimeout(llmStallTimer);
          llmStallTimer = null;
          response.llmAbort.signal.removeEventListener("abort", onOuterAbort);
          const e = err as Error & { name?: string };
          const isAbortErr =
            e?.name === "AbortError" || (e.message ?? "").toLowerCase().includes("abort");
          if (response.aborted) {
            log(`[MediaBridge] LLM aborted (barge-in)`);
            fullReply = "";
            break;
          }
          if (stallFired && attempt < MAX_LLM_ATTEMPTS) {
            continue;
          }
          if (isAbortErr) {
            fullReply = "";
            break;
          }
          console.error("[MediaBridge] LLM error:", e.message);
          fullReply = "";
          break;
        }
      }

      await playbackChain;

      const fallbackReply = response.aborted
        ? ""
        : stripEndCallSentinel(sanitize(fullReply.trim())).spoken;
      const assistantTurnText =
        spokenSentences.length > 0
          ? spokenSentences.join(" ").trim()
          : fallbackReply;

      if (assistantTurnText) {
        conversationHistory.push({ role: "assistant", content: assistantTurnText });
        sequenceNumber++;
        prisma.callTurn.create({
          data: { callId, speaker: "assistant", sequence: sequenceNumber, text: assistantTurnText }
        }).catch((err) => console.error("[MediaBridge] DB write error:", (err as Error).message));
        sessionStore.append(callId, `Agent: ${assistantTurnText}`);
        const totalMs = Date.now() - utteranceReceivedAt;
        const playbackMs = firstAudioAtMs > 0 ? totalMs - firstAudioAtMs : totalMs;
        convo(
          `\n┌─[AGENT]──────────────────────────────────────────────────\n` +
          `│ "${assistantTurnText}"\n` +
          `│ sentences=${spokenSentences.length} aborted=${response.aborted} endRequested=${endCallRequested}\n` +
          `│ perceivedResponse=${firstAudioAtMs > 0 ? firstAudioAtMs + "ms" : "n/a"} ` +
          `playback=${playbackMs}ms turnTotal=${totalMs}ms\n` +
          `└──────────────────────────────────────────────────────────`
        );
      } else if (response.aborted) {
        convo(`[AGENT] Reply aborted (barge-in) — nothing persisted`);
      } else {
        convo(`[AGENT] Empty reply from LLM (no spoken sentences, no fullReply)`);
      }

      if (!response.aborted) {
        resetSilenceTimer();
      }

      if (endCallRequested && !response.aborted) {
        log(`[MediaBridge] LLM requested end-of-call — hanging up in 1500ms`);
        setTimeout(() => { void endCall("completed"); }, 1500);
      }
    } catch (err) {
      const e = err as Error & { name?: string };
      const expectedAbort =
        response.aborted ||
        e?.name === "AbortError" ||
        (e.message ?? "").toLowerCase().includes("abort");
      if (!expectedAbort) {
        console.error("[MediaBridge] Turn processing error:", e.message);
      }
    } finally {
      if (llmStallTimer) clearTimeout(llmStallTimer);
      llmStallTimer = null;
      if (activeResponse === response) activeResponse = null;
      if (!isClosed) phase = "listening";

      if (pendingUtterance.trim() && !isClosed && !isTerminating && !utteranceTimer) {
        const merged = pendingUtterance.trim();
        pendingUtterance = "";
        log(`[MediaBridge] Processing merged barge-in continuation: "${merged}"`);
        await processUserUtterance(merged);
      }
    }
  }

  function bargeInCurrentResponse(reason: string): void {
    if (!activeResponse) return;
    interruptionCount++;
    log(`[MediaBridge] Barge-in detected: ${reason} → aborting LLM + TTS, clearing Plivo audio`);
    activeResponse.aborted = true;
    activeResponse.llmAbort.abort();
    activeResponse.ttsAbort.abort();
    log(`[MediaBridge] Old LLM aborted`);
    log(`[MediaBridge] Old TTS aborted`);
    clearPlivoAudio();
    phase = "interrupted";
  }

  function candidateCouldHearAgent(): boolean {
    if (!activeResponse) return false;
    if (phase !== "speaking") return false;
    return activeResponse.firstAudioSentAt > 0;
  }

  function getEndOfTurnGraceMs(text: string): number {
    const wc = countWords(text);
    // Wait long enough for natural mid-sentence pauses (0.5-1.5s) before
    // firing the LLM. Previous values (100-250ms) caused the agent to
    // interrupt candidates who paused briefly to think.
    if (wc <= 2) return 800;   // short utterance — wait longer to be sure
    if (wc <= 6) return 1000;  // medium utterance — generous pause budget
    return 1200;               // long utterance — they're clearly thinking
  }

  function getContinuationExtensionMs(text: string): number {
    const trimmed = text.trim();
    // Extension applied when candidate starts speaking again during the grace
    // window — bumped up so a 1-2s thinking pause is comfortably absorbed.
    if (/[.!?]$/.test(trimmed) || countWords(trimmed) >= 8) return 600;
    return 1000;
  }

  function handleTranscriptFragment(
    transcript: string,
    metadata: { isFinal?: boolean; speechFinal?: boolean } = {}
  ): void {
    void metadata;
    const text = transcript.trim();
    if (!text || isClosed) return;

    convo(
      `[STT] Fragment from ${agent.sttProvider}: "${text}" ` +
      `(phase=${phase}, welcomeStreaming=${welcomeStreaming}, ` +
      `isFinal=${metadata.isFinal ?? "-"}, speechFinal=${metadata.speechFinal ?? "-"})`
    );

    if (
      lastSpeechEndedAt > 0 &&
      Date.now() - lastSpeechEndedAt < POST_SPEECH_ECHO_GUARD_MS &&
      isLikelyAgentEcho(text)
    ) {
      log(`[MediaBridge] Post-speech echo dropped: "${text}"`);
      convo(`[STT] DROPPED (post-speech echo +${Date.now() - lastSpeechEndedAt}ms): "${text}"`);
      return;
    }

    if (text.length <= 1) {
      convo(`[STT] DROPPED (single-char noise): "${text}"`);
      return;
    }

    if (isStuckRepetitionLoop(text)) {
      convo(`[STT] DROPPED (stuck-repetition loop, STT decoder noise): "${text.slice(0, 80)}…"`);
      return;
    }

    const rawWordCount = text.trim().split(/\s+/).filter(Boolean).length;
    if (rawWordCount > RAW_TRANSCRIPT_MAX_WORDS) {
      convo(`[STT] DROPPED (raw fragment ${rawWordCount} words > ${RAW_TRANSCRIPT_MAX_WORDS}, hallucination): "${text.slice(0, 80)}…"`);
      return;
    }

    if (isTerminating) {
      log(`[MediaBridge] Ignoring fragment during termination: "${text}"`);
      return;
    }

    const n = normalize(text);
    const now = Date.now();

    if (n && n === lastTranscriptNormalized && now - lastTranscriptAt <= DUPLICATE_STT_WINDOW_MS) {
      log(`[MediaBridge] Duplicate STT fragment dropped: "${text}"`);
      return;
    }
    lastTranscriptNormalized = n;
    lastTranscriptAt = now;

    log(`[MediaBridge] STT final transcript: "${text}"`);
    cancelCheckInTimer();

    if (welcomeStreaming) {
      log(`[MediaBridge] Transcript during welcome — dropped (likely echo): "${text}"`);
      convo(`[STT] DROPPED (welcome streaming, treated as echo): "${text}"`);
      return;
    }

    if (isLikelyAgentEcho(text)) {
      log(`[MediaBridge] Agent echo — dropped: "${text}"`);
      convo(`[STT] DROPPED (agent echo, word-overlap match): "${text}"`);
      return;
    }

    // Agent thinking, or speaking but no audio has reached candidate yet:
    // buffer instead of aborting — barge-in must wait for real agent audio.
    if (phase === "thinking" || (phase === "speaking" && !candidateCouldHearAgent())) {
      pendingUtterance = pendingUtterance ? `${pendingUtterance} ${text}` : text;
      log(`[MediaBridge] Buffered (phase=${phase}, no audio out yet): "${pendingUtterance}"`);
      return;
    }

    if (phase === "speaking") {
      const elapsedSinceFirstAudio = activeResponse ? now - activeResponse.firstAudioSentAt : 0;
      if (elapsedSinceFirstAudio < INTERRUPT_LOCKOUT_MS) {
        log(`[MediaBridge] Within ${INTERRUPT_LOCKOUT_MS}ms of first audio — ignoring as echo`);
        return;
      }
      // Mechanical noise floor: single-word transcripts during agent speech
      // are overwhelmingly STT phantoms. Require ≥2 words to barge in.
      const wc = countWords(text);
      if (wc < 2) {
        log(`[MediaBridge] Sub-2-word transcript during speaking ("${text}") — phantom, not barging`);
        return;
      }
      bargeInCurrentResponse(`Candidate spoke (${wc} words) +${elapsedSinceFirstAudio}ms after first audio: "${text}"`);
      pendingUtterance = pendingUtterance ? `${pendingUtterance} ${text}` : text;
      if (utteranceTimer) clearTimeout(utteranceTimer);
      utteranceTimer = setTimeout(() => {
        if (!pendingUtterance.trim()) return;
        const full = pendingUtterance;
        pendingUtterance = "";
        log(`[MediaBridge] Post-barge-in utterance: "${full}"`);
        void processUserUtterance(full);
      }, getEndOfTurnGraceMs(text));
      return;
    }

    resetSilenceTimer();

    pendingUtterance = pendingUtterance ? `${pendingUtterance} ${text}` : text;
    log(`[MediaBridge] STT accumulated: "${pendingUtterance}"`);

    const graceMs = getEndOfTurnGraceMs(pendingUtterance);
    if (utteranceTimer) clearTimeout(utteranceTimer);
    utteranceTimer = setTimeout(() => {
      if (!pendingUtterance.trim()) return;
      const full = pendingUtterance;
      pendingUtterance = "";
      log(`[MediaBridge] End-of-turn (grace ${graceMs}ms): "${full}"`);
      void processUserUtterance(full);
    }, graceMs);
  }

  function handleUtteranceEnd(): void {
    if (isClosed || isTerminating) return;
    if (!pendingUtterance.trim() || utteranceTimer) return;
    const full = pendingUtterance;
    pendingUtterance = "";
    log(`[MediaBridge] Utterance-end (no pending timer): "${full}"`);
    void processUserUtterance(full);
  }

  function handleSpeechStarted(): void {
    if (isClosed || isTerminating) return;
    log(`[MediaBridge] STT speech started`);
    cancelCheckInTimer();

    if (welcomeStreaming) {
      log(`[MediaBridge] Speech-start during welcome — ignored (welcome is uninterruptible)`);
      return;
    }

    if (phase === "thinking") {
      log(`[MediaBridge] Speech-start during thinking — buffering (no abort)`);
      return;
    }

    // Optional fast VAD barge-in: trades 500-900ms of latency for one extra
    // false-positive risk window (Sarvam fires phantom START_SPEECH ~800-1300ms
    // after TTS begins, on speakerphone echo). Off by default.
    if (phase === "speaking") {
      if (process.env.MEDIABRIDGE_VAD_BARGE_IN === "1" && activeResponse) {
        const minMs = Number(process.env.MEDIABRIDGE_VAD_BARGE_MIN_MS ?? "1500");
        const elapsedFirstAudio = activeResponse.firstAudioSentAt > 0
          ? Date.now() - activeResponse.firstAudioSentAt
          : 0;
        const sinceLastAgentSpeech = lastSpeechEndedAt > 0
          ? Date.now() - lastSpeechEndedAt
          : Number.POSITIVE_INFINITY;
        if (elapsedFirstAudio > minMs && sinceLastAgentSpeech > 800) {
          log(`[MediaBridge] Fast VAD barge-in: speech-start +${elapsedFirstAudio}ms after first audio`);
          convo(`[STT] FAST BARGE-IN via VAD speech-start (+${elapsedFirstAudio}ms after first audio)`);
          bargeInCurrentResponse(`VAD speech-start +${elapsedFirstAudio}ms`);
          return;
        }
        log(`[MediaBridge] Speech-start ignored (elapsed=${elapsedFirstAudio}ms, sinceLastAgent=${Number.isFinite(sinceLastAgentSpeech) ? sinceLastAgentSpeech : "∞"}ms — within phantom window)`);
        return;
      }
      log(`[MediaBridge] Speech-start during speaking — informational only (waiting for transcript before barge-in)`);
      return;
    }

    if (utteranceTimer && pendingUtterance.trim()) {
      clearTimeout(utteranceTimer);
      const ext = getContinuationExtensionMs(pendingUtterance);
      log(`[MediaBridge] Speech-start during grace — extending by ${ext}ms (continuation)`);
      utteranceTimer = setTimeout(() => {
        if (!pendingUtterance.trim()) return;
        const full = pendingUtterance;
        pendingUtterance = "";
        log(`[MediaBridge] End-of-turn (continuation): "${full}"`);
        void processUserUtterance(full);
      }, ext);
    }
  }

  function connectStt(): void {
    if (isClosed) return;
    if (!creds.stt.apiKey) {
      console.warn(`[MediaBridge] ${agent.sttProvider} STT key missing — STT disabled`);
      convo(`[STT] DISABLED — no API key for ${agent.sttProvider}. Candidate audio will NOT be transcribed.`);
      return;
    }
    convo(`[STT] Connecting to ${agent.sttProvider} model=${agent.sttModel} lang=${agent.language}`);

    if (agent.sttProvider === "sarvam") {
      sttWs = sarvamSttService.startStreamingSession(
        creds.stt.apiKey,
        agent.sttModel,
        sarvamLangCode(agent.language),
        (transcript, isFinal, speechFinal) => {
          if (isFinal || speechFinal) {
            handleTranscriptFragment(transcript, { isFinal, speechFinal });
          }
        },
        (err) => console.error("[MediaBridge] Sarvam STT error:", err.message),
        () => {
          if (!isClosed) {
            log(`[MediaBridge] STT closed — reconnecting in 500ms`);
            sttWs = null;
            setTimeout(connectStt, 500);
          }
        },
        handleUtteranceEnd,
        handleSpeechStarted
      );
    } else if (agent.sttProvider === "cartesia") {
      sttWs = cartesiaSttService.startStreamingSession(
        creds.stt.apiKey,
        agent.sttModel,
        (transcript, isFinal, speechFinal) => {
          if (isFinal || speechFinal) {
            handleTranscriptFragment(transcript, { isFinal, speechFinal });
          }
        },
        (err) => console.error("[MediaBridge] Cartesia STT error:", err.message),
        () => {
          if (!isClosed) {
            sttWs = null;
            setTimeout(connectStt, 500);
          }
        }
      );
    } else {
      sttWs = deepgramService.startStreamingSession(
        creds.stt.apiKey,
        agent.sttModel,
        (transcript, isFinal, speechFinal) => {
          if (isFinal || speechFinal) {
            handleTranscriptFragment(transcript, { isFinal, speechFinal });
          }
        },
        (err) => console.error("[MediaBridge] Deepgram error:", err.message),
        () => {
          if (!isClosed) {
            sttWs = null;
            setTimeout(connectStt, 500);
          }
        },
        Math.max(100, agent.endpointingMs),
        handleUtteranceEnd,
        handleSpeechStarted
      );
    }
  }

  connectStt();

  // Eagerly open ONE Cartesia WS for the lifetime of this call. The handshake
  // overlaps with Plivo's connect-and-first-media setup (which we're going to
  // block on anyway), so by the time the welcome fires the WS is already
  // warm. Every sentence in the call will reuse this socket — saving the
  // 200–3500 ms TLS-handshake-per-sentence cost.
  let cartesiaSession: CartesiaTtsSession | null = null;
  if (agent.ttsProvider === "cartesia" && creds.tts.apiKey) {
    cartesiaSession = new CartesiaTtsSession(creds.tts.apiKey);
    void cartesiaSession.ensureOpen().catch((err) => {
      console.error(`[MediaBridge] Cartesia session pre-open failed: ${(err as Error).message}. ` +
        `Falling back to per-sentence WS.`);
      cartesiaSession = null;
    });
  }

  if (agent.callTimeoutSeconds > 0) {
    callTimeoutTimer = setTimeout(() => {
      void endCall("timeout");
    }, agent.callTimeoutSeconds * 1000);
  }

  async function endCall(reason: string): Promise<void> {
    if (isClosed) return;
    isClosed = true;
    phase = "ending";
    log(
      `[MediaBridge] Call ended: reason=${reason}, interruptions=${interruptionCount}, ` +
      `mediaEvents=${plivoMediaEventsReceived}, sttBytesForwarded=${sttBytesForwarded}B, ` +
      `welcomeSent=${welcomeSent}, checkInFired=${checkInFired}`
    );

    const transcriptLines = conversationHistory
      .map((m, i) => `  ${i + 1}. ${m.role === "assistant" ? "AGENT    " : m.role === "user" ? "CANDIDATE" : "SYSTEM   "}: ${m.content}`)
      .join("\n");
    convo(
      `\n══════════════════════════════════════════════════════════\n` +
      ` CALL ENDED — reason=${reason}\n` +
      ` call=${callId} agent="${agent.name}"\n` +
      ` providers: stt=${agent.sttProvider}/${agent.sttModel} llm=${creds.llmProvider}/${agent.llmModel} tts=${agent.ttsProvider}/${agent.ttsModel}\n` +
      ` stats: mediaEvents=${plivoMediaEventsReceived} sttBytes=${sttBytesForwarded}B interruptions=${interruptionCount} ` +
      `welcomeSent=${welcomeSent} checkInFired=${checkInFired}\n` +
      ` final pending="${pendingUtterance.slice(0, 40)}"\n` +
      `── transcript (${conversationHistory.length} turns) ──\n` +
      (transcriptLines || "  (empty)") +
      `\n══════════════════════════════════════════════════════════\n`
    );

    if (silenceTimer) clearTimeout(silenceTimer);
    if (callTimeoutTimer) clearTimeout(callTimeoutTimer);
    if (utteranceTimer) clearTimeout(utteranceTimer);
    if (checkInTimer) clearTimeout(checkInTimer);

    if (cartesiaSession) {
      cartesiaSession.close();
      cartesiaSession = null;
    }

    if (activeResponse) {
      activeResponse.aborted = true;
      activeResponse.llmAbort.abort();
      activeResponse.ttsAbort.abort();
      activeResponse = null;
    }

    if (sttWs && sttWs.readyState === WebSocket.OPEN) {
      if (agent.sttProvider === "cartesia") cartesiaSttService.close(sttWs);
      else if (agent.sttProvider === "sarvam") sarvamSttService.close(sttWs);
      else deepgramService.close(sttWs);
    }

    if (ws.readyState === WebSocket.OPEN) {
      ws.close(1000, "Call ended");
    }

    sessionStore.remove(callId);
    await finalizeCallRecord(callId, reason, agent);
  }

  function cancelCheckInTimer(): void {
    if (checkInTimer) {
      clearTimeout(checkInTimer);
      checkInTimer = null;
    }
  }

  function armCheckInTimer(): void {
    cancelCheckInTimer();
    if (checkInFired || isClosed || isTerminating) return;
    checkInTimer = setTimeout(() => {
      checkInTimer = null;
      if (checkInFired || isClosed || isTerminating) return;
      if (phase !== "listening") return;
      if (pendingUtterance.trim()) return; // candidate already speaking
      if (activeResponse) return;            // a turn is already in flight
      checkInFired = true;
      log(`[MediaBridge] Post-welcome silence ${POST_WELCOME_CHECKIN_MS}ms — sending check-in via LLM`);
      void processUserUtterance("[The candidate has not responded yet — please ask one short, warm sentence to check if they can hear you, then continue the screening.]");
    }, POST_WELCOME_CHECKIN_MS);
  }

  const wsOpenedAt = Date.now();
  log(`[MediaBridge] Plivo media WS attached for call ${callId}`);

  ws.on("message", (raw, isBinary) => {
    if (isBinary) {
      if (sttWs) {
        const buf = raw as Buffer;
        sttBytesForwarded += buf.length;
        if (agent.sttProvider === "cartesia") cartesiaSttService.sendAudio(sttWs, buf);
        else if (agent.sttProvider === "sarvam") sarvamSttService.sendAudio(sttWs, buf);
        else deepgramService.sendAudio(sttWs, buf);
      }
      return;
    }

    try {
      const msg = JSON.parse(raw.toString()) as PlivoMediaMessage;

      switch (msg.event) {
        case "connected":
        case "start": {
          streamSid = msg.start?.streamSid
            ?? (msg as unknown as Record<string, unknown>).streamId as string
            ?? msg.streamSid ?? "";
          sessionStore.setStreamSid(callId, streamSid);
          log(`[MediaBridge] Plivo ${msg.event} — streamSid=${streamSid}`);
          if (!welcomeSent) void streamWelcomeMessage();
          resetSilenceTimer();
          break;
        }

        case "media":
          plivoMediaEventsReceived++;
          if (firstMediaAt === 0) firstMediaAt = Date.now();
          lastMediaAt = Date.now();
          if (!welcomeSent) {
            streamSid = (msg as unknown as Record<string, unknown>).streamId as string
              ?? msg.streamSid ?? streamSid;
            sessionStore.setStreamSid(callId, streamSid);
            log(`[MediaBridge] First media — streamSid=${streamSid} — triggering welcome`);
            void streamWelcomeMessage();
            resetSilenceTimer();
          }
          if (msg.media?.payload) {
            const audioChunk = Buffer.from(msg.media.payload, "base64");
            if (sttWs) {
              sttBytesForwarded += audioChunk.length;
              if (agent.sttProvider === "cartesia") cartesiaSttService.sendAudio(sttWs, audioChunk);
              else if (agent.sttProvider === "sarvam") sarvamSttService.sendAudio(sttWs, audioChunk);
              else deepgramService.sendAudio(sttWs, audioChunk);
            }
          }
          if (plivoMediaEventsReceived % 500 === 0) {
            log(`[MediaBridge] Plivo media heartbeat: ${plivoMediaEventsReceived} events received, ${sttBytesForwarded}B forwarded to STT`);
          }
          break;

        case "stop":
          log(`[MediaBridge] Plivo STOP event for call ${callId} — Plivo says the call ended`);
          void endCall("completed");
          break;

        default:
          log(`[MediaBridge] Plivo unknown event "${msg.event}" — ignoring`);
          break;
      }
    } catch (err) {
      console.error("[MediaBridge] Plivo message parse error:", (err as Error).message);
    }
  });

  ws.on("close", (code: number, reasonBuf: Buffer) => {
    const reason = reasonBuf?.toString() || "(no reason given)";
    const wasClean = code === 1000 || code === 1001;
    const lifetimeMs = Date.now() - wsOpenedAt;
    const sinceLastMediaMs = lastMediaAt > 0 ? Date.now() - lastMediaAt : -1;
    log(
      `[MediaBridge] Plivo WS CLOSE: code=${code} reason="${reason}" ` +
      `clean=${wasClean} lifetime=${lifetimeMs}ms ` +
      `mediaEvents=${plivoMediaEventsReceived} sttBytes=${sttBytesForwarded}B ` +
      `firstMediaAt=${firstMediaAt > 0 ? `+${firstMediaAt - wsOpenedAt}ms` : "never"} ` +
      `lastMediaAt=${sinceLastMediaMs >= 0 ? `${sinceLastMediaMs}ms ago` : "never"} ` +
      `welcomeSent=${welcomeSent} welcomeFinishedAt=${welcomeFinishedAt > 0 ? `${Date.now() - welcomeFinishedAt}ms ago` : "n/a"} ` +
      `phase=${phase} pending="${pendingUtterance.slice(0, 40)}" ` +
      `weClosed=${isClosed}`
    );
    if (!isClosed) {
      log(`[MediaBridge] Plivo closed our WS while we were still active — treating as candidate disconnect`);
    }
    void endCall(isClosed ? "self-close" : "disconnected");
  });
  ws.on("error", (err) => {
    console.error(`[MediaBridge] Plivo WebSocket error:`, err.message);
    void endCall("error");
  });
}

// Gemini-Live engine: speech-to-speech path, bypasses the STT/LLM/TTS pipeline.
function handleGeminiSession(
  ws: WebSocket,
  callId: string,
  agent: AgentConfig,
  creds: ResolvedCredentials
): void {
  const geminiApiKey = creds.gemini.apiKey;
  if (!geminiApiKey) {
    console.error("[MediaBridge] Gemini API key not set — cannot use gemini-live engine");
    ws.close(1008, "Gemini API key not configured");
    return;
  }

  const gemini = new GeminiLiveService();
  let isClosed = false;
  let streamSid = "";
  let sequenceNumber = 0;
  let silenceTimer: ReturnType<typeof setTimeout> | null = null;
  let callTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
  const transcriptParts: Array<{ speaker: string; text: string }> = [];

  function resetSilenceTimer(): void {
    if (!agent.hangupOnSilence) return;
    if (silenceTimer) clearTimeout(silenceTimer);
    silenceTimer = setTimeout(() => {
      if (!isClosed) void endCall("silence-timeout");
    }, agent.hangupOnSilenceSeconds * 1000);
  }

  async function endCall(reason: string): Promise<void> {
    if (isClosed) return;
    isClosed = true;
    if (silenceTimer) clearTimeout(silenceTimer);
    if (callTimeoutTimer) clearTimeout(callTimeoutTimer);
    gemini.close();
    if (ws.readyState === WebSocket.OPEN) {
      ws.close(1000, "Call ended");
    }
    sessionStore.remove(callId);
    await finalizeCallRecord(callId, reason, agent);
  }

  gemini.connect(
    {
      apiKey: geminiApiKey,
      model: agent.geminiModel || "gemini-2.0-flash-live-001",
      systemPrompt: agent.systemPrompt,
      voice: agent.geminiVoice || "Kore"
    },
    {
      onAudioChunk: (mulawChunk) => {
        if (!isClosed && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({
            event: "playAudio",
            media: {
              contentType: "audio/x-mulaw",
              sampleRate: 8000,
              payload: mulawChunk.toString("base64")
            }
          }));
        }
        resetSilenceTimer();
      },
      onTranscript: (text, role) => {
        if (!text.trim()) return;
        sequenceNumber++;
        const speaker = role === "assistant" ? "assistant" : "user";
        transcriptParts.push({ speaker, text });
        void prisma.callTurn.create({
          data: { callId, speaker, sequence: sequenceNumber, text }
        }).catch((err) => console.error("[GeminiLive] Failed to save turn:", (err as Error).message));
        sessionStore.append(callId, `${speaker === "assistant" ? "Agent" : "Candidate"}: ${text}`);
      },
      onInterrupted: () => {
        log(`[GeminiLive] User interrupted agent for call ${callId}`);
        if (!isClosed && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ event: "clearAudio", streamId: streamSid }));
        }
      },
      onError: (err) => {
        console.error(`[GeminiLive] Error for call ${callId}:`, err.message);
        void endCall("error");
      },
      onClose: () => {
        log(`[GeminiLive] Connection closed for call ${callId}`);
        if (!isClosed) void endCall("completed");
      }
    }
  );

  if (agent.callTimeoutSeconds > 0) {
    callTimeoutTimer = setTimeout(() => {
      void endCall("timeout");
    }, agent.callTimeoutSeconds * 1000);
  }

  let welcomeSent = false;
  let audioChunkCount = 0;

  ws.on("message", (raw, isBinary) => {
    if (isBinary) {
      gemini.sendAudio(raw as Buffer);
      audioChunkCount++;
      if (audioChunkCount === 1) log(`[GeminiLive] First binary audio chunk forwarded to Gemini`);
      return;
    }

    try {
      const msg = JSON.parse(raw.toString()) as PlivoMediaMessage;

      switch (msg.event) {
        case "connected":
        case "start":
          streamSid = msg.start?.streamSid
            ?? (msg as unknown as Record<string, unknown>).streamId as string
            ?? msg.streamSid ?? "";
          sessionStore.setStreamSid(callId, streamSid);
          log(`[GeminiLive] Plivo ${msg.event} event, stream: ${streamSid}`);
          resetSilenceTimer();
          break;

        case "media":
          if (!welcomeSent) {
            welcomeSent = true;
            streamSid = (msg as unknown as Record<string, unknown>).streamId as string
              ?? msg.streamSid ?? streamSid;
            if (!streamSid) sessionStore.setStreamSid(callId, streamSid);
            log(`[GeminiLive] First media received for call ${callId}, sending welcome...`);

            const sendWelcome = () => {
              if (!gemini.isConnected) {
                setTimeout(sendWelcome, 200);
                return;
              }
              if (agent.welcomeMessage.trim()) {
                log(`[GeminiLive] Sending welcome text to Gemini`);
                gemini.sendText(
                  `Start the conversation now by saying exactly: "${agent.welcomeMessage}"`
                );
              }
            };
            setTimeout(sendWelcome, 300);
            resetSilenceTimer();
          }

          if (msg.media?.payload) {
            const audioChunk = Buffer.from(msg.media.payload, "base64");
            gemini.sendAudio(audioChunk);
            audioChunkCount++;
            if (audioChunkCount === 1) log(`[GeminiLive] First media audio chunk forwarded to Gemini`);
          }
          break;

        case "stop":
          log(`[GeminiLive] Plivo stop event for call ${callId}`);
          void endCall("completed");
          break;

        default:
          break;
      }
    } catch (err) {
      console.error("[GeminiLive] message parse error:", (err as Error).message);
    }
  });

  ws.on("close", () => { void endCall("disconnected"); });
  ws.on("error", (err) => {
    console.error("[GeminiLive] WebSocket error:", err.message);
    void endCall("error");
  });
}

// ============================================================================
// Persist final call state (transcript + optional summary/extraction).
// Rating worker picks up Call rows separately on its 5-min poll.
// ============================================================================
async function finalizeCallRecord(callId: string, reason: string, agent: AgentConfig): Promise<void> {
  try {
    const call = await prisma.call.findUnique({
      where: { id: callId },
      include: {
        turns: { orderBy: { sequence: "asc" } },
        student: true
      }
    });

    if (!call) return;

    const alreadyTerminal = ["completed", "failed", "no-answer", "busy"].includes(call.status);

    const statusMap: Record<string, string> = {
      completed: "completed",
      timeout: "completed",
      "silence-timeout": "no-answer",
      disconnected: "completed",
      error: "failed"
    };
    const finalStatus = statusMap[reason] ?? "completed";

    const endedAt = new Date();
    const durationSeconds = Math.floor((endedAt.getTime() - call.startedAt.getTime()) / 1000);

    const transcriptText = call.turns
      .map((t) => `${t.speaker === "assistant" ? "Agent" : "Candidate"}: ${t.text}`)
      .join("\n");

    let summaryText: string | null = null;
    let extractedDataJson: Record<string, unknown> | null = null;

    if (transcriptText.trim()) {
      if (agent.summarizationEnabled) {
        summaryText = await analyticsService.buildSummary(transcriptText, agent.name);
      }
      if (agent.extractionEnabled && agent.extractionPrompt) {
        extractedDataJson = await analyticsService.extractData(transcriptText, agent.extractionPrompt);
      }
    }

    await prisma.call.update({
      where: { id: callId },
      data: {
        status: alreadyTerminal ? call.status : finalStatus,
        endedAt,
        durationSeconds,
        transcriptText: transcriptText || null,
        ...(summaryText ? { summaryText } : {}),
        ...(extractedDataJson
          ? { extractedDataJson: extractedDataJson as Parameters<typeof prisma.call.update>[0]["data"]["extractedDataJson"] }
          : {})
      }
    });

    if (call.studentId) {
      await prisma.student.update({
        where: { id: call.studentId },
        data: {
          latestStatus: alreadyTerminal ? call.status : finalStatus,
          lastCalledAt: endedAt
        }
      });
    }
  } catch (err) {
    console.error("[finalizeCallRecord] error:", (err as Error).message);
  }
}
