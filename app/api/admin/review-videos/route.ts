export const dynamic = "force-dynamic";
import db from "@/lib/db";
import { requireAdminPermission } from "@/lib/adminAuth";
import { ensureVideoWorker } from "@/lib/reviewVideo/autostart";
import { startResearchJob } from "@/lib/reviewVideo/jobs";
import {
  DEFAULT_SPEED,
  DEFAULT_VOICE,
  MEDIA_KIND_LABELS,
  MEDIA_LIMITS,
  clampCardSeconds,
  isLengthPreset,
  isSpeed,
  isSyncMode,
  isTtsVoice,
  mediaPlanJson,
  normalizeMedia,
  parseKeywords,
  sectionOverLimit,
} from "@/lib/reviewVideo/types";
import { NextRequest, NextResponse } from "next/server";

const PAGE_SIZE = 20;

function migrationError(err: any): NextResponse | null {
  if (err?.code === "ER_NO_SUCH_TABLE" || err?.code === "ER_BAD_FIELD_ERROR") {
    return NextResponse.json(
      {
        error:
          "Review videos are not set up in the database yet. Run db/migrations/006_post_review_flag.sql and 007_review_videos.sql.",
      },
      { status: 409 }
    );
  }
  return null;
}

/**
 * GET /api/admin/review-videos?page=1&q=search
 * Articles flagged as reviews, newest first, with their latest video (if any).
 */
