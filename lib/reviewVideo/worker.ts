import os from "os";
import sharp from "sharp";
import db from "@/lib/db";
import { ffmpegPath } from "./ffmpeg";
import { deleteOutputs, renderReviewVideo, type RenderContext, type RenderJob } from "./render";

// The review-video worker: renders queued videos one at a time, outside the
// website process. Start it with `npm run video-worker` (see
// workers/review-video-worker.ts). Run exactly one copy.

const POLL_MS = 5000;
const HEARTBEAT_MS = 30000;

function log(...args: unknown[]) {
  console.log(new Date().toISOString(), ...args);
}

// Waits end early when the worker is asked to stop.
const wakers = new Set<() => void>();
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      wakers.delete(done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    wakers.add(done);
  });
}

type JobRow = RenderJob & {
  output_landscape_key: string | null;
  output_portrait_key: string | null;
  thumbnail_key: string | null;
  subtitles_key?: string | null;
  /** Whether migration 009 (subtitle columns) has been run. */
  hasSubtitleColumns: boolean;
};

async function subtitleColumnsExist(): Promise<boolean> {
  const [rows]: any = await db.execute(
    `SHOW COLUMNS FROM review_videos WHERE Field IN ('subtitles', 'subtitles_key')`
  );
  return rows?.length === 2;
}

/** Thrown when an editor cancels the render from the website. */
class RenderCancelled extends Error {}

async function currentStatus(videoId: number): Promise<string | null> {
  const [rows]: any = await db.execute(`SELECT status FROM review_videos WHERE id = ?`, [videoId]);
  return rows?.[0]?.status ?? null;
}

/** Any render left "rendering" when the worker starts was cut off by a crash or restart. */
async function failInterruptedRenders() {
  const [result]: any = await db.execute(
    `UPDATE review_videos
     SET status = 'failed', failed_step = 'render', render_progress = NULL,
         error_message = 'The render was interrupted because the video worker stopped. Render again.'
     WHERE status = 'rendering'`
  );
  if (result.affectedRows) log(`Marked ${result.affectedRows} interrupted render(s) as failed.`);
}

/** Takes the oldest queued video, if any. Safe if two workers race (only one wins the UPDATE). */
async function claimNextJob(): Promise<JobRow | null> {
  const [queued]: any = await db.execute(
    `SELECT id FROM review_videos WHERE status = 'render_queued' ORDER BY updated_at, id LIMIT 1`
  );
  if (!queued?.length) return null;
  const id = queued[0].id;
  const [claimed]: any = await db.execute(
    `UPDATE review_videos
     SET status = 'rendering', render_started_at = NOW(), render_progress = 'Starting', updated_at = NOW()
     WHERE id = ? AND status = 'render_queued'`,
    [id]
  );
  if (claimed.affectedRows !== 1) return null;
  const hasSubtitleColumns = await subtitleColumnsExist();
  const [rows]: any = await db.execute(
    `SELECT id, post_id, script_json, voice, output_landscape_key, output_portrait_key, thumbnail_key
            ${hasSubtitleColumns ? ", subtitles, subtitles_key" : ""}
     FROM review_videos WHERE id = ?`,
    [id]
  );
  return rows?.[0] ? { ...rows[0], hasSubtitleColumns } : null;
}

