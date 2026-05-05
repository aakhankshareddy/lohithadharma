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
import { CartesiaTtsService } from "../services/tts/CartesiaTtsService.js";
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

// ----------------------------------------------------------------------------
// Real-time voice screening pipeline (Plivo ↔ Sarvam STT ↔ Groq LLM ↔ Cartesia TTS).
//
// Design rules (these are load-bearing — please read before editing):
//   • No welcome audio cache. The welcome message is streamed live from
//     Cartesia after the Plivo media WebSocket connects.
//   • No deterministic / canned reply dispatcher. Every candidate utterance
//     goes through the LLM. Internal call-control (closing-phrase detection
//     to end the call) is the only exception.
//   • TTS is streamed chunk-by-chunk to Plivo as Cartesia produces it. We
//     never wait for full synthesis before forwarding audio to the candidate.
//   • Barge-in: any substantive STT fragment while the agent is speaking
//     aborts both the in-flight LLM stream and the in-flight Cartesia TTS,
//     emits a Plivo `clearAudio` event to drop buffered audio, and merges
//     the new utterance with anything pending for the next LLM turn.
//   • Endpointing: Sarvam VAD already waits ~500 ms before it fires the
//     transcript. We add a ~400–700 ms grace (extended only for clearly
//     incomplete thoughts), so total silence-before-LLM is ~1 s typical.
// ----------------------------------------------------------------------------

