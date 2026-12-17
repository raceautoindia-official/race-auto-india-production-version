export const dynamic = "force-dynamic";
import db from "@/lib/db";
import { requireAdminPermission } from "@/lib/adminAuth";
import { loadArticleForVideo } from "@/lib/reviewVideo/article";
import { ensureVideoWorker, workerProblem } from "@/lib/reviewVideo/autostart";
import { estimateCostUsd } from "@/lib/reviewVideo/claude";
import {
  comparisonSecondsOf,
  isJobRunning,
  markIfInterrupted,
  mediaOf,
  parseJson,
  pictureSpeedOf,
  rendersWhenScripted,
  startResearchJob,
  startScriptJob,
  syncModeOf,
  voiceSpeedOf,
} from "@/lib/reviewVideo/jobs";
import { publicUrl, scriptHash } from "@/lib/reviewVideo/outputs";
import {
  DEFAULT_VOICE,
  TTS_USD_PER_MINUTE,
  isSpeed,
  isSyncMode,
  isTtsVoice,
  mediaPlanJson,
  normalizeScript,
  parseKeywords,
  parseMediaPlan,
  type ResearchResult,
  type VideoScript,
} from "@/lib/reviewVideo/types";
import { NextRequest, NextResponse } from "next/server";

type Params = { params: { id: string } };

function videoIdFrom(params: Params["params"]): number | null {
  const id = Number(params.id);
  return Number.isInteger(id) && id > 0 ? id : null;
}

async function loadVideo(videoId: number) {
  const [rows]: any = await db.execute(
    `SELECT *, TIMESTAMPDIFF(SECOND, updated_at, NOW()) AS seconds_since_update
     FROM review_videos WHERE id = ?`,
    [videoId]
  );
  return rows?.[0] || null;
}

const BUSY_STATUSES = ["researching", "scripting", "render_queued", "rendering"];

/** The script can be edited (and rendered) once written, after a render, or after a failed render. */
function canEditScript(row: any): boolean {
  return (
    row.status === "script_ready" ||
    row.status === "done" ||
    (row.status === "failed" && row.failed_step === "render")
  );
}

/** True if the row's videos were made from its current script. */
function outputsCurrent(row: any): boolean {
  return !!row.output_landscape_key && !!row.rendered_hash && row.rendered_hash === scriptHash(row.script_json);
}

const EDITABLE_SQL = `(status IN ('script_ready', 'done') OR (status = 'failed' AND failed_step = 'render'))`;
const MIGRATION_008 = "Run db/migrations/008_review_video_render.sql first.";

