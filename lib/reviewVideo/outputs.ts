import crypto from "crypto";

// Small helpers for rendered review videos, shared by the API routes and the worker.

/** Identifies the script a render was made from, to tell if the videos are out of date. */
export function scriptHash(scriptJson: unknown): string | null {
  if (typeof scriptJson !== "string" || !scriptJson) return null;
  return crypto.createHash("sha1").update(scriptJson, "utf8").digest("hex");
}

/** Public URL of an S3 object, using the same bucket URL as article images. */
export function publicUrl(key: unknown): string | null {
  if (typeof key !== "string" || !key) return null;
  const base = (process.env.NEXT_PUBLIC_S3_BUCKET_URL || "").replace(/\/+$/, "");
  return `${base}/${key.replace(/^\/+/, "")}`;
}