const BRIDGE_VERBOSE = process.env.MEDIABRIDGE_VERBOSE !== "0";
const log: (...args: unknown[]) => void = BRIDGE_VERBOSE
  ? console.log.bind(console)
  : () => {};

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

  if (agent.conversationEngine === "gemini-live") {
    handleGeminiSession(ws, callId, agent, creds);
    return;
  }

  // -------------- Session state --------------
  type Phase =
    | "connecting"
    | "speaking"     // agent is currently producing TTS audio
    | "listening"    // waiting for / accumulating candidate speech
    | "thinking"     // LLM in flight (and TTS will follow)
    | "interrupted"  // just barged in, transitioning to listening
    | "ending";

  type ActiveResponse = {
    aborted: boolean;
    llmAbort: AbortController;   // cancels Groq stream
    ttsAbort: AbortController;   // cancels Cartesia stream
  };

  const conversationHistory: ConversationMessage[] = [];
  let sequenceNumber = 0;
  let phase: Phase = "connecting";
  let pendingUtterance = "";
  let utteranceTimer: ReturnType<typeof setTimeout> | null = null;
  let silenceTimer: ReturnType<typeof setTimeout> | null = null;
  let callTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
  let sttWs: WebSocket | null = null;
  let isClosed = false;
  let isTerminating = false;
  let streamSid = "";
  let welcomeSent = false;
  let activeResponse: ActiveResponse | null = null;
  let speechStartedAt = 0;        // ms timestamp when current TTS playback began
  let lastSpeechEndedAt = 0;      // ms timestamp when last TTS playback finished
  let lastTranscriptNormalized = "";
  let lastTranscriptAt = 0;
  let interruptionCount = 0;

  // Phase machine for interview pacing (used as LLM hints, not canned replies).
  type InterviewPhase = "availability" | "introduction" | "readiness" | "technical";
  let interviewPhase: InterviewPhase = agent.welcomeMessage.trim() ? "availability" : "technical";
  const configuredQuestions = extractTechnicalQuestions(agent.systemPrompt);
  let technicalQuestionIndex = 0;
  let lastAskedTechnicalQuestion = "";

  const recentAgentSpeech: Array<{ normalized: string; at: number }> = [];

  // -------------- Constants --------------
  const PLAYBACK_TAIL_MS = 120;
  const POST_SPEECH_ECHO_GUARD_MS = 600;
  const DUPLICATE_STT_WINDOW_MS = 800;
  const ECHO_GUARD_WINDOW_MS = 1200;
  const INTERRUPT_LOCKOUT_MS = 180;
  const FAST_RESPONSE_TARGET_MS = 1800;

  // -------------- Lexicons (timing/echo hints only — no canned replies) --------------
  const FILLER_WORDS = new Set([
    "hmm","hm","uh","uhh","um","umm","er","mm","mhm","ah","oh","so"
  ]);
  const HOLD_PHRASES = new Set([
    "hold on","one moment","one second","give me a minute","give me a moment",
    "give me a sec","just a moment","just a second","just a sec","wait",
    "wait a moment","let me think","let me check","one minute"
  ]);
  // We detect these only as a SAFETY hangup signal — when the LLM (correctly)
  // produces a goodbye sentence, we wrap up the call. Nothing here is canned.
  const CLOSING_PHRASES = [
    "have a good day","have a great day","have a nice day",
    "goodbye","good bye","bye bye","take care",
    "we'll call back","call you back","call back later",
    "end the call","end of the call","ending the call",
    "screening is complete","this concludes","that concludes",
    "that's all the questions","thats all the questions",
    "all the questions are done","that's all for","thats all for",
    "thank you for your time","thanks for your time",
    "we can continue at another time","continue at another time",
    "we will get back to you","we'll get back to you",
    "get back to you soon"
  ];
  const INCOMPLETE_TRAILING_WORDS = new Set([
    "a","an","the","and","or","but","so",
    "to","for","of","in","on","at","with","from","by",
    "is","are","was","were","be","been","being",
    "this","that","these","those","it","its","their","there",
    "using","use","used","build","create","make"
  ]);

  // -------------- Pure helpers --------------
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

  function extractTechnicalQuestions(prompt: string): string[] {
    const questions: string[] = [];
    let inQuestionsSection = false;
    for (const rawLine of (prompt ?? "").split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      if (/^questions\b/i.test(line)) {
        inQuestionsSection = true;
        continue;
      }
      if (!inQuestionsSection) continue;
      const match = line.match(/^\d+\.\s+(.+?)\s*$/);
      if (match) {
        questions.push(match[1]!);
        continue;
      }
      if (questions.length > 0 && /^[A-Z][A-Z\s]+:?$/.test(line)) {
        break;
      }
    }
    return questions;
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

  function isFillerOnly(text: string): boolean {
    const n = normalize(text);
    if (!n) return true;
    const words = n.split(/\s+/).filter(Boolean);
    if (words.length === 0) return true;
    if (words.length > 2) return false;
    return words.every((w) => FILLER_WORDS.has(w));
  }

  function isHoldPhrase(text: string): boolean {
    const n = normalize(text).replace(/[.,!?]+/g, "").trim();
    if (n.includes("call me")) return false;
    return HOLD_PHRASES.has(n) || Array.from(HOLD_PHRASES).some((p) => n.includes(p));
  }

  function isClosingPhrase(text: string): boolean {
    const lower = text.toLowerCase();
    return CLOSING_PHRASES.some((p) => lower.includes(p));
  }

  function looksLikeIncompleteThought(text: string): boolean {
    const trimmed = text.trim();
    if (!trimmed) return false;
    if (/[,:;/-]\s*$/.test(trimmed)) return true;
    const n = normalize(trimmed);
    if (!n) return false;
    const words = n.split(/\s+/).filter(Boolean);
    if (words.length < 3) return false;
    return INCOMPLETE_TRAILING_WORDS.has(words[words.length - 1] ?? "");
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

  function syncConfiguredQuestionState(text: string): void {
    if (configuredQuestions.length === 0) return;
    const n = normalize(text);
    if (!n) return;
    configuredQuestions.forEach((question, index) => {
      const qn = normalize(question);
      if (!qn) return;
      if (n.includes(qn)) {
        lastAskedTechnicalQuestion = question;
        technicalQuestionIndex = Math.max(technicalQuestionIndex, index + 1);
      }
    });
  }

  function updatePhaseFromAssistantText(text: string): void {
    if (interviewPhase === "technical") return;
    if (technicalQuestionIndex > 0) {
      log(`[MediaBridge] Phase ${interviewPhase} → technical (LLM asked Q${technicalQuestionIndex})`);
      interviewPhase = "technical";
      return;
    }
    const lower = text.toLowerCase();
    const asksReadiness =
      /\bshall we (begin|start)\b/.test(lower) ||
      /\b(ready to (begin|start)|let's (begin|start)|are you ready)\b/.test(lower) ||
      /\bbegin the (technical )?(screening|interview|questions)\b/.test(lower);
    if (asksReadiness && interviewPhase !== "readiness") {
      log(`[MediaBridge] Phase ${interviewPhase} → readiness`);
      interviewPhase = "readiness";
      return;
    }
    const asksIntro =
      /\bintroduce yourself\b/.test(lower) ||
      /\btell me about yourself\b/.test(lower) ||
      /\b(brief|short) introduction\b/.test(lower);
    if (asksIntro && interviewPhase === "availability") {
      log(`[MediaBridge] Phase availability → introduction`);
      interviewPhase = "introduction";
    }
  }

  /**
   * Phase-aware LLM HINT (NOT a canned reply). The LLM still generates the
   * actual sentence; this just nudges it about what to do next so we don't
   * lose conversation pacing across turns.
   */
  function getInterviewPhaseHint(): string | null {
    if (interviewPhase === "technical") return null;
    if (interviewPhase === "availability") {
      return (
        "The candidate has just responded to the welcome. In one warm, natural sentence, " +
        "ask them to briefly introduce themselves. Do not repeat the welcome message."
      );
    }
    if (interviewPhase === "introduction") {
      return (
        "If the candidate has finished introducing themselves, briefly acknowledge and ask " +
        "(in your own words): \"Shall we begin the technical screening?\" — keep it to one " +
        "short sentence. If their introduction is clearly incomplete, gently encourage them " +
        "to continue (one short sentence) — do NOT thank them or move on yet."
      );
    }
    if (interviewPhase === "readiness") {
      if (configuredQuestions.length > 0) {
        const firstQuestion = configuredQuestions[0];
        return (
          `If the candidate signaled readiness, give a very brief acknowledgment and then ` +
          `ask the first technical question verbatim, with no extra preamble: ` +
          `"${firstQuestion}". If they were not ready, briefly acknowledge and end the call kindly.`
        );
      }
      return (
        "Move forward naturally: brief acknowledgment, then ask the first technical question " +
        "from the prompt."
      );
    }
    return null;
  }

  function buildTurnInstruction(hint: string): string {
    const lines = [
      "[TURN INSTRUCTION — overrides any scripted lines in the main prompt for this turn]",
      "",
      "Conversation state:",
      `- phase: ${interviewPhase}`,
      `- technical questions asked: ${technicalQuestionIndex}/${configuredQuestions.length || "?"}`
    ];
    if (lastAskedTechnicalQuestion) {
      lines.push(`- last asked question: "${lastAskedTechnicalQuestion}"`);
    }
    lines.push("", "Do this now:", hint, "");
    lines.push("Keep your reply to one short, natural sentence.");
    return lines.join("\n");
  }

  // -------------- Silence + call timeout --------------
  function resetSilenceTimer(): void {
    if (!agent.hangupOnSilence) return;
    if (silenceTimer) clearTimeout(silenceTimer);
    silenceTimer = setTimeout(() => {
      if (!isClosed) void endCall("silence-timeout");
    }, agent.hangupOnSilenceSeconds * 1000);
  }

  function resetSilenceTimerExtended(): void {
    if (!agent.hangupOnSilence) return;
    if (silenceTimer) clearTimeout(silenceTimer);
    silenceTimer = setTimeout(() => {
      if (!isClosed) void endCall("silence-timeout");
    }, 120_000);
    log(`[MediaBridge] Silence timer extended to 120s (hold phrase)`);
  }

  // -------------- Plivo audio out --------------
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

  // -------------- Live streaming TTS --------------
  /**
   * Stream TTS for a single sentence to Plivo, chunk-by-chunk. Returns once
   * the audio has been fully forwarded AND the estimated playback duration
   * has elapsed (so the next sentence doesn't run on top of this one), OR
   * earlier if the abortSignal fires.
   *
   * Cartesia: real chunked streaming (~20–30 ms chunks, first chunk ~100 ms).
   * Sarvam / ElevenLabs: REST returns the full buffer; we forward it as a
   * single playAudio event (these providers don't support streaming today).
   */
  async function streamSentenceToPlivo(
    text: string,
    abortSignal: AbortSignal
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

    const onChunk = (chunk: Buffer) => {
      if (abortSignal.aborted || isClosed) return;
      if (firstChunkAt === 0) {
        firstChunkAt = Date.now();
        log(`[MediaBridge] First TTS chunk → Plivo (+${chunk.length}B)`);
      }
      totalBytes += chunk.length;
      sendAudioChunkToPlivo(chunk);
    };

    try {
      if (agent.ttsProvider === "cartesia") {
        log(`[MediaBridge] TTS stream start (cartesia): "${text.slice(0, 60)}${text.length > 60 ? "…" : ""}"`);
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
        // Safety net: if streaming returned zero chunks for any reason
        // (Cartesia protocol drift, immediate done message, etc.) fall
        // back to REST so the candidate always hears audio.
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
            // Plivo accepts large playAudio payloads, but chunk to ~32KB
            // (~4 s of mulaw 8 kHz) so a barge-in mid-playback can still
            // drop most pending audio via clearAudio.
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
      console.error("[MediaBridge] TTS stream error:", e?.message ?? String(err));
      return { status: "completed", bytesSent: totalBytes, firstChunkAt };
    }

    if (abortSignal.aborted) {
      return { status: "interrupted", bytesSent: totalBytes, firstChunkAt };
    }

    // Wait out the remaining playback time so the next sentence in the chain
    // doesn't overlap. mulaw 8 kHz mono = 8000 bytes/s = playback ms = bytes/8.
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
    rememberAgentSpeech(sentence);

    const result = await streamSentenceToPlivo(sentence, response.ttsAbort.signal);

    lastSpeechEndedAt = Date.now();
    if (result.status === "interrupted") {
      log(`[MediaBridge] Sentence interrupted → listening`);
    } else {
      log(`[MediaBridge] Sentence done (${result.bytesSent}B) → listening`);
    }
    if (!response.aborted) phase = "listening";
    return result.status;
  }

  // -------------- Welcome (live, never cached) --------------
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

    const ttsAbort = new AbortController();
    const llmAbort = new AbortController();
    const response: ActiveResponse = { aborted: false, llmAbort, ttsAbort };
    activeResponse = response;

    phase = "speaking";
    speechStartedAt = Date.now();
    rememberAgentSpeech(text);

    let result;
    try {
      result = await streamSentenceToPlivo(text, ttsAbort.signal);
    } catch (err) {
      console.error("[MediaBridge] Welcome streaming error:", (err as Error).message);
      result = { status: "completed" as const, bytesSent: 0, firstChunkAt: 0 };
    }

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
      log(`[MediaBridge] Welcome delivered (${result.bytesSent}B)`);
    } else {
      log(`[MediaBridge] Welcome interrupted by candidate`);
    }

    resetSilenceTimer();
  }

  // -------------- Process user utterance (always through LLM) --------------
  async function processUserUtterance(transcript: string): Promise<void> {
    if (!transcript.trim() || isClosed || isTerminating) return;

    // If a turn is already in flight, treat this as an in-progress merge.
    // Abort the old LLM/TTS, hold the text, and let the finally-block in the
    // existing turn flush it once it returns.
    if (phase === "thinking" || phase === "speaking") {
      log(`[MediaBridge] Late utterance during turn — aborting + merging: "${transcript}"`);
      pendingUtterance = pendingUtterance
        ? `${pendingUtterance} ${transcript}`
        : transcript;
      if (activeResponse) {
        activeResponse.aborted = true;
        activeResponse.llmAbort.abort();
        activeResponse.ttsAbort.abort();
      }
      clearPlivoAudio();
      phase = "interrupted";
      return;
    }

    phase = "thinking";
    if (silenceTimer) clearTimeout(silenceTimer);

    const utteranceReceivedAt = Date.now();
    const llmAbort = new AbortController();
    const ttsAbort = new AbortController();
    const response: ActiveResponse = { aborted: false, llmAbort, ttsAbort };
    activeResponse = response;

    try {
      // Persist user turn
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

      const phaseHint = getInterviewPhaseHint();
      const llmHistory = phaseHint
        ? [
            ...conversationHistory,
            { role: "system" as const, content: buildTurnInstruction(phaseHint) }
          ]
        : conversationHistory;

      const llmService =
        creds.llmProvider === "groq"
          ? groqService
          : creds.llmProvider === "cerebras"
            ? cerebrasService
            : creds.llmProvider === "gemini"
              ? geminiLlmService
              : openaiService;

      log(`[MediaBridge] LLM stream start (${creds.llmProvider}/${agent.llmModel}, phase=${interviewPhase})`);

      let playbackChain: Promise<void> = Promise.resolve();
      const spokenSentences: string[] = [];
      let closingDetected = false;
      let firstSentenceQueued = false;
      let sawFirstToken = false;

      const fullReply = await llmService.streamNextTurn(
        agent.systemPrompt,
        llmHistory,
        agent.llmModel,
        agent.llmTemperature,
        agent.llmMaxTokens,
        (rawSentence) => {
          if (response.aborted || isClosed) return;
          if (!sawFirstToken) {
            sawFirstToken = true;
            log(`[MediaBridge] First LLM token in ${Date.now() - utteranceReceivedAt}ms`);
          }
          const sentence = sanitize(rawSentence);
          if (!sentence) return;

          if (isClosingPhrase(sentence) && !closingDetected) {
            closingDetected = true;
            isTerminating = true;
            pendingUtterance = "";
            if (utteranceTimer) clearTimeout(utteranceTimer);
          }

          log(`[MediaBridge] LLM sentence: "${sentence}"`);

          // Queue this sentence on the playback chain so audio plays in order
          // (sentence N finishes before sentence N+1 starts streaming).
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
            if (result === "completed" && !response.aborted) {
              spokenSentences.push(sentence);
            }
          }).catch((err) => {
            const e = err as Error;
            if (!response.aborted) {
              console.error(`[MediaBridge] Playback chain error:`, e.message);
            }
          });
        },
        creds.llm.apiKey,
        llmAbort.signal
      ).catch((err) => {
        const e = err as Error & { name?: string };
        if (response.aborted || e?.name === "AbortError" || (e.message ?? "").toLowerCase().includes("abort")) {
          log(`[MediaBridge] LLM aborted (barge-in)`);
          return "";
        }
        console.error("[MediaBridge] LLM error:", e.message);
        return "";
      });

      await playbackChain;

      // Persist whatever the candidate actually heard
      const assistantTurnText =
        spokenSentences.length > 0
          ? spokenSentences.join(" ").trim()
          : response.aborted
            ? ""
            : sanitize(fullReply.trim());

      if (assistantTurnText) {
        syncConfiguredQuestionState(assistantTurnText);
        updatePhaseFromAssistantText(assistantTurnText);
        conversationHistory.push({ role: "assistant", content: assistantTurnText });
        sequenceNumber++;
        prisma.callTurn.create({
          data: { callId, speaker: "assistant", sequence: sequenceNumber, text: assistantTurnText }
        }).catch((err) => console.error("[MediaBridge] DB write error:", (err as Error).message));
        sessionStore.append(callId, `Agent: ${assistantTurnText}`);
      }

      if (!response.aborted) {
        resetSilenceTimer();
      }

      if (closingDetected && !response.aborted) {
        log(`[MediaBridge] Closing phrase from LLM — ending call in 1500ms`);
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
      if (activeResponse === response) activeResponse = null;
      if (!isClosed) phase = "listening";

      // If a barge-in queued more candidate text while we were tearing down,
      // process it now as the next turn (no canned dispatcher — straight to LLM).
      if (pendingUtterance.trim() && !isClosed && !isTerminating && !utteranceTimer) {
        const merged = pendingUtterance.trim();
        pendingUtterance = "";
        log(`[MediaBridge] Processing merged barge-in continuation: "${merged}"`);
        await processUserUtterance(merged);
      }
    }
  }

  // -------------- Barge-in --------------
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

  // -------------- End-of-turn grace (tight, ~500 ms typical) --------------
  function getEndOfTurnGraceMs(text: string): number {
    const wc = countWords(text);
    if (wc <= 2) return 200;                          // "yes", "okay" → fast turn
    if (looksLikeIncompleteThought(text)) return 1000; // ends with a conjunction
    if (interviewPhase === "introduction" && wc < 5) return 800;
    if (wc <= 6) return 450;
    return 600;
  }

  function getContinuationExtensionMs(): number {
    return 900; // candidate paused briefly mid-thought; allow merge
  }

  // -------------- STT fragment handling --------------
  function handleTranscriptFragment(
    transcript: string,
    metadata: { isFinal?: boolean; speechFinal?: boolean } = {}
  ): void {
    void metadata;
    const text = transcript.trim();
    if (!text || isClosed) return;

    // Drop echoes that arrive right after the agent stopped speaking
    if (
      lastSpeechEndedAt > 0 &&
      Date.now() - lastSpeechEndedAt < POST_SPEECH_ECHO_GUARD_MS &&
      isLikelyAgentEcho(text)
    ) {
      log(`[MediaBridge] Post-speech echo dropped: "${text}"`);
      return;
    }

    if (text.length <= 1) return; // single-char STT noise

    if (isTerminating) {
      log(`[MediaBridge] Ignoring fragment during termination: "${text}"`);
      return;
    }

    const n = normalize(text);
    const now = Date.now();

    // Duplicate STT guard
    if (n && n === lastTranscriptNormalized && now - lastTranscriptAt <= DUPLICATE_STT_WINDOW_MS) {
      log(`[MediaBridge] Duplicate STT fragment dropped: "${text}"`);
      return;
    }
    lastTranscriptNormalized = n;
    lastTranscriptAt = now;

    log(`[MediaBridge] STT final transcript: "${text}"`);

    // Barge-in path
    if (phase === "speaking" || phase === "thinking") {
      const elapsed = now - speechStartedAt;
      if (phase === "speaking" && elapsed < INTERRUPT_LOCKOUT_MS) {
        log(`[MediaBridge] Within ${INTERRUPT_LOCKOUT_MS}ms speech-start lockout — ignoring as echo`);
        return;
      }
      if (isLikelyAgentEcho(text)) {
        log(`[MediaBridge] Agent echo while speaking — dropped`);
        return;
      }
      if (isFillerOnly(text)) {
        log(`[MediaBridge] Filler-only while speaking ("${text}") — not barging`);
        return;
      }
      bargeInCurrentResponse(`Candidate spoke (${countWords(text)} words): "${text}"`);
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

    if (isHoldPhrase(text)) {
      log(`[MediaBridge] Hold phrase — extending silence timer`);
      resetSilenceTimerExtended();
      return;
    }

    resetSilenceTimer();

    // Normal accumulate-and-debounce path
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

  /**
   * Sarvam fires this synchronously alongside the transcript; Deepgram fires
   * it on UtteranceEnd. We don't double-process here — handleTranscriptFragment
   * already scheduled the grace timer. This is just a safety hook for STT
   * providers that emit utterance-end without a transcript event.
   */
  function handleUtteranceEnd(): void {
    if (isClosed || isTerminating) return;
    if (!pendingUtterance.trim() || utteranceTimer) return;
    const full = pendingUtterance;
    pendingUtterance = "";
    log(`[MediaBridge] Utterance-end (no pending timer): "${full}"`);
    void processUserUtterance(full);
  }

  /**
   * Fired by Sarvam VAD (and Deepgram SpeechStarted) when the candidate
   * starts vocalizing. Two roles:
   *   (1) BARGE-IN — if the agent is speaking, drop audio and listen.
   *   (2) CONTINUATION — if we're inside the post-VAD grace window, the
   *       candidate paused briefly mid-thought; extend the grace so the
   *       next chunk merges with the partial.
   */
  function handleSpeechStarted(): void {
    if (isClosed || isTerminating) return;
    log(`[MediaBridge] STT speech started`);

    if ((phase === "speaking" || phase === "thinking") && activeResponse) {
      const elapsed = Date.now() - speechStartedAt;
      if (phase === "speaking" && elapsed < INTERRUPT_LOCKOUT_MS) {
        log(`[MediaBridge] Speech-start within ${INTERRUPT_LOCKOUT_MS}ms lockout — ignoring`);
        return;
      }
      bargeInCurrentResponse(`Speech started while ${phase} (+${elapsed}ms)`);
      return;
    }

    if (utteranceTimer && pendingUtterance.trim()) {
      clearTimeout(utteranceTimer);
      const ext = getContinuationExtensionMs();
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

  // -------------- STT connect --------------
  function connectStt(): void {
    if (isClosed) return;
    if (!creds.stt.apiKey) {
      console.warn(`[MediaBridge] ${agent.sttProvider} STT key missing — STT disabled`);
      return;
    }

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

  if (agent.callTimeoutSeconds > 0) {
    callTimeoutTimer = setTimeout(() => {
      void endCall("timeout");
    }, agent.callTimeoutSeconds * 1000);
  }

  // -------------- End of call --------------
  async function endCall(reason: string): Promise<void> {
    if (isClosed) return;
    isClosed = true;
    phase = "ending";
    log(`[MediaBridge] Call ended: reason=${reason}, interruptions=${interruptionCount}`);

    if (silenceTimer) clearTimeout(silenceTimer);
    if (callTimeoutTimer) clearTimeout(callTimeoutTimer);
    if (utteranceTimer) clearTimeout(utteranceTimer);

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

  // -------------- Plivo media WebSocket inbound handler --------------
  ws.on("message", (raw, isBinary) => {
    if (isBinary) {
      // Some Plivo deployments forward audio as binary frames
      if (sttWs) {
        if (agent.sttProvider === "cartesia") cartesiaSttService.sendAudio(sttWs, raw as Buffer);
        else if (agent.sttProvider === "sarvam") sarvamSttService.sendAudio(sttWs, raw as Buffer);
        else deepgramService.sendAudio(sttWs, raw as Buffer);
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
          // First media event also kicks the welcome if start didn't fire first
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
              if (agent.sttProvider === "cartesia") cartesiaSttService.sendAudio(sttWs, audioChunk);
              else if (agent.sttProvider === "sarvam") sarvamSttService.sendAudio(sttWs, audioChunk);
              else deepgramService.sendAudio(sttWs, audioChunk);
            }
          }
          break;

        case "stop":
          log(`[MediaBridge] Plivo stop event for call ${callId}`);
          void endCall("completed");
          break;

        default:
          break;
      }
    } catch (err) {
      console.error("[MediaBridge] Plivo message parse error:", (err as Error).message);
    }
  });

  ws.on("close", () => { void endCall("disconnected"); });
  ws.on("error", (err) => {
    console.error("[MediaBridge] Plivo WebSocket error:", err.message);
    void endCall("error");
  });
}

// ============================================================================
// Gemini-Live engine (speech-to-speech) — unchanged path, unaffected by
// the cache/canned-reply removals (Gemini Live is already streaming-native).
// ============================================================================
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
