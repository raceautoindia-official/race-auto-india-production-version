// Downloads article photos for the review-video feature (server only).

const MAX_IMAGE_BYTES = 15 * 1024 * 1024;

function isPrivateHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return (
    h === "localhost" ||
    h.endsWith(".local") ||
    /^127\./.test(h) ||
    /^10\./.test(h) ||
    /^192\.168\./.test(h) ||
    /^169\.254\./.test(h) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(h) ||
    h === "0.0.0.0" ||
    h === "[::1]"
  );
}

/**
 * Fetches an image over http(s). Returns null if the URL points at a private
 * address, the download fails, or the file is over 15 MB.
 */
export async function downloadImage(url: string): Promise<Buffer | null> {
  try {
    const parsed = new URL(url);
    if (!/^https?:$/.test(parsed.protocol) || isPrivateHost(parsed.hostname)) return null;
    const res = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(20000) });
    if (!res.ok) return null;
    const length = Number(res.headers.get("content-length") || 0);
    if (length > MAX_IMAGE_BYTES) return null;
    const buffer = Buffer.from(await res.arrayBuffer());
    return buffer.length > MAX_IMAGE_BYTES ? null : buffer;
  } catch {
    return null;
  }
}
