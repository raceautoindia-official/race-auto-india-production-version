export const dynamic = "force-dynamic";
import db from "@/lib/db";
import { requireAdminPermission } from "@/lib/adminAuth";
import { NextRequest, NextResponse } from "next/server";

const PAGE_SIZE = 50;

// Title phrases that usually mean the article is a vehicle review.
// Plain LIKE matching (not REGEXP) so it behaves the same on any MySQL/MariaDB.
const REVIEW_PHRASES = [
  "review",
  "road test",
  "test drive",
  "first drive",
  "drive report",
  "first ride",
  "ride report",
  "track test",
];

/**
 * GET /api/admin/review/suggestions?page=1&q=optional+search
 *
 * Without q: published articles NOT yet flagged as reviews whose title looks
 * like a review (see REVIEW_PHRASES; "preview" is excluded).
 * With q: published, unflagged articles whose title contains q, so editors can
 * find reviews the phrase list misses.
 */
export async function GET(req: NextRequest) {
  const auth = await requireAdminPermission(req, "manage_all_posts");
  if ("denied" in auth) return auth.denied;

  const { searchParams } = new URL(req.url);
  const pageNum = Math.max(1, parseInt(searchParams.get("page") || "1", 10) || 1);
  const q = (searchParams.get("q") || "").trim().slice(0, 100);
  const offset = (pageNum - 1) * PAGE_SIZE;

  const where: string[] = [
    "posts.status = 1",
    "posts.is_scheduled = 0",
    "posts.is_review = 0",
  ];
  const params: any[] = [];

  if (q) {
    where.push("LOWER(posts.title) LIKE ?");
    params.push(`%${q.toLowerCase()}%`);
  } else {
    const phraseConditions = REVIEW_PHRASES.map((phrase) => {
      if (phrase === "review") {
        // "review", but not when it only appears inside "preview"
        return "REPLACE(LOWER(posts.title), 'preview', '') LIKE '%review%'";
      }
      params.push(`%${phrase}%`);
      return "LOWER(posts.title) LIKE ?";
    });
    where.push(`(${phraseConditions.join(" OR ")})`);
  }

  const whereSql = where.join(" AND ");

  try {
    const [rows]: any = await db.execute(
      `SELECT posts.id, posts.title, posts.title_slug, posts.image_small, posts.created_at,
              categories.name AS sub_category
       FROM posts
       LEFT JOIN categories ON posts.category_id = categories.id
       WHERE ${whereSql}
       ORDER BY posts.created_at DESC
       LIMIT ${PAGE_SIZE} OFFSET ${offset}`,
      params
    );
    const [countRows]: any = await db.execute(
      `SELECT COUNT(*) AS total FROM posts WHERE ${whereSql}`,
      params
    );

    return NextResponse.json({
      data: rows,
      total: Number(countRows?.[0]?.total ?? 0),
      page: pageNum,
      pageSize: PAGE_SIZE,
    });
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
    console.error("review suggestions failed:", err);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
