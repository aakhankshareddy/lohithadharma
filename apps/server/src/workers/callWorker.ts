import { callQueue } from "../queues/callQueue.js";
import { prisma } from "../db/prisma.js";
import { createTelephonyProviderFromCredential } from "../services/telephony/TelephonyFactory.js";
import { env } from "../config/env.js";
import { resolveTelephonyCredential } from "../services/credentials/CredentialResolver.js";
import { prewarmWelcomeAudio } from "../websocket/MediaBridgeServer.js";

export interface CallJobData {
  callId: string;
  organizationId: string;
  campaignId?: string;
  studentId?: string;
  agentId: string;
  to: string;
  from: string;
  provider: string;
}

// Process up to 5 calls concurrently
callQueue.process(5, async (job) => {
  const data = job.data as CallJobData;
  const { callId, studentId, agentId, to, from, provider } = data;

  console.log(`[callWorker] Processing call ${callId} → ${to} via ${provider}`);

  try {
    // Mark call as ringing
    await prisma.call.update({
      where: { id: callId },
      data: { status: "ringing", startedAt: new Date() }
    });

    // Build WebSocket media stream URL (http→ws, https→wss)
    const wsUrl = env.SERVER_URL.replace(/^http/, "ws");
    const mediaStreamUrl = `${wsUrl}/ws/media/${callId}`;

    // Resolve the telephony credential for this agent (DB first, env fallback).
    // When the agent has a linked credential, its phone number overrides the
    // job's `from` — unless the job explicitly supplied one (e.g. campaign).
    const agent = await prisma.agent.findUnique({ where: { id: agentId } });
    const telephonyCred = await resolveTelephonyCredential(
      data.organizationId,
      provider,
      agent?.telephonyCredentialId ?? null
    );
    const fromNumber = from || telephonyCred.fromNumber || "";
    if (!fromNumber) {
      throw new Error(`No from-number available for ${provider} — configure one in Settings → Telephony.`);
    }

    // Dial the candidate. While the phone rings (typically 3–20 s) we
    // pre-render the welcome audio in the background so the candidate hears
    // it within ~500 ms of pickup instead of waiting 3–4 s for a cold TTS
    // handshake. See prewarmWelcomeAudio for why.
    const telephonyProvider = createTelephonyProviderFromCredential(telephonyCred);
    const result = await telephonyProvider.makeOutboundCall({ to, from: fromNumber, callId, mediaStreamUrl });

    // Fire-and-forget — must NOT block this worker's success path. Errors are
    // logged inside prewarmWelcomeAudio; the bridge still works without the
    // cache (falls back to live streaming on miss).
    void prewarmWelcomeAudio(agentId);

    // Store the provider's call ID for webhook correlation
    await prisma.call.update({
      where: { id: callId },
      data: { providerCallId: result.providerCallId }
    });

    console.log(`[callWorker] Call ${callId} dialed. Provider call ID: ${result.providerCallId}`);
    return { success: true, callId, providerCallId: result.providerCallId };
  } catch (err) {
    const error = err as Error;
    console.error(`[callWorker] Call ${callId} failed:`, error.message);

    // Mark the call as failed in DB
    await prisma.call.update({
      where: { id: callId },
      data: {
        status: "failed",
        errorMessage: error.message,
        endedAt: new Date()
      }
    });

    // Update student status if linked
    if (studentId) {
      await prisma.student.update({
        where: { id: studentId },
        data: { latestStatus: "failed", lastCalledAt: new Date() }
      });
    }

    throw err; // Let Bull handle retries
  }
});

callQueue.on("completed", (job) => {
  console.log(`[callQueue] Job ${job.id} completed.`);
});

callQueue.on("failed", (job, err) => {
  console.error(`[callQueue] Job ${job.id} permanently failed:`, err.message);
});

callQueue.on("error", (err) => {
  // Bull's Redis connection errors surface here. When Redis is down this
  // fires every few hundred ms — include code/address to make it obvious.
  const e = err as Error & { code?: string; address?: string; port?: number };
  console.error(
    `[callQueue] Queue error: ${e.message || "(no message)"}${
      e.code ? ` [code=${e.code}]` : ""
    }${e.address ? ` [target=${e.address}:${e.port}]` : ""}`
  );
});
