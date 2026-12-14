export const dynamic = "force-dynamic";
import db from "@/lib/db";
import { requireAdminPermission } from "@/lib/adminAuth";
import { NextRequest, NextResponse } from "next/server";

const MAX_IDS = 500;

/**
 * PUT /api/admin/review/flag
 * Body: { ids: number[], is_review: 0 | 1 }
 * Marks (or unmarks) one or more articles as reviews.
 */
export async function PUT(req: NextRequest) {
  const auth = await requireAdminPermission(req, "manage_all_posts");
  if ("denied" in auth) return auth.denied;

  let body: any;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const isReview = Number(body?.is_review);
  if (isReview !== 0 && isReview !== 1) {
    return NextResponse.json(
      { error: "is_review must be 0 or 1" },
      { status: 400 }
    );
  }

  const rawIds: unknown[] = Array.isArray(body?.ids) ? body.ids : [];
  const ids = Array.from(
    new Set(
      rawIds
        .map((v) => Number(v))
        .filter((n) => Number.isInteger(n) && n > 0)
    )
  );
  if (ids.length === 0) {
    return NextResponse.json({ error: "No valid ids given" }, { status: 400 });
  }
  if (ids.length > MAX_IDS) {
    return NextResponse.json(
      { error: `At most ${MAX_IDS} articles per request` },
      { status: 400 }
    );
  }

  try {
    const placeholders = ids.map(() => "?").join(",");
    const [result]: any = await db.execute(
      `UPDATE posts SET is_review = ? WHERE id IN (${placeholders})`,
      [isReview, ...ids]
    );
    return NextResponse.json({ updated: result?.affectedRows ?? 0 });
  } catch (err: any) {
    if (err?.code === "ER_BAD_FIELD_ERROR") {
      return NextResponse.json(
        {
          error:
            "The review flag is not set up in the database yet. Run db/migrations/006_post_review_flag.sql first.",
        },
        { status: 409 }
      );
    }
    console.error("review flag update failed:", err);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
