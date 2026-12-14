import db from "@/lib/db";
import { convert } from "html-to-text";
import type { ArticleImage } from "./types";

export type ArticleForVideo = {
  id: number;
  title: string;
  slug: string;
  summary: string;
  category: string;
  text: string;
  images: ArticleImage[];
};

const MAX_IMAGES = 15;

function bucketUrl(path: string | null | undefined): string | null {
  if (!path) return null;
  if (/^https?:\/\//i.test(path)) return path;
  const base = process.env.NEXT_PUBLIC_S3_BUCKET_URL || "";
  return base ? `${base}${path}` : null;
}

/** http(s) image URLs inside the article HTML (skips data: and blob: images). */
function contentImageUrls(html: string): string[] {
  const urls: string[] = [];
  const re = /<img\b[^>]*?\bsrc\s*=\s*["']([^"']+)["']/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(html))) {
    const src = match[1].trim().replace(/&amp;/g, "&");
    if (/^https?:\/\//i.test(src)) urls.push(src);
  }
  return urls;
}

/**
 * Loads what the video pipeline needs from an article: plain text plus every
 * usable image (main image first, then gallery images, then images in the body).
 * Returns null if the article does not exist.
 */
export async function loadArticleForVideo(postId: number): Promise<ArticleForVideo | null> {
  const [rows]: any = await db.execute(
    `SELECT posts.id, posts.title, posts.title_slug, posts.summary, posts.content,
            posts.image_default, posts.image_big, categories.name AS sub_category
     FROM posts
     LEFT JOIN categories ON posts.category_id = categories.id
     WHERE posts.id = ?`,
    [postId]
  );
  const post = rows?.[0];
  if (!post) return null;

  const [gallery]: any = await db.execute(
    `SELECT image_default, image_big FROM post_images WHERE post_id = ?`,
    [postId]
  );

  const html: string = post.content || "";
  const images: ArticleImage[] = [];
  const seen = new Set<string>();
  const add = (url: string | null, source: ArticleImage["source"]) => {
    if (!url || seen.has(url) || images.length >= MAX_IMAGES) return;
    seen.add(url);
    images.push({ url, source });
  };

  // Prefer the full-size original; fall back to the 750px version.
  add(bucketUrl(post.image_default) || bucketUrl(post.image_big), "main");
  for (const img of gallery || []) {
    add(bucketUrl(img.image_default) || bucketUrl(img.image_big), "gallery");
  }
  for (const url of contentImageUrls(html)) add(url, "content");

  const text = convert(html, {
    wordwrap: false,
    selectors: [
      { selector: "img", format: "skip" },
      { selector: "a", options: { ignoreHref: true } },
    ],
  })
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return {
    id: Number(post.id),
    title: String(post.title || ""),
    slug: String(post.title_slug || ""),
    summary: String(post.summary || ""),
    category: String(post.sub_category || ""),
    text,
    images,
  };
}
