import os from "os";
import sharp from "sharp";
import type { PoolConnection } from "mysql2/promise";
import db from "@/lib/db";
import { WORKER_LOCK } from "./autostart";
import { emptyUsage, type UsageTotals } from "./claude";
import { ffmpegPath } from "./ffmpeg";
import { deleteOutputs, renderReviewVideo, type RenderContext, type RenderJob } from "./render";

// The review-video worker: renders queued videos one at a time, outside the
// website process. The website starts it when a video is queued (see
// autostart.ts); it can also be kept running with PM2 (see
// workers/review-video-worker.ts). A MySQL lock lets only one copy render.

const POLL_MS = 5000;
const HEARTBEAT_MS = 30000;
/** Started by the website (autostart.ts) rather than kept running with PM2. */
const STARTED_BY_WEBSITE = process.env.REVIEW_VIDEO_WORKER_AUTO === "1";
/** A worker started by the website stops after this long with nothing to render. */
const IDLE_EXIT_MS = 2 * 60 * 1000;
/** How often an idle worker looks for renders whose worker died. */
const SWEEP_MS = 60 * 1000;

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

/** Thrown when an editor cancels the render from the website. */
class RenderCancelled extends Error {}

async function currentStatus(videoId: number): Promise<string | null> {
  const [rows]: any = await db.execute(`SELECT status FROM review_videos WHERE id = ?`, [videoId]);
  return rows?.[0]?.status ?? null;
}

/**
 * Fails renders cut off by a crash or restart. A live worker touches its row
 * every 30 seconds, so only rows left untouched for 2 minutes count.
 */
async function failInterruptedRenders() {
  const [result]: any = await db.execute(
    `UPDATE review_videos
     SET status = 'failed', failed_step = 'render', render_progress = NULL,
         error_message = 'The render was interrupted because the video worker stopped. Render again.'
     WHERE status = 'rendering' AND updated_at < (NOW() - INTERVAL 2 MINUTE)`
  );
  if (result.affectedRows) log(`Marked ${result.affectedRows} interrupted render(s) as failed.`);
}

async function hasQueuedJob(): Promise<boolean> {
  const [rows]: any = await db.execute(
    `SELECT id FROM review_videos WHERE status = 'render_queued' LIMIT 1`
  );
  return rows?.length > 0;
}

/**
 * The worker lock (WORKER_LOCK), held on its own database connection for as
 * long as this worker runs. MySQL frees it when the connection closes, so a
 * crashed worker never leaves it taken.
 */
class WorkerLock {
  private conn: PoolConnection | null = null;

  get held(): boolean {
    return this.conn !== null;
  }

  /** Takes the lock if no other worker has it. */
  async take(): Promise<boolean> {
    if (this.conn) return true;
    const conn = await db.getConnection();
    try {
      const [rows]: any = await conn.query(`SELECT GET_LOCK(?, 0) AS got`, [WORKER_LOCK]);
      if (Number(rows?.[0]?.got) === 1) {
        this.conn = conn;
        return true;
      }
      conn.release();
      return false;
    } catch (err) {
      conn.destroy();
      throw err;
    }
  }

  /** Keeps the lock's connection alive; notes it if the lock was lost with the connection. */
  async keepAlive(): Promise<void> {
    const conn = this.conn;
    if (!conn) return;
    try {
      const [rows]: any = await conn.query(`SELECT IS_USED_LOCK(?) = CONNECTION_ID() AS mine`, [
        WORKER_LOCK,
      ]);
      if (Number(rows?.[0]?.mine) === 1) return;
    } catch {
      // The connection dropped, and the lock with it.
    }
    if (this.conn !== conn) return;
    this.conn = null;
    conn.destroy();
    log("Lost the worker lock (the database connection dropped).");
  }

  async release(): Promise<void> {
    const conn = this.conn;
    if (!conn) return;
    this.conn = null;
    try {
      await conn.query(`SELECT RELEASE_LOCK(?)`, [WORKER_LOCK]);
    } catch {
      // Closing the connection frees it anyway.
    }
    conn.destroy();
  }
}

/**
 * Takes the worker lock. A worker started by the website gives up if another
 * worker has it; one kept running with PM2 waits and takes over when the other
 * stops. Returns false if this worker should stop.
 */
