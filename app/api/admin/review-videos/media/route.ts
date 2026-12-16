export const dynamic = "force-dynamic";
import db from "@/lib/db";
import { requireAdminPermission } from "@/lib/adminAuth";
import {
  MAX_CHUNK_BYTES,
  UploadError,
  cancelUpload,
  deleteMediaObjects,
  finishUpload,
  receiveChunk,
} from "@/lib/reviewVideo/media";
import { publicUrl } from "@/lib/reviewVideo/outputs";
import { MEDIA_KEY_PREFIX } from "@/lib/reviewVideo/types";
import { NextRequest, NextResponse } from "next/server";

// Photos and video clips the editor adds on the Create video form.

function uploadError(err: unknown): NextResponse {
  if (err instanceof UploadError) return NextResponse.json({ error: err.message }, { status: err.status });
  console.error("review video upload failed:", err);
  return NextResponse.json({ error: "The upload failed. Try again." }, { status: 500 });
}

/**
 * POST /api/admin/review-videos/media?offset=0&size=123&name=car.jpg[&upload=<id>][&last=1]
 * Body: one piece of the file (raw bytes, under 1 MB). The first piece has no
 * upload id and gets one back; the last piece (last=1) also returns the stored
 * file: { item: { type, key, thumb_key, width, height, duration, url, thumb_url } }.
 */
export async function POST(req: NextRequest) {
  const auth = await requireAdminPermission(req, "ai_powered");
  if ("denied" in auth) return auth.denied;

  const q = new URL(req.url).searchParams;
  const uploadId = q.get("upload") || null;
  const fileName = (q.get("name") || "").slice(0, 255);
  const offset = Number(q.get("offset"));
  const totalSize = Number(q.get("size"));
  const last = q.get("last") === "1";
  if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(totalSize)) {
    return NextResponse.json({ error: "offset and size are required" }, { status: 400 });
  }
  if (Number(req.headers.get("content-length") || 0) > MAX_CHUNK_BYTES) {
    return NextResponse.json({ error: "Upload piece too big" }, { status: 413 });
  }

  try {
    const chunk = Buffer.from(await req.arrayBuffer());
    const { uploadId: id, received } = await receiveChunk({ uploadId, offset, totalSize, fileName, chunk });
    if (!last) return NextResponse.json({ upload: id, received });
    try {
      const item = await finishUpload(id, fileName, totalSize);
      return NextResponse.json({
        upload: id,
        received,
        item: { ...item, url: publicUrl(item.key), thumb_url: publicUrl(item.thumb_key) },
      });
    } catch (err) {
      await cancelUpload(id).catch(() => {});
      throw err;
    }
  } catch (err) {
    return uploadError(err);
  }
}

/**
 * DELETE /api/admin/review-videos/media?key=<file key>&thumb=<preview key>
 * Removes an upload the editor took off the form before creating the video.
 * Files already used by a video are kept.
 */
export async function DELETE(req: NextRequest) {
  const auth = await requireAdminPermission(req, "ai_powered");
  if ("denied" in auth) return auth.denied;

  const q = new URL(req.url).searchParams;
  const keys = [q.get("key"), q.get("thumb")].filter(
    (k): k is string => !!k && k.startsWith(MEDIA_KEY_PREFIX) && !k.includes("..")
  );
  if (!keys.length) return NextResponse.json({ error: "key is required" }, { status: 400 });

  try {
    try {
      // Nothing is deleted if any of the files is used by a video.
      const like = (key: string) => `%${key.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      const [rows]: any = await db.execute(
        `SELECT id FROM review_videos WHERE ${keys.map(() => "media_json LIKE ?").join(" OR ")} LIMIT 1`,
        keys.map(like)
      );
      if (rows?.length) return NextResponse.json({ ok: true, kept: true });
    } catch (err: any) {
      // Before migration 010 no video can use an upload.
      if (err?.code !== "ER_BAD_FIELD_ERROR") throw err;
    }
    await deleteMediaObjects(keys);
    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error("review video upload delete failed:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
