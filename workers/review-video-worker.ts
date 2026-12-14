/**
 * Review-video render worker.
 *
 * Renders review videos queued from Admin > AI Powered > Review Videos. It runs
 * as its own process next to the website, so rendering never slows the site.
 * Run exactly one copy, from the project folder:
 *
 *   npm run video-worker
 *
 * On the server, keep it running with PM2:
 *
 *   pm2 start npm --name review-video-worker -- run video-worker
 *   pm2 save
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