async function processJob(job: JobRow, controller: AbortController, isStopping: () => boolean) {
  const started = Date.now();
  log(`Rendering video #${job.id} (article #${job.post_id})`);

  // Writes progress and notices if the editor cancelled (the status is no longer 'rendering').
  const touch = async (message: string | null) => {
    const [result]: any = await db.execute(
      message === null
        ? `UPDATE review_videos SET updated_at = NOW() WHERE id = ? AND status = 'rendering'`
        : `UPDATE review_videos SET render_progress = ?, updated_at = NOW() WHERE id = ? AND status = 'rendering'`,
      message === null ? [job.id] : [message.slice(0, 255), job.id]
    );
    if (result.affectedRows === 0 && (await currentStatus(job.id)) !== "rendering") {
      controller.abort();
      throw new RenderCancelled("The render was cancelled.");
    }
  };

  const ctx: RenderContext = {
    signal: controller.signal,
    voiceSeconds: 0,
    progress: async (message) => {
      controller.signal.throwIfAborted();
      await touch(message);
    },
  };

  // Keeps updated_at fresh during long FFmpeg steps, so the website can tell
  // a slow render from a dead worker, and picks up cancellations.
  const heartbeat = setInterval(() => {
    touch(null).catch((err) => {
      if (!(err instanceof RenderCancelled)) log(`Heartbeat for #${job.id} failed:`, err?.message || err);
    });
  }, HEARTBEAT_MS);

  try {
    const result = await renderReviewVideo(job, ctx);
    const [saved]: any = await db.execute(
      `UPDATE review_videos
       SET status = 'done', render_progress = NULL, rendered_at = NOW(), rendered_hash = ?,
           output_landscape_key = ?, output_portrait_key = ?, thumbnail_key = ?,
           ${job.hasSubtitleColumns ? "subtitles_key = ?," : ""}
           duration_seconds = ?, voice_seconds = voice_seconds + ?,
           failed_step = NULL, error_message = NULL
       WHERE id = ? AND status = 'rendering'`,
      [
        result.scriptHash,
        result.landscapeKey,
        result.portraitKey,
        result.thumbnailKey,
        ...(job.hasSubtitleColumns ? [result.subtitlesKey] : []),
        result.durationSeconds.toFixed(2),
        ctx.voiceSeconds.toFixed(2),
        job.id,
      ]
    );
    const newKeys = [result.landscapeKey, result.portraitKey, result.thumbnailKey, result.subtitlesKey];
    if (saved.affectedRows === 1) {
      // Replace the previous render's files.
      await deleteOutputs(
        [job.output_landscape_key, job.output_portrait_key, job.thumbnail_key, job.subtitles_key].filter(
          (key) => key && !newKeys.includes(key)
        )
      );
      if (!job.hasSubtitleColumns) {
        // Nowhere to record the .srt file yet; don't leave it orphaned in S3.
        await deleteOutputs([result.subtitlesKey]);
        log("Run db/migrations/009_review_video_subtitles.sql to keep subtitle (.srt) files.");
      }
      log(`Finished video #${job.id} in ${Math.round((Date.now() - started) / 1000)} s`);
    } else {
      // Cancelled while uploading: keep the old files, drop the new ones.
      await deleteOutputs(newKeys);
      await recordVoice(job.id, ctx.voiceSeconds);
      log(`Video #${job.id} was cancelled at the end; new files removed.`);
    }
  } catch (err: any) {
    await recordVoice(job.id, ctx.voiceSeconds);
    if (isStopping()) {
      // The worker is being restarted: put the job back in the queue.
      await db.execute(
        `UPDATE review_videos
         SET status = 'render_queued', render_progress = 'Waiting for the video worker (it was restarted)'
         WHERE id = ? AND status = 'rendering'`,
        [job.id]
      );
      log(`Video #${job.id} returned to the queue because the worker is stopping.`);
    } else if (err instanceof RenderCancelled || (controller.signal.aborted && (await currentStatus(job.id)) !== "rendering")) {
      log(`Video #${job.id} was cancelled.`);
    } else {
      log(`Video #${job.id} failed:`, err);
      await db.execute(
        `UPDATE review_videos
         SET status = 'failed', failed_step = 'render', render_progress = NULL, error_message = ?
         WHERE id = ? AND status = 'rendering'`,
        [String(err?.message || err).slice(0, 2000), job.id]
      );
    }
  } finally {
    clearInterval(heartbeat);
  }
}

async function recordVoice(videoId: number, seconds: number) {
  if (seconds <= 0) return;
  try {
    await db.execute(`UPDATE review_videos SET voice_seconds = voice_seconds + ? WHERE id = ?`, [
      seconds.toFixed(2),
      videoId,
    ]);
  } catch (err) {
    log(`Could not record voiceover usage for #${videoId}:`, err);
  }
}

export async function runWorker(): Promise<void> {
  try {
    os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL);
  } catch {
    // Not permitted here; run at normal priority.
  }
  sharp.concurrency(1);

  let stopping = false;
  let current: AbortController | null = null;
  const stop = (signal: string) => {
    if (stopping) return;
    stopping = true;
    log(`${signal} received: stopping the review video worker.`);
    current?.abort();
    Array.from(wakers).forEach((wake) => wake());
  };
  process.on("SIGINT", () => stop("SIGINT"));
  process.on("SIGTERM", () => stop("SIGTERM"));

  log(`Review video worker started. FFmpeg: ${ffmpegPath()}`);
  if (!process.env.OPENAI_API_KEY) log("Warning: OPENAI_API_KEY is not set; renders will fail.");

  // Wait for the database (and migration 008) before taking jobs.
  while (!stopping) {
    try {
      await failInterruptedRenders();
      break;
    } catch (err: any) {
      log(
        err?.code === "ER_BAD_FIELD_ERROR" || err?.code === "ER_NO_SUCH_TABLE"
          ? "The review_videos table is missing columns. Run db/migrations/007 and 008. Retrying in 60 s."
          : `Database not ready (${err?.code || err?.message}). Retrying in 60 s.`
      );
      await sleep(60000);
    }
  }

  while (!stopping) {
    let job: JobRow | null = null;
    try {
      job = await claimNextJob();
    } catch (err: any) {
      log("Could not check the render queue:", err?.code || err?.message || err);
      await sleep(30000);
      continue;
    }
    if (!job) {
      await sleep(POLL_MS);
      continue;
    }
    current = new AbortController();
    try {
      await processJob(job, current, () => stopping);
    } catch (err) {
      // Usually a lost database connection while recording the result.
      log(`Could not finish handling video #${job.id}:`, err);
      await sleep(POLL_MS);
    }
    current = null;
  }

  await db.end().catch(() => {});
  log("Review video worker stopped.");
}
