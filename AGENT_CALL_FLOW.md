# Voice-Screening Agent — Call Flow & Lifecycle

This document describes the complete lifecycle of a single agent call, from
the moment the user clicks **Test Call** in the web UI to the moment the
call record is finalized and rated. It also enumerates every conversational
scenario the bridge handles and the timings observed in production logs.

> All file references use `apps/server/src/...` paths. Numbers in the timing
> tables are measured ranges from real Sarvam STT + Groq Llama-3.1-8b
> + Cartesia Sonic-3 calls; the LLM step is the dominant variable cost.

---

## 1. End-to-end pipeline (happy path)

```
┌──────────────────────────────────────────────────────────────────────┐
│ Browser (web UI)                                                     │
│  click "Get call from agent"                                         │
└────────────────────────────────────┬─────────────────────────────────┘
                                     ▼
┌──────────────────────────────────────────────────────────────────────┐
│ POST /api/agents/:id/test-call                                       │
│  (apps/server/src/routes/agents.routes.ts:449)                       │
│  • resolves telephony credentials                                    │
│  • creates Call row (status="queued")                                │
│  • enqueues a job on `callQueue` (BullMQ)                            │
└────────────────────────────────────┬─────────────────────────────────┘
                                     ▼
┌──────────────────────────────────────────────────────────────────────┐
│ callWorker  (apps/server/src/workers/callWorker.ts)                  │
│  • marks call "ringing"                                              │
│  • IN PARALLEL: pre-synthesizes welcome audio via Cartesia TTS       │
│    → puts the buffer into welcomeAudioCache[callId]                  │
│  • dials via Plivo with answerUrl = /api/webhooks/plivo/answer/:id   │
│    and streamUrl = wss://…/ws/media/:id                              │
└────────────────────────────────────┬─────────────────────────────────┘
                                     ▼
┌──────────────────────────────────────────────────────────────────────┐
│ Candidate's phone rings → they pick up                               │
└────────────────────────────────────┬─────────────────────────────────┘
                                     ▼
┌──────────────────────────────────────────────────────────────────────┐
│ Plivo → GET /api/webhooks/plivo/answer/:callId                       │
│  (apps/server/src/routes/webhooks.routes.ts)                         │
│  Returns Plivo XML with <Stream> tag → wss://…/ws/media/:callId      │
└────────────────────────────────────┬─────────────────────────────────┘
                                     ▼
┌──────────────────────────────────────────────────────────────────────┐
│ MediaBridgeServer — WebSocket session opens                          │
│  (apps/server/src/websocket/MediaBridgeServer.ts:158)                │
│  • loads agent + call from DB                                        │
│  • resolves LLM / STT / TTS credentials in parallel                  │
│  • picks up cached welcome audio (zero wait if pre-synth done)       │
│  • opens Sarvam STT WebSocket (vad_signals=true, 8 kHz mulaw → PCM)  │
│  • starts silence timer (agent.hangupOnSilenceSeconds, default 20s)  │
│  • starts call-timeout timer (agent.callTimeoutSeconds, default 10m) │
└────────────────────────────────────┬─────────────────────────────────┘
                                     ▼
┌──────────────────────────────────────────────────────────────────────┐
│ Welcome plays (cached audio, no live TTS)                            │
│  • candidate hears the welcome immediately                           │
│  • bridge enters interviewPhase = "availability"                     │
└────────────────────────────────────┬─────────────────────────────────┘
                                     ▼
┌──────────────────────────────────────────────────────────────────────┐
│ Conversation loop  (turn-by-turn)                                    │
│  Sarvam STT  → handleTranscriptFragment → grace timer → handleUtter  │
│  → processUserUtterance → Groq LLM (sentence-streamed) → Cartesia    │
│  TTS → Plivo audio                                                   │
│  Loop until phase == "technical" runs out of questions, or any       │
│  termination trigger fires (next section).                           │
└────────────────────────────────────┬─────────────────────────────────┘
                                     ▼
┌──────────────────────────────────────────────────────────────────────┐
│ endCall(reason)  (MediaBridgeServer.ts:908)                          │
│  • clears all timers, closes Sarvam WS, closes Plivo media WS        │
│  • calls finalizeCallRecord                                          │
└────────────────────────────────────┬─────────────────────────────────┘
                                     ▼
┌──────────────────────────────────────────────────────────────────────┐
│ finalizeCallRecord  (MediaBridgeServer.ts:2379)                      │
│  • aggregates turns into transcriptText                              │
│  • optional: AnalyticsService summary / extraction                   │
│  • writes Call row with status, endedAt, durationSeconds,            │
│    transcriptText, summaryText, extractedDataJson                    │
└────────────────────────────────────┬─────────────────────────────────┘
                                     ▼
┌──────────────────────────────────────────────────────────────────────┐
│ ratingWorker (background, polled every 5 min)                        │
│  • finds Call rows with ratingStatus="pending" + terminal status     │
│  • runs ratingService.rateCall() → writes CallRating row             │
└──────────────────────────────────────────────────────────────────────┘
```