/** GET /api/admin/review-videos/:id - the video, its article and photos. */
export async function GET(req: NextRequest, { params }: Params) {
  const auth = await requireAdminPermission(req, "ai_powered");
  if ("denied" in auth) return auth.denied;
  const videoId = videoIdFrom(params);
  if (!videoId) return NextResponse.json({ error: "Invalid id" }, { status: 400 });

  try {
    await markIfInterrupted(videoId);
    const row = await loadVideo(videoId);
    if (!row) return NextResponse.json({ error: "Video not found" }, { status: 404 });
    // A queued render needs a worker; start one if none is running.
    if (row.status === "render_queued") await ensureVideoWorker();

    const article = await loadArticleForVideo(Number(row.post_id));
    const [versions]: any = await db.execute(
      `SELECT id, status, length_preset, created_at FROM review_videos
       WHERE post_id = ? ORDER BY id DESC LIMIT 20`,
      [row.post_id]
    );

    const site = (process.env.NEXT_PUBLIC_SITE_URL || "").replace(/\/$/, "");
    const voiceSeconds = Number(row.voice_seconds || 0);
    return NextResponse.json({
      video: {
        id: row.id,
        post_id: row.post_id,
        status: row.status,
        length_preset: row.length_preset,
        research: parseJson<ResearchResult>(row.research_json),
        script: parseJson<VideoScript>(row.script_json),
        script_instructions: row.script_instructions || "",
        // The editor's own photos and clips, and keywords (migration 010).
        media_available: "media_json" in row,
        media: mediaOf(row).map((item) => ({
          ...item,
          url: publicUrl(item.key),
          thumb_url: publicUrl(item.thumb_key),
        })),
        keywords: parseKeywords(row.keywords),
        comparison_seconds: comparisonSecondsOf(row),
        // How the voice and set seconds are kept in step, and the pace (saved with the uploads, migration 010).
        sync_mode: syncModeOf(row),
        voice_speed: voiceSpeedOf(row),
        picture_speed: pictureSpeedOf(row),
        failed_step: row.failed_step,
        error_message: row.error_message,
        usage: {
          input_tokens: row.input_tokens,
          output_tokens: row.output_tokens,
          web_searches: row.web_searches,
        },
        cost_usd: estimateCostUsd(row.input_tokens, row.output_tokens, row.web_searches),
        running: isJobRunning(videoId),
        // A one-click video: the render starts by itself once the script is written.
        renders_when_scripted: rendersWhenScripted(videoId),
        created_at: row.created_at,
        updated_at: row.updated_at,
        // Rendering (migration 008). These stay empty until it has been run.
        render_available: "voice_seconds" in row,
        voice: row.voice ?? null,
        // Subtitles (migration 009). Without it, subtitles are always burned in.
        subtitles: row.subtitles == null ? true : Number(row.subtitles) === 1,
        subtitles_setting_available: "subtitles" in row,
        render_progress: row.render_progress ?? null,
        rendered_at: row.rendered_at ?? null,
        duration_seconds: row.duration_seconds != null ? Number(row.duration_seconds) : null,
        outputs: row.output_landscape_key
          ? {
              landscape: publicUrl(row.output_landscape_key),
              portrait: publicUrl(row.output_portrait_key),
              thumbnail: publicUrl(row.thumbnail_key),
              subtitles: publicUrl(row.subtitles_key),
            }
          : null,
        outputs_current: outputsCurrent(row),
        voice_cost_usd: (voiceSeconds / 60) * TTS_USD_PER_MINUTE,
        seconds_since_update: Number(row.seconds_since_update || 0),
        // Why the video worker could not start, while a render waits for it.
        worker_problem: row.status === "render_queued" ? workerProblem() : null,
      },
      article: article
        ? {
            id: article.id,
            title: article.title,
            url: `${site}/post/${article.slug}`,
            images: article.images,
          }
        : null,
      versions,
    });
  } catch (err: any) {
    if (err?.code === "ER_NO_SUCH_TABLE") {
      return NextResponse.json(
        { error: "Run db/migrations/007_review_videos.sql first." },
        { status: 409 }
      );
    }
    console.error("review video load failed:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

/**
 * PATCH /api/admin/review-videos/:id
 * Body is one action:
 *   { action: "approve_facts", approved_ids: string[] }   facts_ready -> scripting
 *   { action: "save_script", script }                      saves edits (script_ready, done or failed render)
 *   { action: "regenerate_script", instructions?: string, picture_speed? } -> scripting
 *   { action: "redo_research" }                            -> researching (clears the script)
 *   { action: "render", voice, subtitles, sync?, voice_speed? } -> render_queued (starts the video worker if needed)
 *   { action: "cancel_render" }                            render_queued/rendering -> back to the script
 */
export async function PATCH(req: NextRequest, { params }: Params) {
  const auth = await requireAdminPermission(req, "ai_powered");
  if ("denied" in auth) return auth.denied;
  const videoId = videoIdFrom(params);
  if (!videoId) return NextResponse.json({ error: "Invalid id" }, { status: 400 });

  let body: any;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  try {
    const row = await loadVideo(videoId);
    if (!row) return NextResponse.json({ error: "Video not found" }, { status: 404 });

    const busy = isJobRunning(videoId) || BUSY_STATUSES.includes(row.status);
    // A video that was never made is still in its one-click run: retrying a
    // failed research or script step (or approving facts left from before) goes
    // on to render it. A new script asked for from the script editor waits for
    // the Render button, as does anything after a cancelled render.
    const render =
      !row.output_landscape_key &&
      (row.status === "facts_ready" || (row.status === "failed" && row.failed_step !== "render"));
    const conflict = (message: string) => NextResponse.json({ error: message }, { status: 409 });
    const needsKey = () =>
      !process.env.ANTHROPIC_API_KEY
        ? NextResponse.json(
            { error: "ANTHROPIC_API_KEY is not set in the server's .env file." },
            { status: 503 }
          )
        : null;

    // Moves the row to a running status only if no step is running, so two
    // clicks can't start the same step twice.
    const claim = async (setSql: string, values: any[]) => {
      const [result]: any = await db.execute(
        `UPDATE review_videos SET ${setSql}, failed_step = NULL, error_message = NULL
         WHERE id = ? AND status NOT IN ('researching', 'scripting', 'render_queued', 'rendering')`,
        [...values, videoId]
      );
      return result.affectedRows === 1;
    };

    switch (body?.action) {
      case "approve_facts": {
        if (row.status !== "facts_ready") return conflict("There are no facts waiting for approval.");
        const missingKey = needsKey();
        if (missingKey) return missingKey;
        const research = parseJson<ResearchResult>(row.research_json);
        if (!research) return conflict("This video has no research results.");
        const approved = new Set(
          (Array.isArray(body.approved_ids) ? body.approved_ids : []).map(String)
        );
        research.facts = research.facts.map((fact) => ({
          ...fact,
          approved: approved.has(fact.id),
        }));
        if (!(await claim(`research_json = ?, status = 'scripting'`, [JSON.stringify(research)]))) {
          return conflict("A step is already running for this video.");
        }
        startScriptJob(videoId, { render });
        return NextResponse.json({ ok: true });
      }

      case "save_script": {
        if (!canEditScript(row)) return conflict("The script can't be edited right now.");
        const article = await loadArticleForVideo(Number(row.post_id));
        let script: VideoScript;
        try {
          script = normalizeScript(body.script, article?.images.length ?? 0, mediaOf(row));
        } catch (err: any) {
          return NextResponse.json({ error: err.message }, { status: 400 });
        }
        const json = JSON.stringify(script);
        // Stays 'done' only while the saved script still matches the rendered videos.
        const status = outputsCurrent({ ...row, script_json: json }) ? "done" : "script_ready";
        const [result]: any = await db.execute(
          `UPDATE review_videos SET script_json = ?, status = ?, failed_step = NULL, error_message = NULL
           WHERE id = ? AND ${EDITABLE_SQL}`,
          [json, status, videoId]
        );
        if (result.affectedRows !== 1) {
          return conflict("This video changed while you were editing. Reload the page.");
        }
        return NextResponse.json({ ok: true, script });
      }

      case "regenerate_script": {
        if (busy) return conflict("A step is already running for this video.");
        if (row.status === "facts_ready") return conflict("Approve the facts first.");
        if (!row.research_json) return conflict("Run the research first.");
        const missingKey = needsKey();
        if (missingKey) return missingKey;
        const instructions =
          typeof body.instructions === "string" ? body.instructions.trim().slice(0, 2000) : "";
        const sets = ["script_instructions = ?", "status = 'scripting'"];
        const values: unknown[] = [instructions || null];
        // The picture speed is kept with the uploads (media_json, migration 010); rewritten only when it changes.
        if ("media_json" in row && isSpeed(body.picture_speed) && body.picture_speed !== pictureSpeedOf(row)) {
          const plan = parseMediaPlan(parseJson<unknown>(row.media_json));
          sets.push("media_json = ?");
          values.push(mediaPlanJson({ ...plan, pictureSpeed: body.picture_speed }));
        }
        if (!(await claim(sets.join(", "), values))) {
          return conflict("A step is already running for this video.");
        }
        startScriptJob(videoId, { render });
        return NextResponse.json({ ok: true });
      }

      case "redo_research": {
        if (busy) return conflict("A step is already running for this video.");
        const missingKey = needsKey();
        if (missingKey) return missingKey;
        if (
          !(await claim(
            `research_json = NULL, script_json = NULL, script_instructions = NULL, status = 'researching'`,
            []
          ))
        ) {
          return conflict("A step is already running for this video.");
        }
        startResearchJob(videoId, { render });
        return NextResponse.json({ ok: true });
      }

      case "render": {
        if (busy) return conflict("A step is already running for this video.");
        if (!canEditScript(row) || !row.script_json) return conflict("Finish the script before rendering.");
        if (!("voice_seconds" in row)) return conflict(MIGRATION_008);
        if (!process.env.OPENAI_API_KEY) {
          return NextResponse.json(
            { error: "OPENAI_API_KEY is not set in the server's .env file." },
            { status: 503 }
          );
        }
        const voice = isTtsVoice(body.voice) ? body.voice : DEFAULT_VOICE;
        const subtitles = body.subtitles === false ? 0 : 1;
        const hasSubtitleSetting = "subtitles" in row;
        // The sync mode and voice speed are kept with the uploads (media_json, migration 010); rewritten only when they change.
        let mediaJson: string | null | undefined;
        if ("media_json" in row) {
          const plan = parseMediaPlan(parseJson<unknown>(row.media_json));
          const syncMode = isSyncMode(body.sync) ? body.sync : plan.syncMode;
          const voiceSpeed = isSpeed(body.voice_speed) ? body.voice_speed : plan.voiceSpeed;
          if (syncMode !== plan.syncMode || voiceSpeed !== plan.voiceSpeed) {
            mediaJson = mediaPlanJson({ ...plan, syncMode, voiceSpeed });
          }
        }
        const sets = ["status = 'render_queued'", "voice = ?"];
        const values: unknown[] = [voice];
        if (hasSubtitleSetting) {
          sets.push("subtitles = ?");
          values.push(subtitles);
        }
        if (mediaJson !== undefined) {
          sets.push("media_json = ?");
          values.push(mediaJson);
        }
        const [result]: any = await db.execute(
          `UPDATE review_videos
           SET ${sets.join(", ")},
               render_progress = 'Starting the video worker', failed_step = NULL, error_message = NULL
           WHERE id = ? AND ${EDITABLE_SQL}`,
          [...values, videoId]
        );
        if (result.affectedRows !== 1) return conflict("This video changed. Reload the page.");
        await ensureVideoWorker();
        return NextResponse.json({ ok: true });
      }

      case "cancel_render": {
        if (row.status !== "render_queued" && row.status !== "rendering") {
          return conflict("No render is waiting or running.");
        }
        // The worker notices within 30 seconds and stops. Earlier videos are kept.
        await db.execute(
          `UPDATE review_videos SET status = ?, render_progress = NULL
           WHERE id = ? AND status IN ('render_queued', 'rendering')`,
          [outputsCurrent(row) ? "done" : "script_ready", videoId]
        );
        return NextResponse.json({ ok: true });
      }

      default:
        return NextResponse.json({ error: "Unknown action" }, { status: 400 });
    }
  } catch (err: any) {
    if (err?.code === "ER_BAD_FIELD_ERROR") {
      return NextResponse.json({ error: MIGRATION_008 }, { status: 409 });
    }
    console.error("review video update failed:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
