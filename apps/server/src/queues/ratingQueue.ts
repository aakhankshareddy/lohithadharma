import Queue from "bull";
import { env } from "../config/env.js";

export interface RatingJobData {
  callId: string;
}

const isTls = env.REDIS_URL.startsWith("rediss://");

export const ratingQueue = new Queue<RatingJobData>("call-ratings", env.REDIS_URL, {
  redis: {
    tls: isTls ? {} : undefined,
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
  },
});