async function takeLock(lock: WorkerLock, isStopping: () => boolean): Promise<boolean> {
  let waiting = false;
  while (!isStopping()) {
    try {
      if (await lock.take()) {
        if (waiting) log("The other video worker stopped; this one takes over.");
        return true;
      }
      if (STARTED_BY_WEBSITE) {
        log("Another video worker is already running, so this one is not needed.");
        return false;
      }
      if (!waiting) log("Another video worker is running. This one will take over when it stops.");
      waiting = true;
    } catch (err: any) {
      if (STARTED_BY_WEBSITE) throw err;
      log(`Database not ready (${err?.code || err?.message}). Retrying in 60 s.`);
      await sleep(60000);
      continue;
    }
    await sleep(POLL_MS * 3);
  }
  return false;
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
  // SELECT * picks up the columns of later migrations (subtitles: 009, uploads: 010) once they are run.
  const [rows]: any = await db.execute(`SELECT * FROM review_videos WHERE id = ?`, [id]);
  const row = rows?.[0];
  if (!row) return null;
  return { ...row, hasSubtitleColumns: "subtitles" in row && "subtitles_key" in row };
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

  const usage = emptyUsage();
  const ctx: RenderContext = {
    signal: controller.signal,
    voiceSeconds: 0,
    usage,
    progress: async (message) => {
      controller.signal.throwIfAborted();
      await touch(message);
    },
    // Lines shortened for "Exact seconds". The script can't be edited while rendering.
    saveScript: async (json) => {
      controller.signal.throwIfAborted();
      await db.execute(`UPDATE review_videos SET script_json = ? WHERE id = ? AND status = 'rendering'`, [json, job.id]);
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
           input_tokens = input_tokens + ?, output_tokens = output_tokens + ?,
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
        usage.input,
        usage.output,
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
      await recordVoice(job.id, ctx.voiceSeconds, usage);
      log(`Video #${job.id} was cancelled at the end; new files removed.`);
    }
  } catch (err: any) {
    await recordVoice(job.id, ctx.voiceSeconds, usage);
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

/** Adds what a render that didn't finish used: voiceover seconds and Claude tokens (lines shortened). */
async function recordVoice(videoId: number, seconds: number, usage: UsageTotals) {
  if (seconds > 0) {
    try {
      await db.execute(`UPDATE review_videos SET voice_seconds = voice_seconds + ? WHERE id = ?`, [
        seconds.toFixed(2),
        videoId,
      ]);
    } catch (err) {
      log(`Could not record voiceover usage for #${videoId}:`, err);
    }
  }
  if (usage.input > 0 || usage.output > 0) {
    try {
      await db.execute(
        `UPDATE review_videos SET input_tokens = input_tokens + ?, output_tokens = output_tokens + ? WHERE id = ?`,
        [usage.input, usage.output, videoId]
      );
    } catch (err) {
      log(`Could not record Claude usage for #${videoId}:`, err);
    }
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
  const isStopping = () => stopping;

  log(`Review video worker started${STARTED_BY_WEBSITE ? " by the website" : ""}. FFmpeg: ${ffmpegPath()}`);
  if (!process.env.OPENAI_API_KEY) log("Warning: OPENAI_API_KEY is not set; renders will fail.");

  const lock = new WorkerLock();
  // Keeps the lock's connection alive, also during long renders.
  const keepAlive = setInterval(() => void lock.keepAlive(), HEARTBEAT_MS);
  try {
    if (!(await takeLock(lock, isStopping))) return;

    // Wait for the database (and migration 008) before taking jobs.
    while (!stopping) {
      try {
        await failInterruptedRenders();
        break;
      } catch (err: any) {
        const problem =
          err?.code === "ER_BAD_FIELD_ERROR" || err?.code === "ER_NO_SUCH_TABLE"
            ? "The review_videos table is missing columns. Run db/migrations/007 and 008."
            : `Database not ready (${err?.code || err?.message}).`;
        if (STARTED_BY_WEBSITE) throw new Error(problem);
        log(`${problem} Retrying in 60 s.`);
        await sleep(60000);
      }
    }

    let idleSince = Date.now();
    let lastSweep = Date.now();
    while (!stopping) {
      if (!lock.held && !(await takeLock(lock, isStopping))) break;
      let job: JobRow | null = null;
      try {
        job = await claimNextJob();
        if (!job && Date.now() - lastSweep >= SWEEP_MS) {
          lastSweep = Date.now();
          await failInterruptedRenders();
        }
      } catch (err: any) {
        if (STARTED_BY_WEBSITE) throw err;
        log("Could not check the render queue:", err?.code || err?.message || err);
        await sleep(30000);
        continue;
      }
      if (!job) {
        if (STARTED_BY_WEBSITE && Date.now() - idleSince >= IDLE_EXIT_MS) {
          // Let go of the lock before a last look at the queue: a video queued
          // after that finds the lock free, so the website starts a new worker.
          await lock.release();
          if (!(await hasQueuedJob())) {
            log("Nothing left to render. Stopping until the next video is queued.");
            break;
          }
          idleSince = Date.now();
          continue; // takes the lock again at the top, unless another worker has it now
        }
        await sleep(POLL_MS);
        continue;
      }
      current = new AbortController();
      try {
        await processJob(job, current, isStopping);
      } catch (err) {
        // Usually a lost database connection while recording the result.
        log(`Could not finish handling video #${job.id}:`, err);
        await sleep(POLL_MS);
      }
      current = null;
      idleSince = Date.now();
    }
  } finally {
    clearInterval(keepAlive);
    await lock.release();
    await db.end().catch(() => {});
    log("Review video worker stopped.");
  }
}
