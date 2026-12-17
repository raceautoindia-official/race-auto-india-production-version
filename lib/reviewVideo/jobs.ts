import db from "@/lib/db";
import { loadArticleForVideo } from "./article";
import { ensureVideoWorker } from "./autostart";
import { runResearch } from "./research";
import { runScript } from "./script";
import { friendlyError, usageFromError, type UsageTotals } from "./claude";
import {
  DEFAULT_VOICE,
  isLengthPreset,
  parseKeywords,
  parseMediaPlan,
  type MediaItem,
  type ResearchResult,
  type Speed,
  type SyncMode,
} from "./types";

/**
 * Background steps for review videos.
 *
 * A step is started by an API request and keeps running after the response is
 * sent (the site runs as a long-lived Node server). Progress lives in the
 * review_videos row, which the editor page polls. If the server restarts mid-step,
 * markIfInterrupted() turns the stuck row into a retryable failure.
 *
 * A video made with "Create video" runs straight through: research, script,
 * then it is queued for rendering, with no stops. Web facts are always used as
 * found; the editor sees each one and its source next to the script.
 */

type Step = "research" | "script";

// Shared across route bundles in the same process.
const g = globalThis as unknown as { __reviewVideoJobs?: Set<number>; __reviewVideoThenRender?: Set<number> };
const running: Set<number> = g.__reviewVideoJobs ?? (g.__reviewVideoJobs = new Set<number>());
/** Videos whose running job goes on to render once the script is written. */
const thenRender: Set<number> = g.__reviewVideoThenRender ?? (g.__reviewVideoThenRender = new Set<number>());

const STALE_MINUTES = 20;
const RENDER_STALE_MINUTES = 5;

export function isJobRunning(videoId: number): boolean {
  return running.has(videoId);
}

/** True while a one-click job runs for this video (it renders after the script). */
export function rendersWhenScripted(videoId: number): boolean {
  return thenRender.has(videoId);
}

/** Researches, writes the script and, with render: true, queues the render too. */
export function startResearchJob(videoId: number, options: { render?: boolean } = {}) {
  launch(videoId, "research", options.render === true);
}

/** Writes the script and, with render: true, queues the render too. */
export function startScriptJob(videoId: number, options: { render?: boolean } = {}) {
  launch(videoId, "script", options.render === true);
}

function launch(videoId: number, firstStep: Step, render: boolean) {
  if (running.has(videoId)) return;
  running.add(videoId);
  if (render) thenRender.add(videoId);
  const ctx = { step: firstStep };
  const work = firstStep === "research" ? researchStep(videoId, ctx) : scriptStep(videoId, ctx);
  work
    .catch(async (err) => {
      console.error(`Review video ${videoId}: ${ctx.step} step failed:`, err);
      const usage = usageFromError(err);
      try {
        if (usage) await recordUsage(videoId, usage);
        await db.execute(
          `UPDATE review_videos SET status = 'failed', failed_step = ?, error_message = ? WHERE id = ?`,
          [ctx.step, friendlyError(err), videoId]
        );
      } catch (dbErr) {
        console.error(`Review video ${videoId}: could not record failure:`, dbErr);
      }
    })
    .finally(() => {
      running.delete(videoId);
      thenRender.delete(videoId);
    });
}

async function loadRow(videoId: number) {
  // SELECT * so the media columns are read when migration 010 has been run.
  const [rows]: any = await db.execute(`SELECT * FROM review_videos WHERE id = ?`, [videoId]);
  const row = rows?.[0];
  if (!row) throw new Error("This video record no longer exists.");
  return row;
}

/** The editor's uploads saved with a video (none before migration 010). */
export function mediaOf(row: { media_json?: unknown }): MediaItem[] {
  return parseMediaPlan(parseJson<unknown>(row.media_json)).items;
}

/** Seconds the editor set for the comparison card (Competitor total with no files), or null. */
export function comparisonSecondsOf(row: { media_json?: unknown }): number | null {
  return parseMediaPlan(parseJson<unknown>(row.media_json)).comparisonSeconds;
}

/** How the voice and the set seconds of scenes are kept in step (default "fit"). */
export function syncModeOf(row: { media_json?: unknown }): SyncMode {
  return parseMediaPlan(parseJson<unknown>(row.media_json)).syncMode;
}

/** How fast the voice reads (default "normal"). */
export function voiceSpeedOf(row: { media_json?: unknown }): Speed {
  return parseMediaPlan(parseJson<unknown>(row.media_json)).voiceSpeed;
}

/** How often the picture changes: fewer or more scenes (default "normal"). */
export function pictureSpeedOf(row: { media_json?: unknown }): Speed {
  return parseMediaPlan(parseJson<unknown>(row.media_json)).pictureSpeed;
}