---

## 2. Stage-by-stage timing

Times are measured from the latest Sarvam test runs. Stages 1–4 happen
before the candidate hears anything. Stages 5+ are per conversational
turn during the call.

| Stage | What happens | Typical time |
|---|---|---|
| 1 | UI button → `/test-call` HTTP request → BullMQ enqueue | 100–300 ms |
| 2 | callWorker pulls job, kicks off Plivo dial **and** welcome TTS in parallel | 50–150 ms |
| 3 | Plivo dials the candidate (network + telecom routing) | 5–25 s (rings until pickup) |
| 4 | Candidate picks up → Plivo answer webhook → MediaBridge WS opens → Sarvam WS connects | 200–500 ms |
| 5 | First media frame arrives → bridge starts playing the cached welcome | < 50 ms (cache hit) |
| 6 | Welcome audio plays | ≈ 6–8 s (depends on welcome text length) |
| 7 | Candidate speaks → Sarvam emits transcript after its own VAD ends | 500–900 ms after candidate stops |
| 8 | Bridge grace window (Sarvam path) | 150 ms typical, 700 ms after ambiguous filler, 1800 ms during "continuation" |
| 9 | Groq Llama-3.1-8b first sentence | 300–1500 ms |
| 10 | Cartesia TTS first audio chunk | 200–500 ms |
| 11 | Plivo plays agent audio to candidate | depends on sentence length |
| 12 | endCall trigger → finalize → DB write | 200–800 ms |
| 13 | Rating worker (asynchronous, polled) | runs within 5 min after call end |

**Total perceived "candidate stops talking → agent starts talking" latency:**
- **Best case:** ~1.0 s (short answer, fast LLM, cached TTS warm-up)
- **Typical:** ~1.4–2.0 s
- **Worst case:** ~2.8 s (long answer, ambiguous filler, slow LLM turn)

The dominant cost is **Groq LLM time** (~70 % of perceived latency).
STT and bridge logic are now ~150–300 ms combined.

---

## 3. Conversation phase machine

The bridge tracks `interviewPhase` which controls the directive prompt
fed to the LLM on each turn.

```
[start] ──welcome message exists?──┐
                ▼                  ▼
        availability         technical
            │                     ▲
            │ LLM asked "intro"   │ LLM asked Q1
            ▼                     │
        introduction              │
            │                     │
            │ LLM asked "ready?"  │
            ▼                     │
        readiness ────────────────┘
```

Phase advances are detected by **what the LLM said**, not what the
candidate said:
- `availability → introduction` when LLM contains "introduce yourself"
- `introduction → readiness` when LLM contains "shall we begin / ready"
- `readiness → technical` when LLM emits one of the configured Qs
- Once `technical`, the phase stays there until the call ends.

---

## 4. Where each agent line comes from

| Speech | How produced | Notes |
|---|---|---|
| Welcome message | Pre-synthesized at dial time, played from in-memory cache | Same audio every call for that agent |
| Closing message after stop intent | **Canned string** (no LLM) | "Thank you for your time. Have a great day." |
| Closing message after callback request | **Canned string** | "No problem, we will connect later. Thank you." |
| Reply to "say it again" | If technical phase: **canned** repeat of the configured question. Otherwise: LLM with directive. | |
| Reply to "skip this question" | LLM with directive that names the next configured question | If 4 skips in a row, ends the call |
| Reply to "hello?" / "are you there?" | LLM with directive to reconnect | |
| All other replies | Live LLM (Groq) → live TTS (Cartesia), sentence-streamed | Most of the call |

The `getDeterministicReplyAction()` function at
`MediaBridgeServer.ts:1363` is the central dispatcher.

---

## 5. All call termination scenarios

The call ends in `endCall(reason)` (`MediaBridgeServer.ts:908`). Every
scenario below ultimately calls it.

### 5.1 Candidate says "I can't talk now / call me later"
- Pattern detected by `isCallbackRequestNormalized()` or
  `isStopIntentNormalized()`.
- Bridge fires the canned reply *"No problem, we will connect later.
  Thank you."* (callback) or *"Thank you for your time. Have a great
  day."* (stop).
- Sets `subStatus = "callback-requested"` on the call row when relevant.
- Calls `endCall("user-bye")` ~1500 ms after the canned audio finishes.
- Total time from candidate's phrase to call hang-up: **~3–4 s** (canned
  TTS playback + 1500 ms grace).

### 5.2 Candidate says "no, I'm not ready" during the readiness phase
- Same as 5.1 (callback path) — the bridge treats negative readiness
  identical to a callback request.

