import db from "@/lib/db";
import { loadArticleForVideo } from "./article";
import { runResearch } from "./research";
import { runScript } from "./script";
import { friendlyError, usageFromError, type UsageTotals } from "./claude";
import { isLengthPreset, type ResearchResult } from "./types";

/**
 * Background steps for review videos.
 *
 * A step is started by an API request and keeps running after the response is
 * sent (the site runs as a long-lived Node server). Progress lives in the
 * review_videos row, which the editor page polls. If the server restarts mid-step,
 * markIfInterrupted() turns the stuck row into a retryable failure.
 */

type Step = "research" | "script";

// Shared across route bundles in the same process.
const g = globalThis as unknown as { __reviewVideoJobs?: Set<number> };
const running: Set<number> = g.__reviewVideoJobs ?? (g.__reviewVideoJobs = new Set<number>());

const STALE_MINUTES = 20;
const RENDER_STALE_MINUTES = 5;

export function isJobRunning(videoId: number): boolean {
  return running.has(videoId);
}

export function startResearchJob(videoId: number) {
  launch(videoId, "research");
}

export function startScriptJob(videoId: number) {
  launch(videoId, "script");
}

function launch(videoId: number, firstStep: Step) {
  if (running.has(videoId)) return;
  running.add(videoId);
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
    .finally(() => running.delete(videoId));
}

async function loadRow(videoId: number) {
  const [rows]: any = await db.execute(
    `SELECT id, post_id, length_preset, research_json, script_instructions
     FROM review_videos WHERE id = ?`,
    [videoId]
  );
  const row = rows?.[0];
  if (!row) throw new Error("This video record no longer exists.");
  return row;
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

  const { result, usage } = await runResearch(article, preset);
  await recordUsage(videoId, usage);

  if (result.facts.length > 0) {
    // Wait for an editor to approve the web facts.
    await db.execute(
      `UPDATE review_videos
       SET research_json = ?, status = 'facts_ready', failed_step = NULL, error_message = NULL
       WHERE id = ?`,
      [JSON.stringify(result), videoId]
    );
    return;
  }

  // Nothing to approve: go straight on to the script.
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
    row.script_instructions ? String(row.script_instructions) : null
  );
  await recordUsage(videoId, usage);

  await db.execute(
    `UPDATE review_videos
     SET script_json = ?, status = 'script_ready', failed_step = NULL, error_message = NULL
     WHERE id = ?`,
    [JSON.stringify(script), videoId]
  );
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
