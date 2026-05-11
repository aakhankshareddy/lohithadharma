import Queue from "bull";
import { env } from "../config/env.js";

const isTls = env.REDIS_URL.startsWith("rediss://");

export const callQueue = new Queue("call-attempts", env.REDIS_URL, {
  redis: {
    tls: isTls ? {} : undefined,
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
  },
});