async function recordUsage(videoId: number, usage: UsageTotals) {
  await db.execute(
    `UPDATE review_videos
     SET input_tokens = input_tokens + ?, output_tokens = output_tokens + ?, web_searches = web_searches + ?
     WHERE id = ?`,
    [usage.input, usage.output, usage.searches, videoId]
  );
}

export function parseJson<T>(value: unknown): T | null {
  if (typeof value !== "string" || !value) return null;
  try {
    return JSON.parse(value) as T;
  } catch {
    return null;
  }
}

async function researchStep(videoId: number, ctx: { step: Step }) {
  ctx.step = "research";
  const row = await loadRow(videoId);
  const article = await loadArticleForVideo(Number(row.post_id));
  if (!article) throw new Error("The article for this video no longer exists.");
  const preset = isLengthPreset(row.length_preset) ? row.length_preset : "standard";

  const competitorNotes = mediaOf(row)
    .filter((item) => item.kind === "competitor")
    .map((item) => item.note);
  const { result, usage } = await runResearch(article, preset, { competitorNotes });
  await recordUsage(videoId, usage);

  // Straight on to the script. Web facts are used as found (all approved); the
  // editor sees each fact and its source next to the script.
  await db.execute(
    `UPDATE review_videos
     SET research_json = ?, status = 'scripting', failed_step = NULL, error_message = NULL
     WHERE id = ?`,
    [JSON.stringify(result), videoId]
  );
  await scriptStep(videoId, ctx);
}

async function scriptStep(videoId: number, ctx: { step: Step }) {
  ctx.step = "script";
  const row = await loadRow(videoId);
  const article = await loadArticleForVideo(Number(row.post_id));
  if (!article) throw new Error("The article for this video no longer exists.");
  const preset = isLengthPreset(row.length_preset) ? row.length_preset : "standard";
  const research = parseJson<ResearchResult>(row.research_json);
  const approvedFacts = (research?.facts || []).filter((fact) => fact.approved);

  const { script, usage } = await runScript(
    article,
    preset,
    approvedFacts,
    row.script_instructions ? String(row.script_instructions) : null,
    {
      media: mediaOf(row),
      keywords: parseKeywords(row.keywords),
      comparisonSeconds: comparisonSecondsOf(row),
      syncMode: syncModeOf(row),
      voiceSpeed: voiceSpeedOf(row),
      pictureSpeed: pictureSpeedOf(row),
    }
  );
  await recordUsage(videoId, usage);

  const json = JSON.stringify(script);
  if (thenRender.has(videoId) && (await saveScriptAndQueueRender(videoId, json))) {
    await ensureVideoWorker();
    return;
  }
  await db.execute(
    `UPDATE review_videos
     SET script_json = ?, status = 'script_ready', failed_step = NULL, error_message = NULL
     WHERE id = ?`,
    [json, videoId]
  );
}

/**
 * One-click videos: saves the script and queues the render with the voice picked
 * on the Create video form (the default voice if none was saved). False if
 * rendering isn't set up yet (migration 008 not run); the video
 * then stops at the script.
 */
async function saveScriptAndQueueRender(videoId: number, json: string): Promise<boolean> {
  try {
    const [result]: any = await db.execute(
      `UPDATE review_videos
       SET script_json = ?, status = 'render_queued', voice = COALESCE(voice, ?),
           render_progress = 'Starting the video worker', failed_step = NULL, error_message = NULL
       WHERE id = ?`,
      [json, DEFAULT_VOICE, videoId]
    );
    return result.affectedRows === 1;
  } catch (err: any) {
    if (err?.code === "ER_BAD_FIELD_ERROR") return false;
    throw err;
  }
}

/**
 * If a row says a step is in progress but no job is running for it in this
 * process and it hasn't changed for STALE_MINUTES, the server most likely
 * restarted mid-step. Mark it failed so the editor can retry.
 */
export async function markIfInterrupted(videoId: number) {
  if (!running.has(videoId)) {
    await db.execute(
      `UPDATE review_videos
       SET failed_step = CASE status WHEN 'researching' THEN 'research' ELSE 'script' END,
           status = 'failed',
           error_message = 'This step was interrupted, probably by a server restart. Retry it.'
       WHERE id = ?
         AND status IN ('researching', 'scripting')
         AND updated_at < (NOW() - INTERVAL ${STALE_MINUTES} MINUTE)`,
      [videoId]
    );
  }
  // Renders run in the separate video worker, which touches the row every 30
  // seconds. No heartbeat for RENDER_STALE_MINUTES means the worker died.
  await db.execute(
    `UPDATE review_videos
     SET failed_step = 'render',
         status = 'failed',
         error_message = 'The video worker stopped during this render. Render again.'
     WHERE id = ?
       AND status = 'rendering'
       AND updated_at < (NOW() - INTERVAL ${RENDER_STALE_MINUTES} MINUTE)`,
    [videoId]
  );
}
