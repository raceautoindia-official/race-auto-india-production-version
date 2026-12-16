import { spawn } from "child_process";
import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { Readable } from "stream";
import { pipeline } from "stream/promises";
import sharp from "sharp";
import { DeleteObjectsCommand, GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import s3Client from "@/lib/s3Client";
import { ffmpegPath, runFfmpeg } from "./ffmpeg";
import { MEDIA_KEY_PREFIX, MEDIA_LIMITS, mediaTypeOf, type MediaType } from "./types";

// The editor's own photos and video clips for review videos (server only).
// Files arrive in pieces (so big videos get past the web server's upload size
// limit), are checked, given a small preview, and stored in S3.

const UPLOAD_DIR = path.join(os.tmpdir(), "review-video-uploads");
/** Pieces bigger than this are refused; the page sends 768 KB. */
export const MAX_CHUNK_BYTES = 2 * 1024 * 1024;
const STALE_UPLOAD_MS = 24 * 60 * 60 * 1000;

const VIDEO_CONTENT_TYPES: Record<string, string> = {
  mp4: "video/mp4",
  m4v: "video/x-m4v",
  mov: "video/quicktime",
  webm: "video/webm",
};

/** A finished upload, before the editor gives it a group, seconds and a note. */
export type UploadedMedia = {
  type: MediaType;
  key: string;
  thumb_key: string;
  width: number;
  height: number;
  duration: number | null;
};

export class UploadError extends Error {
  constructor(message: string, public status = 400) {
    super(message);
  }
}

function partPath(uploadId: string): string {
  if (!/^[a-f0-9-]{36}$/.test(uploadId)) throw new UploadError("Unknown upload");
  return path.join(UPLOAD_DIR, `${uploadId}.part`);
}

function maxBytes(type: MediaType): number {
  return (type === "video" ? MEDIA_LIMITS.maxVideoMb : MEDIA_LIMITS.maxPhotoMb) * 1024 * 1024;
}

/** Removes pieces of uploads that were never finished. */
async function removeStaleParts() {
  const names = await fs.promises.readdir(UPLOAD_DIR).catch(() => [] as string[]);
  const now = Date.now();
  await Promise.all(
    names
      .filter((name) => name.endsWith(".part"))
      .map(async (name) => {
        const file = path.join(UPLOAD_DIR, name);
        const stat = await fs.promises.stat(file).catch(() => null);
        if (stat && now - stat.mtimeMs > STALE_UPLOAD_MS) await fs.promises.rm(file, { force: true });
      })
  );
}

/**
 * Adds one piece of a file. The first piece (offset 0, no upload id) starts a
 * new upload. Returns the upload id and how many bytes have arrived.
 */
export async function receiveChunk(opts: {
  uploadId: string | null;
  offset: number;
  totalSize: number;
  fileName: string;
  chunk: Buffer;
}): Promise<{ uploadId: string; received: number }> {
  const type = mediaTypeOf(opts.fileName);
  if (!type) {
    throw new UploadError("Only photos (JPG, PNG, WEBP, AVIF) and videos (MP4, MOV, M4V, WEBM) can be added.");
  }
  if (!Number.isFinite(opts.totalSize) || opts.totalSize <= 0) throw new UploadError("The file is empty.");
  if (opts.totalSize > maxBytes(type)) {
    const limit = type === "video" ? MEDIA_LIMITS.maxVideoMb : MEDIA_LIMITS.maxPhotoMb;
    throw new UploadError(`This ${type} is too big. The limit is ${limit} MB.`, 413);
  }
  if (opts.chunk.length > MAX_CHUNK_BYTES) throw new UploadError("Upload piece too big", 413);

  let uploadId = opts.uploadId;
  if (!uploadId) {
    if (opts.offset !== 0) throw new UploadError("Unknown upload");
    await fs.promises.mkdir(UPLOAD_DIR, { recursive: true });
    void removeStaleParts().catch(() => {});
    uploadId = crypto.randomUUID();
    await fs.promises.writeFile(partPath(uploadId), Buffer.alloc(0));
  }
  const file = partPath(uploadId);
  const stat = await fs.promises.stat(file).catch(() => null);
  if (!stat) throw new UploadError("This upload has expired. Add the file again.", 410);
  if (stat.size !== opts.offset) {
    throw new UploadError("Upload pieces arrived out of order. Add the file again.", 409);
  }
  if (stat.size + opts.chunk.length > opts.totalSize) throw new UploadError("The file is bigger than announced.");
  await fs.promises.appendFile(file, opts.chunk);
  return { uploadId, received: stat.size + opts.chunk.length };
}

/** Checks the uploaded file, makes its preview and stores both in S3. */
export async function finishUpload(uploadId: string, fileName: string, totalSize: number): Promise<UploadedMedia> {
  const file = partPath(uploadId);
  try {
    const stat = await fs.promises.stat(file).catch(() => null);
    if (!stat) throw new UploadError("This upload has expired. Add the file again.", 410);
    if (stat.size !== totalSize) throw new UploadError("The upload is incomplete. Add the file again.");
    const type = mediaTypeOf(fileName);
    if (!type) throw new UploadError("Unsupported file type");

    const now = new Date();
    const month = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}`;
    const base = `${MEDIA_KEY_PREFIX}${month}/${crypto.randomUUID()}`;
    const thumbKey = `${base}-thumb.jpg`;

    if (type === "photo") {
      let main: { data: Buffer; info: sharp.OutputInfo };
      try {
        main = await sharp(file)
          .rotate() // upright, from the camera's orientation tag
          .resize({ width: 3840, height: 3840, fit: "inside", withoutEnlargement: true })
          .flatten({ background: "#ffffff" })
          .jpeg({ quality: 90, mozjpeg: true })
          .toBuffer({ resolveWithObject: true });
      } catch {
        throw new UploadError("This photo can't be read. Save it as JPG or PNG and add it again.");
      }
      const thumb = await sharp(main.data).resize({ width: 480, height: 480, fit: "inside" }).jpeg({ quality: 80 }).toBuffer();
      const key = `${base}.jpg`;
      await putObjects([
        { key, body: main.data, contentType: "image/jpeg" },
        { key: thumbKey, body: thumb, contentType: "image/jpeg" },
      ]);
      return { type, key, thumb_key: thumbKey, width: main.info.width, height: main.info.height, duration: null };
    }

    const probe = await probeVideo(file);
    if (!probe) throw new UploadError("No video found in this file. Try an MP4 file.");
    if (probe.duration < 1) throw new UploadError("This video is shorter than one second.");
    const thumbPath = `${file}-thumb.jpg`;
    try {
      // FFmpeg turns phone videos upright by itself.
      await runFfmpeg([
        "-ss", String(Math.min(1, probe.duration / 2)),
        "-i", file,
        "-frames:v", "1",
        "-vf", ["scale='if(gt(iw,ih),640,-2)':'if(gt(iw,ih),-2,640)'", await hdrToSdr(probe.hdr)].filter(Boolean).join(","),
        "-q:v", "4",
        thumbPath,
      ]);
      const thumb = await fs.promises.readFile(thumbPath);
      const ext = (fileName.split(".").pop() || "mp4").toLowerCase();
      const key = `${base}.${ext}`;
      await putObjects([
        { key, body: fs.createReadStream(file), size: stat.size, contentType: VIDEO_CONTENT_TYPES[ext] || "video/mp4" },
        { key: thumbKey, body: thumb, contentType: "image/jpeg" },
      ]);
      return { type, key, thumb_key: thumbKey, width: probe.width, height: probe.height, duration: probe.duration };
    } catch (err) {
      if (err instanceof UploadError) throw err;
      if (/FFmpeg failed/.test((err as Error).message)) {
        throw new UploadError("This video can't be read. Try an MP4 file.");
      }
      throw err;
    } finally {
      await fs.promises.rm(thumbPath, { force: true });
    }
  } finally {
    await fs.promises.rm(file, { force: true });
  }
}

/** Throws away an unfinished upload. */
export async function cancelUpload(uploadId: string) {
  await fs.promises.rm(partPath(uploadId), { force: true });
}

export type VideoProbe = {
  duration: number;
  width: number;
  height: number;
  /** The HDR transfer of a phone clip shot in HDR (HLG or PQ), else null. */
  hdr: "arib-std-b67" | "smpte2084" | null;
};

/**
 * Runs FFmpeg and returns everything it printed: lists such as -filters go to
 * standard output, and its description of an input to the error output (even
 * when it then exits with an error).
 */
function ffmpegOutput(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath(), ["-hide_banner", "-nostdin", ...args], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      timeout: 120_000,
    });
    let text = "";
    const keep = (chunk: Buffer) => {
      text = (text + chunk.toString()).slice(-200_000);
    };
    child.stdout?.on("data", keep);
    child.stderr?.on("data", keep);
    child.on("error", reject);
    child.on("close", () => resolve(text));
  });
}

/**
 * Length and on-screen shape of a video, read from FFmpeg's description of the
 * file (the FFmpeg bundled with the site has no ffprobe). Null when the file
 * has no video stream. Files that don't record their length (common for WEBM
 * recordings made in a browser) are read through once to measure it.
 */
export async function probeVideo(file: string): Promise<VideoProbe | null> {
  const probe = parseProbe(await ffmpegOutput(["-i", file]));
  if (!probe || probe.duration > 0) return probe;
  // No length in the file: copy the video stream to nowhere and read the last timestamp.
  const run = await ffmpegOutput(["-stats", "-i", file, "-map", "0:v:0", "-c", "copy", "-f", "null", "-"]);
  const times = Array.from(run.matchAll(/time=\s*(\d+):(\d+):(\d+(?:\.\d+)?)/g));
  const t = times[times.length - 1];
  return { ...probe, duration: t ? Number(t[1]) * 3600 + Number(t[2]) * 60 + Number(t[3]) : 0 };
}

export function parseProbe(text: string): VideoProbe | null {
  const stream = text.split("\n").find((line) => /Stream #.*Video:/.test(line) && !/attached pic/.test(line));
  const size = stream?.match(/,\s*(\d{2,5})x(\d{2,5})(?=[\s,\[]|$)/);
  if (!stream || !size) return null;
  let width = Number(size[1]);
  let height = Number(size[2]);
  const rotation = text.match(/rotation of (-?[\d.]+) degrees/) || text.match(/rotate\s*:\s*(-?\d+)/);
  if (rotation && Math.abs(Math.round(Number(rotation[1]))) % 180 === 90) [width, height] = [height, width];
  const d = text.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  const duration = d ? Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]) : 0;
  const hdr = /arib-std-b67/.test(stream) ? "arib-std-b67" : /smpte2084/.test(stream) ? "smpte2084" : null;
  return { duration, width, height, hdr };
}

let toneMapping: Promise<boolean> | null = null;

/** Whether this FFmpeg can turn HDR video into normal (SDR) colour. Checked once. */
function canToneMap(): Promise<boolean> {
  toneMapping ??= ffmpegOutput(["-filters"])
    .then((list) => / zscale /.test(list) && / tonemap /.test(list))
    .catch(() => false);
  return toneMapping;
}

/**
 * FFmpeg filters that turn an HDR phone clip (HLG or PQ) into normal colour,
 * so it doesn't look grey and washed out next to the photos. Empty for normal
 * clips, or if this FFmpeg lacks the filters (the clip then shows as it is).
 */
export async function hdrToSdr(transfer: VideoProbe["hdr"]): Promise<string> {
  if (!transfer) return "";
  if (!(await canToneMap())) {
    console.warn("Review videos: this FFmpeg can't tone-map HDR clips (no zscale/tonemap); they may look washed out.");
    return "";
  }
  return [
    `zscale=tin=${transfer}:pin=bt2020:min=bt2020nc:rin=tv:t=linear:npl=100`,
    "format=gbrpf32le",
    "zscale=p=bt709",
    "tonemap=tonemap=hable:desat=0",
    "zscale=t=bt709:m=bt709:r=tv",
    "format=yuv420p",
  ].join(",");
}

// ---------------------------------------------------------------------------
// S3

type PutItem = { key: string; body: Buffer | Readable; size?: number; contentType: string };

/** Uploads all items; if any fails, removes the ones that worked. */
async function putObjects(items: PutItem[]) {
  const results = await Promise.allSettled(
    items.map((item) =>
      s3Client.send(
        new PutObjectCommand({
          Bucket: process.env.AWS_S3_BUCKET_NAME,
          Key: item.key,
          Body: item.body,
          ContentLength: Buffer.isBuffer(item.body) ? item.body.length : item.size,
          ContentType: item.contentType,
          // Each upload gets a new key, so the file never changes.
          CacheControl: "public, max-age=31536000, immutable",
        })
      )
    )
  );
  const failed = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
  if (failed) {
    await deleteMediaObjects(items.map((item) => item.key));
    throw failed.reason;
  }
}

/** Deletes uploads from S3 (only keys in the uploads folder). Failures are logged, not thrown. */
export async function deleteMediaObjects(keys: string[]) {
  const objects = keys.filter((k) => typeof k === "string" && k.startsWith(MEDIA_KEY_PREFIX) && !k.includes(".."));
  if (!objects.length) return;
  try {
    await s3Client.send(
      new DeleteObjectsCommand({
        Bucket: process.env.AWS_S3_BUCKET_NAME,
        Delete: { Objects: objects.map((Key) => ({ Key })), Quiet: true },
      })
    );
  } catch (err) {
    console.error("Could not delete review video uploads:", objects, err);
  }
}

/** Reads an upload from S3 into memory (photos and previews). */
export async function readMediaObject(key: string, signal?: AbortSignal): Promise<Buffer> {
  const res = await s3Client.send(
    new GetObjectCommand({ Bucket: process.env.AWS_S3_BUCKET_NAME, Key: key }),
    { abortSignal: signal }
  );
  if (!res.Body) throw new Error(`Upload ${key} is empty`);
  return Buffer.from(await res.Body.transformToByteArray());
}

/** Saves an upload from S3 to a file (video clips). */
export async function downloadMediaObject(key: string, filePath: string, signal?: AbortSignal) {
  const res = await s3Client.send(
    new GetObjectCommand({ Bucket: process.env.AWS_S3_BUCKET_NAME, Key: key }),
    { abortSignal: signal }
  );
  if (!res.Body) throw new Error(`Upload ${key} is empty`);
  await pipeline(res.Body as Readable, fs.createWriteStream(filePath), { signal });
}
