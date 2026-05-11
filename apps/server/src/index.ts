import { createServer } from "node:http";
import dns from "node:dns";
import { env } from "./config/env.js";
import { createApp } from "./app.js";
import { createMediaBridgeServer, prewarmWelcomeAudio } from "./websocket/MediaBridgeServer.js";
import { GroqService } from "./services/llm/GroqService.js";
import { GeminiService } from "./services/llm/GeminiService.js";
import { prisma } from "./db/prisma.js";
import { decryptJson } from "./utils/crypto.js";
import type { CredentialConfig } from "./routes/aiCredentials.routes.js";
import "./workers/callWorker.js";
import "./workers/ratingWorker.js";

// Force IPv4. Indian ISPs sometimes return broken IPv6 routes for AWS-fronted
// APIs (Groq/Cartesia), and Node tries v6 first by default — stalling cold
// connections by several seconds before falling back.
dns.setDefaultResultOrder("ipv4first");

const groqService = new GroqService();
const geminiService = new GeminiService();

const app = createApp();
const server = createServer(app);

createMediaBridgeServer(server);

// Seed default phone numbers for all orgs that don't have them yet
async function seedDefaultNumbers() {
  const orgs = await prisma.organization.findMany({ select: { id: true } });

  for (const org of orgs) {
    if (env.PLIVO_DEFAULT_NUMBER) {
      const exists = await prisma.phoneNumber.findFirst({
        where: { organizationId: org.id, phoneNumber: env.PLIVO_DEFAULT_NUMBER }
      });
      if (!exists) {
        await prisma.phoneNumber.create({
          data: {
            organizationId: org.id,
            provider: "plivo",
            phoneNumber: env.PLIVO_DEFAULT_NUMBER,
            label: "Plivo Default",
            isActive: true,
            isDefaultOutbound: true
          }
        });
        console.log(`Seeded Plivo default number for org ${org.id}`);
      }
    }

    if (env.EXOTEL_DEFAULT_NUMBER) {
      const exists = await prisma.phoneNumber.findFirst({
        where: { organizationId: org.id, phoneNumber: env.EXOTEL_DEFAULT_NUMBER }
      });
      if (!exists) {
        await prisma.phoneNumber.create({
          data: {
            organizationId: org.id,
            provider: "exotel",
            phoneNumber: env.EXOTEL_DEFAULT_NUMBER,
            label: "Exotel Default",
            isActive: true,
            isDefaultOutbound: false
          }
        });
        console.log(`Seeded Exotel default number for org ${org.id}`);
      }
    }
  }
}

async function resolveProviderKey(provider: string, envFallback?: string): Promise<string | null> {
  if (envFallback) return envFallback;
  try {
    const cred =
      (await prisma.aiCredential.findFirst({ where: { provider, isDefault: true } })) ||
      (await prisma.aiCredential.findFirst({ where: { provider } }));
    if (cred) {
      const config = decryptJson<CredentialConfig>(cred.credentialsEncrypted);
      if (config?.apiKey) return config.apiKey;
    }
  } catch (err) {
    console.warn(`[warmup] Could not resolve ${provider} key from DB: ${(err as Error).message}`);
  }
  return null;
}

async function getProvidersInUse(): Promise<Set<string>> {
  try {
    const rows = await prisma.agent.findMany({ select: { llmProvider: true } });
    return new Set(rows.map((r) => r.llmProvider).filter(Boolean));
  } catch (err) {
    console.warn(`[warmup] Could not enumerate agent providers: ${(err as Error).message}`);
    return new Set();
  }
}

async function warmConfiguredLlmPools(): Promise<void> {
  const providers = await getProvidersInUse();
  if (providers.size === 0) return;
  await Promise.allSettled(
    Array.from(providers).map(async (provider) => {
      const t0 = Date.now();
      if (provider === "groq") {
        const key = await resolveProviderKey("groq", env.GROQ_API_KEY);
        if (!key) return;
        try {
          await groqService.warmup(key);
          console.log(`[warmup] Groq SDK pool primed in ${Date.now() - t0}ms`);
        } catch (err) {
          console.warn(`[warmup] Groq SDK warmup failed: ${(err as Error).message}`);
        }
      } else if (provider === "gemini") {
        const key = await resolveProviderKey("gemini", env.GEMINI_API_KEY);
        if (!key) return;
        try {
          await geminiService.warmup(key);
          console.log(`[warmup] Gemini SDK pool primed in ${Date.now() - t0}ms`);
        } catch (err) {
          console.warn(`[warmup] Gemini SDK warmup failed: ${(err as Error).message}`);
        }
      }
    })
  );
}

// Mark any call left non-terminal from a previous (crashed / restarted) session
// as "failed" so it stops blocking new dials and the dashboard shows accurate
// state. Boundary: anything older than 5 minutes is presumed dead.
async function reapStaleCallsAtBoot(): Promise<void> {
  try {
    const cutoff = new Date(Date.now() - 5 * 60_000);
    const result = await prisma.call.updateMany({
      where: {
        status: { in: ["queued", "ringing", "in-progress"] },
        createdAt: { lt: cutoff }
      },
      data: {
        status: "failed",
        endedAt: new Date()
      }
    });
    if (result.count > 0) {
      console.log(`[boot] Reaped ${result.count} stale non-terminal call(s) from a previous session`);
    }
  } catch (err) {
    console.warn(`[boot] Stale-call reap failed: ${(err as Error).message}`);
  }
}

async function prewarmAllAgentWelcomes(): Promise<void> {
  try {
    const agents = await prisma.agent.findMany({
      where: { welcomeMessage: { not: "" }, ttsProvider: "cartesia" },
      select: { id: true, name: true }
    });
    if (agents.length === 0) return;
    console.log(`[warmup] Prewarming ${agents.length} agent welcome(s) at boot…`);
    for (const a of agents) {
      try {
        await prewarmWelcomeAudio(a.id);
      } catch (err) {
        console.warn(`[warmup] Welcome prewarm failed for "${a.name}": ${(err as Error).message}`);
      }
    }
  } catch (err) {
    console.warn(`[warmup] Could not enumerate agents for welcome prewarm: ${(err as Error).message}`);
  }
}

function startKeepAlive(): void {
  const KEEPALIVE_MS = 30_000;
  setInterval(() => {
    void warmConfiguredLlmPools();
  }, KEEPALIVE_MS).unref();
}

server.listen(env.PORT, async () => {
  console.log(`Server running on ${env.SERVER_URL}`);
  void reapStaleCallsAtBoot();
  void warmConfiguredLlmPools();
  void prewarmAllAgentWelcomes();
  startKeepAlive();
  await seedDefaultNumbers().catch((err) => console.error("Seed error:", err.message));
});
