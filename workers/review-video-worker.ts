/**
 * Review-video render worker.
 *
 * Renders review videos queued from Admin > AI Powered > Review Videos. It runs
 * as its own process next to the website, so rendering never slows the site.
 *
 * Nobody has to start it: the website starts it when a video is queued, and it
 * stops by itself after two idle minutes (lib/reviewVideo/autostart.ts).
 * To keep one running all the time instead, use PM2 from the project folder:
 *
 *   pm2 start npm --name review-video-worker -- run video-worker
 *   pm2 save
 *
 * Only one worker renders at a time (a MySQL lock); an extra copy waits or exits.
 *
 * It reads the same .env files as the website (OPENAI_API_KEY, AWS_S3_*,
 * NEXT_PUBLIC_S3_BUCKET_URL; optional FFMPEG_PATH).
 */
import { loadEnvConfig } from "@next/env";

// Load .env before the database and S3 modules read process.env.
loadEnvConfig(process.cwd());

import("../lib/reviewVideo/worker")
  .then(({ runWorker }) => runWorker())
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("Review video worker crashed:", err);
    process.exit(1);
  });