### 5.3 Candidate skips 4 questions in a row in technical phase
- `consecutiveSkips` counter increments on each skip.
- At 4: LLM is given a directive to thank the candidate kindly and say
  goodbye. `endAfterReply = true` so `endCall("user-bye")` fires after
  the agent finishes its closing line.

### 5.4 All configured questions answered
- LLM produces a closing sentence (uses `agent.finalMessage` if set,
  otherwise *"That's all the questions. Thank you for your time. We'll
  get back to you soon."*).
- `endAfterReply` triggers `endCall("end-of-questions")`.

### 5.5 Candidate stops responding (silence)
- `resetSilenceTimer()` arms a timer for
  `agent.hangupOnSilenceSeconds × 1000` ms (default **20 s**).
- If the candidate says a hold phrase ("hold on", "give me a minute"),
  `resetSilenceTimerExtended()` bumps it to **120 s**.
- Timer fires → `endCall("silence-timeout")`.

### 5.6 Call exceeds total duration limit
- At session start, if `agent.callTimeoutSeconds > 0`, a hard timer is
  set. Default **600 s (10 min)**.
- Timer fires → `endCall("timeout")` regardless of conversation state.

### 5.7 Candidate hangs up
- Plivo sends a `stop` event on the media WebSocket and / or a status
  webhook with `CallStatus = "completed"`.
- WebSocket close handler triggers `endCall("plivo-disconnect")`.

### 5.8 Candidate keeps speaking another language
- Bridge emits *"Sorry, this call is in English only — could you please
  answer in English?"* (LLM-generated per system prompt rule).
- Does **not** end the call. The agent keeps trying. Only ends if the
  candidate then triggers one of 5.1 / 5.5 / 5.7.

### 5.9 STT credential missing or invalid
- Bridge logs a warning and **does not start STT** — the call connects
  but the candidate can't be heard.
- The call eventually ends via 5.5 (silence) or 5.6 (timeout).

### 5.10 LLM error
- Catches in `processUserUtterance`. Logs `LLM error:`. Does not end the
  call automatically; the agent stays silent until the next user turn or
  silence-timeout.

---

## 6. Live conversation behaviors

These don't end the call but they're worth knowing.

### 6.1 Welcome barge-in
If the candidate starts talking during the cached welcome:
- Sarvam fires `START_SPEECH` → bridge calls
  `interruptCurrentAgentResponse` → audio is cleared on Plivo's side
  (`{event: "clearAudio"}`) → STT is now active and listening.
- `INTERRUPT_LOCKOUT_MS = 180 ms` — speech-start within 180 ms of the
  agent starting to talk is ignored as likely echo.

### 6.2 Mid-LLM barge-in
If the candidate talks while the agent is still generating:
- Same path as 6.1. The in-flight `currentResponseControl.aborted` is
  set, the abort controller cancels the LLM stream, and the partial TTS
  is interrupted.

### 6.3 Continuation (Sarvam-only)
Sarvam ends utterances on any ~500 ms pause, which can split a single
human thought into two transcripts. The bridge handles this by:
- After each transcript, arming a 150 ms grace timer.
- If `START_SPEECH` fires *during* that grace window, the timer is
  extended to **1800 ms** so the next chunk merges with the partial.
- Result: a 30-second self-introduction split into 5 Sarvam fragments
  arrives at the LLM as one merged utterance.

### 6.4 Carry-over
If a candidate speaks during the agent's own speech but it's only
filler ("umm", "okay"), the bridge buffers it as `carryOverUtterance`
and merges it into the next real utterance instead of treating it as
barge-in.

### 6.5 Echo guard
For 1500 ms after the agent stops speaking (Sarvam), any transcript with
high word-overlap against recent agent text is dropped as likely echo
loop-back through the candidate's phone speaker.

### 6.6 Single-character / noise filter
Transcripts of length ≤ 1 character (e.g., `.`, `X`) are dropped — these
are STT artifacts, never real speech.

### 6.7 Hold-phrase detection
"Hold on", "give me a minute", "one second" → bridge stays silent
(doesn't reply) and extends the silence timer to 120 s.

---

## 7. Asynchronous post-call work

After `endCall` fires:

1. **finalizeCallRecord** runs immediately — DB write is awaited so the
   call row has its terminal status before the WS handler returns.
2. **Optional summarization / extraction** — if
   `agent.summarizationEnabled` or `agent.extractionEnabled`, the
   AnalyticsService (separate LLM call) generates a summary and / or
   extracts structured fields from the transcript. Writes back to the
   call row.
3. **Rating queue** — `ratingWorker` polls every 5 minutes and finds
   `Call` rows with `ratingStatus = "pending"`. It enqueues a rating
   job that runs `ratingService.rateCall()` to grade the candidate
   against `agent.ratingSkills`. Writes a `CallRating` row.

There is **no S3 upload** in this path — the recording URL field on
the call row is reserved for telephony-provider hosted recordings and
is populated only when configured at the Plivo level.

---

## 8. Quick scenario matrix

| Candidate behavior | Agent response | Call end? |
|---|---|---|
| Picks up, says "yes" | Asks for self-intro | No |
| Gives self-intro | Asks "shall we begin?" | No |
| Says "yes I'm ready" | Asks Q1 | No |
| Answers Q1 (any answer) | Acknowledges, asks Q2 | No |
| Says "I don't know" | Acknowledges, asks next Q | No |
| Says "skip" | Asks next Q (counts skips) | After 4 skips |
| Says "repeat" / "come again" | Repeats current Q (or last sentence) | No |
| Says "hello? are you there?" | Reconnects warmly | No |
| Says "call me later" | Canned callback message | **Yes** (~3 s after) |
| Says "I'm not interested" / "stop" | Canned thank-you | **Yes** (~3 s after) |
| Speaks Telugu / Hindi | "Please answer in English" | No |
| Says "hold on" | Stays silent, extends silence timer to 120 s | No (unless 120 s elapses) |
| Goes silent | (waits 20 s) | **Yes** (silence-timeout) |
| Hangs up | (Plivo stop event) | **Yes** (plivo-disconnect) |
| Talks for 10 minutes | (call-timeout fires) | **Yes** (timeout) |
| All 10 questions answered | Closing message | **Yes** (end-of-questions) |
| Talks while agent is speaking | Agent stops, listens | No (barge-in) |
| Pauses mid-sentence (~500 ms) | Agent waits, merges continuation | No (continuation grace) |

---

## 9. Configuration knobs that affect timing

These are on the agent record (set in the web UI):

| Field | Default | Effect |
|---|---|---|
| `hangupOnSilence` | true | Whether silence triggers end-of-call |
| `hangupOnSilenceSeconds` | 20 | Silence duration before hang-up |
| `callTimeoutSeconds` | 600 | Hard cap on total call duration |
| `endpointingMs` | 100 | Deepgram-only — speech endpoint detection (ignored on Sarvam) |
| `linearDelayMs` | 200 | Delay between sentence stream and TTS dispatch |
| `interruptAfterWords` | 2 | Legacy — barge-in is now triggered on any non-filler word |
| `ttsBufferSize` | 200 | TTS stream buffer size |
| `ttsSpeedRate` | 1.0 | Voice playback speed (lower = slower / clearer) |
| `llmTemperature` | 0.2 | Groq sampling temperature |
| `llmMaxTokens` | 450 | Max tokens per LLM response |
| `llmModel` | gpt-4o-mini | Model used (or Groq Llama variants) |

---

## 10. Files involved (cheat sheet)

| Path | Role |
|---|---|
| `apps/server/src/routes/agents.routes.ts` | `/test-call` endpoint, agent CRUD |
| `apps/server/src/workers/callWorker.ts` | Pulls callQueue jobs, dials Plivo, pre-synthesizes welcome |
| `apps/server/src/routes/webhooks.routes.ts` | Plivo answer / status webhooks |
| `apps/server/src/websocket/MediaBridgeServer.ts` | Per-call WS session, conversation loop, endCall, finalize |
| `apps/server/src/websocket/WelcomeAudioCache.ts` | Pre-synthesized welcome buffer cache |
| `apps/server/src/services/stt/SarvamSttService.ts` | Sarvam STT WebSocket client |
| `apps/server/src/services/stt/DeepgramService.ts` | Deepgram STT WebSocket client |
| `apps/server/src/services/stt/CartesiaSttService.ts` | Cartesia STT WebSocket client |
| `apps/server/src/services/llm/GroqService.ts` | Groq Llama LLM client (sentence-stream) |
| `apps/server/src/services/llm/OpenAIService.ts` | OpenAI LLM client |
| `apps/server/src/services/tts/CartesiaTtsService.ts` | Cartesia Sonic TTS |
| `apps/server/src/services/tts/SarvamTtsService.ts` | Sarvam Bulbul TTS |
| `apps/server/src/services/tts/ElevenLabsService.ts` | ElevenLabs TTS |
| `apps/server/src/services/credentials/CredentialResolver.ts` | DB → env credential resolution |
| `apps/server/src/services/analytics/AnalyticsService.ts` | Post-call summary / extraction |
| `apps/server/src/services/rating/RatingService.ts` | LLM-based candidate rating |
| `apps/server/src/workers/ratingWorker.ts` | 5-minute polling rating worker |

---

*Last updated: based on Sarvam STT integration + continuation-grace fix.
Re-enable per-call observability logs by setting
`MEDIABRIDGE_VERBOSE=1` in the environment.*