export async function GET(req: NextRequest) {
  const auth = await requireAdminPermission(req, "ai_powered");
  if ("denied" in auth) return auth.denied;

  const { searchParams } = new URL(req.url);
  const pageNum = Math.max(1, parseInt(searchParams.get("page") || "1", 10) || 1);
  const q = (searchParams.get("q") || "").trim().slice(0, 100);
  const offset = (pageNum - 1) * PAGE_SIZE;

  const where = ["p.is_review = 1"];
  const params: any[] = [];
  if (q) {
    where.push("LOWER(p.title) LIKE ?");
    params.push(`%${q.toLowerCase()}%`);
  }
  const whereSql = where.join(" AND ");

  try {
    const [rows]: any = await db.execute(
      `SELECT p.id, p.title, p.title_slug, p.image_small, p.created_at, p.status AS post_status,
              v.id AS video_id, v.status AS video_status, v.updated_at AS video_updated_at,
              (SELECT COUNT(*) FROM review_videos rv WHERE rv.post_id = p.id) AS video_count
       FROM posts p
       LEFT JOIN review_videos v
         ON v.id = (SELECT MAX(rv2.id) FROM review_videos rv2 WHERE rv2.post_id = p.id)
       WHERE ${whereSql}
       ORDER BY p.created_at DESC
       LIMIT ${PAGE_SIZE} OFFSET ${offset}`,
      params
    );
    const [countRows]: any = await db.execute(
      `SELECT COUNT(*) AS total FROM posts p WHERE ${whereSql}`,
      params
    );
    // Resume renders left waiting (for example after a website restart).
    void ensureVideoWorker();
    return NextResponse.json({
      data: rows,
      total: Number(countRows?.[0]?.total ?? 0),
      page: pageNum,
      pageSize: PAGE_SIZE,
    });
  } catch (err) {
    const denied = migrationError(err);
    if (denied) return denied;
    console.error("review videos list failed:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

/**
 * POST /api/admin/review-videos
 * Body: { post_id: number, length_preset: "short" | "standard" | "long",
 *         media?: MediaItem[] (uploads from the form), keywords?: string[] | string,
 *         voice?: TtsVoice (Male / Female on the form; default onyx),
 *         sync?: SyncMode (how the voice and the set seconds are kept in step; default fit),
 *         voice_speed?, picture_speed?: "slow" | "normal" | "fast" (default normal) }
 * Creates a video record and makes the video in the background, with no stops:
 * research, script, then the render.
 */
export async function POST(req: NextRequest) {
  const auth = await requireAdminPermission(req, "ai_powered");
  if ("denied" in auth) return auth.denied;

  let body: any;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const postId = Number(body?.post_id);
  if (!Number.isInteger(postId) || postId <= 0) {
    return NextResponse.json({ error: "post_id is required" }, { status: 400 });
  }
  const preset = isLengthPreset(body?.length_preset) ? body.length_preset : null;
  if (!preset) {
    return NextResponse.json(
      { error: "length_preset must be short, standard or long" },
      { status: 400 }
    );
  }
  if (!process.env.ANTHROPIC_API_KEY) {
    return NextResponse.json(
      { error: "ANTHROPIC_API_KEY is not set in the server's .env file." },
      { status: 503 }
    );
  }

  try {
    const [posts]: any = await db.execute(`SELECT id FROM posts WHERE id = ?`, [postId]);
    if (!posts?.[0]) {
      return NextResponse.json({ error: "Article not found" }, { status: 404 });
    }

    const media = normalizeMedia(body?.media);
    const full = sectionOverLimit(media);
    if (full) {
      return NextResponse.json(
        {
          error: `${MEDIA_KIND_LABELS[full]} has ${media.filter((m) => m.kind === full).length} photos and videos; each section takes up to ${MEDIA_LIMITS.perSection}. Remove some and try again.`,
        },
        { status: 400 }
      );
    }
    const keywords = parseKeywords(body?.keywords);
    // The Competitor total sets the comparison card's length only when there are no competitor files.
    const comparisonSeconds = media.some((item) => item.kind === "competitor")
      ? null
      : clampCardSeconds(body?.comparison_seconds);
    const voiceSpeed = isSpeed(body?.voice_speed) ? body.voice_speed : DEFAULT_SPEED;
    const pictureSpeed = isSpeed(body?.picture_speed) ? body.picture_speed : DEFAULT_SPEED;
    const paced = voiceSpeed !== DEFAULT_SPEED || pictureSpeed !== DEFAULT_SPEED;
    let result: any;
    if (media.length || keywords.length || comparisonSeconds || paced) {
      try {
        [result] = await db.execute(
          `INSERT INTO review_videos (post_id, status, length_preset, created_by, media_json, keywords)
           VALUES (?, 'researching', ?, ?, ?, ?)`,
          [
            postId,
            preset,
            auth.user.id,
            mediaPlanJson({
              items: media,
              comparisonSeconds,
              // Only matters for scenes with set seconds: the uploads and the comparison card.
              syncMode: (media.length || comparisonSeconds) && isSyncMode(body?.sync) ? body.sync : undefined,
              voiceSpeed,
              pictureSpeed,
            }),
            keywords.join(", ") || null,
          ]
        );
      } catch (err: any) {
        if (err?.code === "ER_BAD_FIELD_ERROR") {
          return NextResponse.json(
            {
              error:
                "Your own photos, videos, keywords, the comparison card seconds and the voice and picture speeds need a database update first: run db/migrations/010_review_video_media.sql.",
            },
            { status: 409 }
          );
        }
        throw err;
      }
    } else {
      [result] = await db.execute(
        `INSERT INTO review_videos (post_id, status, length_preset, created_by)
         VALUES (?, 'researching', ?, ?)`,
        [postId, preset, auth.user.id]
      );
    }
    const videoId = Number(result.insertId);
    // The voice the automatic render uses (kept when the script is done).
    const voice = isTtsVoice(body?.voice) ? body.voice : DEFAULT_VOICE;
    try {
      await db.execute(`UPDATE review_videos SET voice = ? WHERE id = ?`, [voice, videoId]);
    } catch (err: any) {
      // Before migration 008 there is no voice column (and no rendering yet).
      if (err?.code !== "ER_BAD_FIELD_ERROR") console.error("review video voice not saved:", err);
    }
    startResearchJob(videoId, { render: true });
    return NextResponse.json({ id: videoId });
  } catch (err) {
    const denied = migrationError(err);
    if (denied) return denied;
    console.error("review video create failed:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
