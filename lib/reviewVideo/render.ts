import fs from "fs";
import os from "os";
import path from "path";
import sharp from "sharp";
import { DeleteObjectsCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import s3Client from "@/lib/s3Client";
import { loadArticleForVideo } from "./article";
import { runFfmpeg } from "./ffmpeg";
import {
  FORMATS,
  drawScene,
  drawSubtitle,
  preparePhoto,
  type Photo,
  type SceneArt,
  type SubtitleImage,
  type VideoFormat,
} from "./frames";
import { downloadImage } from "./images";
import { scriptHash } from "./outputs";
import { buildCaptions, toSrt, type Caption } from "./subtitles";
import { PCM_BYTES_PER_SAMPLE, PCM_SAMPLE_RATE, pcmSeconds, speakPcm, transcribeWords, type TimedWord } from "./tts";
import {
  DEFAULT_VOICE,
  isTtsVoice,
  normalizeScript,
  type ArticleImage,
  type ScriptScene,
  type TtsVoice,
  type VideoScript,
} from "./types";

// Turns an approved script into two MP4s (16:9 and 9:16) plus a thumbnail.
// Runs in the review-video worker, not in the website process.

const FPS = 30;
const SAMPLES_PER_FRAME = PCM_SAMPLE_RATE / FPS; // 800: audio and video stay in step frame by frame
const FORMAT_ORDER: VideoFormat[] = ["landscape", "portrait"];
/** OpenAI requests at once, for the voice and (separately) for the subtitle timing. */
const VOICE_REQUESTS = 4;
/** Memory to allow for each scene being encoded (FFmpeg plus the scene's pictures). */
const BYTES_PER_ENCODE = 300 * 1024 * 1024;

/**
 * How many scene clips to encode at once, and how many encoder threads each
 * gets: one clip per CPU core, at most 4, fewer if memory is short. Several
 * single-threaded FFmpeg runs side by side use the CPU better than one run
 * spread over many threads.
 */
function encodePlan(): { slots: number; threads: number } {
  const cpus = Math.max(1, os.cpus().length);
  const byMemory = Math.max(1, Math.floor(os.freemem() / BYTES_PER_ENCODE));
  const slots = Math.max(1, Math.min(4, cpus, byMemory));
  return { slots, threads: Math.max(1, Math.floor(cpus / slots)) };
}

type Limiter = <T>(task: () => Promise<T>) => Promise<T>;

/** Runs at most `max` tasks at once; the others wait their turn, first come first served. */
function createLimiter(max: number): Limiter {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async <T,>(task: () => Promise<T>): Promise<T> => {
    if (active < max) active++;
    else await new Promise<void>((resolve) => waiting.push(resolve)); // a finished task hands over its place
    try {
      return await task();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}

export type RenderJob = {
  id: number;
  post_id: number;
  script_json: string | null;
  voice: string | null;
  /** Burn subtitles into the videos (1/0). Null when the column doesn't exist yet: defaults to on. */
  subtitles?: number | boolean | null;
};

export type RenderContext = {
  signal: AbortSignal;
  progress: (message: string) => Promise<void>;
  /** Seconds of speech generated so far; counted even if the render later fails. */
  voiceSeconds: number;
};

export type RenderResult = {
  landscapeKey: string;
  portraitKey: string;
  thumbnailKey: string;
  subtitlesKey: string;
  durationSeconds: number;
  scriptHash: string;
};

/** Runs fn over items with at most `limit` running at once, keeping order. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

// ---------------------------------------------------------------------------
// Steps

/** Downloads the photos the script uses. Photos that fail are left out (the scene gets a plain background). */
export async function loadPhotos(script: VideoScript, images: ArticleImage[]): Promise<Map<number, Photo>> {
  const used = Array.from(new Set(script.scenes.map((s) => s.image).filter((i) => i >= 0 && i < images.length)));
  const photos = new Map<number, Photo>();
  await mapLimit(used, 4, async (index) => {
    const raw = await downloadImage(images[index].url);
    const photo = raw ? await preparePhoto(raw) : null;
    if (photo) photos.set(index, photo);
  });
  return photos;
}

type Timing = { frames: number; leadSeconds: number };

type VoicedScene = {
  /** Raw PCM (empty for a silent scene). */
  speech: Buffer;
  timing: Timing;
  /** Subtitles, timed from the start of the scene's clip. */
  captions: Caption[];
};

/**
 * Speaks one scene's narration and splits it into captions timed to the voice.
 * Timing comes from OpenAI speech-to-text; if that fails, it is estimated.
 */
async function voiceScene(
  scene: ScriptScene,
  index: number,
  count: number,
  voice: TtsVoice,
  limits: { speech: Limiter; timing: Limiter },
  ctx: RenderContext,
  signal: AbortSignal
): Promise<VoicedScene> {
  const speech = await limits.speech(() => {
    signal.throwIfAborted();
    return speakPcm(scene.narration, voice, signal);
  });
  ctx.voiceSeconds += pcmSeconds(speech);

  let heard: TimedWord[] | null = null;
  if (speech.length) {
    try {
      heard = await limits.timing(() => {
        signal.throwIfAborted();
        return transcribeWords(speech, scene.narration, signal);
      });
    } catch (err) {
      if (signal.aborted) throw err;
      console.warn(`Subtitle timing for scene ${index + 1} is estimated: ${(err as Error).message}`);
    }
  }

  // The voice starts after the scene's lead-in pause.
  const timing = sceneTiming(speech, index, count);
  const clipEnd = timing.frames / FPS - 0.05;
  const captions = buildCaptions(scene.narration, pcmSeconds(speech), heard).map((c) => ({
    text: c.text,
    start: timing.leadSeconds + c.start,
    end: Math.min(timing.leadSeconds + c.end, clipEnd),
  }));
  return { speech, timing, captions };
}

/** Scene length: a short pause, the narration, then a pause before the next scene. */
function sceneTiming(speech: Buffer, index: number, count: number): Timing {
  const spoken = pcmSeconds(speech);
  if (spoken <= 0) return { frames: 4 * FPS, leadSeconds: 0 }; // silent scene
  const lead = index === 0 ? 0.7 : 0.35;
  const tail = index === count - 1 ? 1.4 : 0.55;
  const seconds = Math.max(2.5, lead + spoken + tail);
  return { frames: Math.ceil(seconds * FPS), leadSeconds: lead };
}

/** One continuous narration track whose length matches the video frame for frame. */
function buildNarration(speech: Buffer[], timings: Timing[]): Buffer {
  return Buffer.concat(
    speech.map((pcm, i) => {
      const bytes = timings[i].frames * SAMPLES_PER_FRAME * PCM_BYTES_PER_SAMPLE;
      const track = Buffer.alloc(bytes); // silence
      const start = Math.round(timings[i].leadSeconds * PCM_SAMPLE_RATE) * PCM_BYTES_PER_SAMPLE;
      pcm.copy(track, start, 0, Math.max(0, Math.min(pcm.length, bytes - start)));
      return track;
    })
  );
}

/** Slow camera move for a scene, as FFmpeg zoompan expressions. */
function cameraMove(scene: ScriptScene, index: number, frames: number) {
  const centreX = "(iw-iw/zoom)/2";
  const centreY = "(ih-ih/zoom)/2";
  if (scene.type !== "intro" && scene.type !== "photo") {
    return { z: `1+0.04*on/${frames}`, x: centreX, y: centreY }; // cards: very gentle zoom
  }
  switch (index % 3) {
    case 0:
      return { z: `1+0.1*on/${frames}`, x: centreX, y: centreY }; // zoom in
    case 1:
      return { z: `1.1-0.1*on/${frames}`, x: centreX, y: centreY }; // zoom out
    default:
      return { z: "1.1", x: `(iw-iw/zoom)*on/${frames}`, y: centreY }; // pan left to right
  }
}

async function renderClip(
  art: SceneArt,
  scene: ScriptScene,
  index: number,
  count: number,
  frames: number,
  format: VideoFormat,
  dir: string,
  signal: AbortSignal,
  subtitles: { image: SubtitleImage; start: number; end: number }[] = [],
  threads = 1
): Promise<string> {
  const { width, height } = FORMATS[format];
  const name = `${format}-${String(index).padStart(3, "0")}`;
  const bgPath = path.join(dir, `${name}-bg.jpg`);
  const overlayPath = path.join(dir, `${name}-text.png`);
  const clipPath = path.join(dir, `${name}.mp4`);
  await fs.promises.writeFile(bgPath, art.background);
  await fs.promises.writeFile(overlayPath, art.overlay);
  const subtitlePaths = await Promise.all(
    subtitles.map(async (sub, k) => {
      const file = path.join(dir, `${name}-sub${k}.png`);
      await fs.promises.writeFile(file, sub.image.data);
      return file;
    })
  );

  const move = cameraMove(scene, index, frames);
  const seconds = frames / FPS;
  const fadeIn = index === 0 ? 0.6 : 0.3;
  const fadeOut = index === count - 1 ? 1.0 : 0.3;
  // Background with a slow camera move, then the scene's text, then each subtitle in its time window.
  // The overlays blend in the video's own pixel format (yuv420): with "auto" FFmpeg
  // converted every frame and back, which made the filters about three times slower.
  const steps = [
    `[0:v]format=yuv420p,zoompan=z='${move.z}':x='${move.x}':y='${move.y}':d=${frames}:s=${width}x${height}:fps=${FPS},setsar=1[bg]`,
    `[bg][1:v]overlay=0:0:format=yuv420[s0]`,
  ];
  subtitles.forEach((sub, k) => {
    const start = Math.max(0, sub.start).toFixed(3);
    const end = Math.min(seconds - 0.05, sub.end).toFixed(3);
    steps.push(`[s${k}][${k + 2}:v]overlay=${sub.image.x}:${sub.image.y}:format=yuv420:enable='between(t,${start},${end})'[s${k + 1}]`);
  });
  steps.push(
    `[s${subtitles.length}]fade=t=in:st=0:d=${fadeIn},fade=t=out:st=${(seconds - fadeOut).toFixed(3)}:d=${fadeOut},format=yuv420p[v]`
  );
  const filter = steps.join(";");

  await runFfmpeg(
    [
      // The filters are light now; one thread for them leaves the cores to the other scenes.
      "-filter_complex_threads", "1",
      "-i", bgPath,
      "-i", overlayPath,
      ...subtitlePaths.flatMap((file) => ["-i", file]),
      "-filter_complex", filter,
      "-map", "[v]",
      "-frames:v", String(frames),
      "-r", String(FPS),
      "-c:v", "libx264",
      "-preset", "veryfast",
      "-crf", "20",
      "-profile:v", "high",
      "-pix_fmt", "yuv420p",
      "-g", String(FPS * 2),
      "-threads", String(threads),
      "-an",
      clipPath,
    ],
    { signal }
  );
  await Promise.all([bgPath, overlayPath, ...subtitlePaths].map((file) => fs.promises.rm(file, { force: true })));
  return clipPath;
}

/** The first scene of the 16:9 video, as a 1280x720 JPEG. */
async function makeThumbnail(art: SceneArt): Promise<Buffer> {
  const { width, height } = FORMATS.landscape;
  const frame = await sharp(art.background)
    .resize(width, height)
    .composite([{ input: art.overlay }])
    .png()
    .toBuffer();
  return sharp(frame).resize(1280, 720).jpeg({ quality: 86, mozjpeg: true }).toBuffer();
}

export type VideoFiles = {
  landscape: string;
  portrait: string;
  thumbnail: string;
  /** SubRip subtitles for the whole video (always made, even when not burned in). */
  subtitles: string;
  durationSeconds: number;
};

/**
 * Records the voice and makes both videos in `dir`. Each scene is drawn and
 * encoded as soon as its voice is ready, several scenes at a time, while the
 * voice for later scenes is still being recorded.
 */
export async function makeVideos(
  script: VideoScript,
  photos: Map<number, Photo>,
  voice: TtsVoice,
  burnSubtitles: boolean,
  ctx: RenderContext,
  dir: string
): Promise<VideoFiles> {
  const scenes = script.scenes;
  const count = scenes.length;
  const { slots, threads } = encodePlan();
  const limits = { speech: createLimiter(VOICE_REQUESTS), timing: createLimiter(VOICE_REQUESTS) };
  const encode = createLimiter(slots);

  // The first failure, or a cancel from the worker, stops all the other work.
  const stopper = new AbortController();
  const signal = stopper.signal;
  const forwardCancel = () => stopper.abort(ctx.signal.reason);
  if (ctx.signal.aborted) forwardCancel();
  else ctx.signal.addEventListener("abort", forwardCancel, { once: true });
  const failed: { happened: boolean; error?: unknown } = { happened: false };
  const guard = <T,>(work: Promise<T>): Promise<T> =>
    work.catch((err) => {
      if (!failed.happened) Object.assign(failed, { happened: true, error: err });
      stopper.abort(err);
      throw err;
    });

  const first: { thumbnail: Buffer | null } = { thumbnail: null };
  let scenesDone = 0;
  const progress = () => `Recording the voice and making the scenes (${scenesDone} of ${count} done)`;
  await ctx.progress(progress());

  // Every promise below is awaited further down, so none can reject unhandled.
  const voiced = scenes.map((scene, i) => guard(voiceScene(scene, i, count, voice, limits, ctx, signal)));

  // Both clips of a scene, started as soon as its voice is ready.
  const clips = scenes.map((scene, i) =>
    guard(
      voiced[i].then(async ({ timing, captions }) => {
        const photo = scene.image >= 0 ? photos.get(scene.image) || null : null;
        // Waits for both clips even when one fails (the failure stops the other
        // at once), so no work is left running once this function has returned.
        const made = await Promise.allSettled(
          FORMAT_ORDER.map((format) =>
            guard(
              encode(async () => {
                signal.throwIfAborted();
                const art = await drawScene(scene, photo, script.video_title, format, { subtitles: burnSubtitles });
                if (format === "landscape" && i === 0) first.thumbnail = await makeThumbnail(art);
                const subs: { image: SubtitleImage; start: number; end: number }[] = [];
                if (burnSubtitles) {
                  for (const c of captions) {
                    const image = await drawSubtitle(c.text, format);
                    if (image && c.end > c.start) subs.push({ image, start: c.start, end: c.end });
                  }
                }
                signal.throwIfAborted();
                return renderClip(art, scene, i, count, timing.frames, format, dir, signal, subs, threads);
              })
            )
          )
        );
        const failedClip = made.find((m): m is PromiseRejectedResult => m.status === "rejected");
        if (failedClip) throw failedClip.reason;
        const [landscape, portrait] = made.map((m) => (m as PromiseFulfilledResult<string>).value);
        scenesDone++;
        await ctx.progress(progress());
        return { landscape, portrait };
      })
    )
  );

  // Narration: one track, levelled to a standard loudness, shared by both videos.
  // Mixed once every scene's voice is in, while the scenes are still encoding.
  const narration = guard(
    Promise.all(voiced).then(async (all) => {
      const pcmPath = path.join(dir, "narration.pcm");
      const audioPath = path.join(dir, "narration.m4a");
      await fs.promises.writeFile(
        pcmPath,
        buildNarration(
          all.map((v) => v.speech),
          all.map((v) => v.timing)
        )
      );
      await runFfmpeg(
        [
          "-f", "s16le", "-ar", String(PCM_SAMPLE_RATE), "-ac", "1", "-i", pcmPath,
          "-af", "loudnorm=I=-16:TP=-1.5:LRA=11,aresample=48000",
          "-ac", "2",
          "-c:a", "aac",
          "-b:a", "160k",
          audioPath,
        ],
        { signal }
      );
      return audioPath;
    })
  );

  await Promise.allSettled([...clips, narration]);
  ctx.signal.removeEventListener("abort", forwardCancel);
  if (failed.happened) throw failed.error;
  const all = await Promise.all(voiced);
  const sceneClips = await Promise.all(clips);
  const audioPath = await narration;

  // Subtitle file for the whole video.
  const srtPath = path.join(dir, "subtitles.srt");
  let offset = 0;
  const allCaptions: Caption[] = [];
  for (const { timing, captions } of all) {
    for (const c of captions) allCaptions.push({ text: c.text, start: offset + c.start, end: offset + c.end });
    offset += timing.frames / FPS;
  }
  await fs.promises.writeFile(srtPath, toSrt(allCaptions), "utf8");

  await ctx.progress("Joining the videos");
  const [landscape, portrait] = await Promise.all(
    FORMAT_ORDER.map(async (format) => {
      const listPath = path.join(dir, `${format}-list.txt`);
      await fs.promises.writeFile(listPath, sceneClips.map((c) => `file '${path.basename(c[format])}'`).join("\n"));
      const outPath = path.join(dir, `video-${format}.mp4`);
      await runFfmpeg(
        [
          "-f", "concat", "-safe", "0", "-i", listPath,
          "-i", audioPath,
          "-map", "0:v:0",
          "-map", "1:a:0",
          "-c", "copy",
          "-movflags", "+faststart",
          outPath,
        ],
        { signal: ctx.signal }
      );
      return outPath;
    })
  );
  await Promise.all(
    sceneClips.flatMap((c) => [c.landscape, c.portrait]).map((clip) => fs.promises.rm(clip, { force: true }))
  );

  const thumbnailPath = path.join(dir, "thumbnail.jpg");
  await fs.promises.writeFile(thumbnailPath, first.thumbnail || Buffer.alloc(0));

  return {
    landscape,
    portrait,
    thumbnail: thumbnailPath,
    subtitles: srtPath,
    durationSeconds: all.reduce((sum, v) => sum + v.timing.frames, 0) / FPS,
  };
}

// ---------------------------------------------------------------------------
// S3

function slugForFile(slug: string, postId: number): string {
  const clean = (slug || "")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 60);
  return clean || `article-${postId}`;
}

async function uploadFile(filePath: string, key: string, contentType: string, downloadName: string) {
  const { size } = await fs.promises.stat(filePath);
  await s3Client.send(
    new PutObjectCommand({
      Bucket: process.env.AWS_S3_BUCKET_NAME,
      Key: key,
      Body: fs.createReadStream(filePath),
      ContentLength: size,
      ContentType: contentType,
      // Links download the file; the <video> preview in the editor still plays.
      ContentDisposition: `attachment; filename="${downloadName}"`,
      // Each render gets new keys, so the files never change.
      CacheControl: "public, max-age=31536000, immutable",
    })
  );
}

/** Deletes old render outputs from S3. Failures are logged, not thrown. */
export async function deleteOutputs(keys: (string | null | undefined)[]) {
  const objects = keys.filter((k): k is string => typeof k === "string" && k.startsWith("uploads/review-videos/"));
  if (!objects.length) return;
  try {
    await s3Client.send(
      new DeleteObjectsCommand({
        Bucket: process.env.AWS_S3_BUCKET_NAME,
        Delete: { Objects: objects.map((Key) => ({ Key })), Quiet: true },
      })
    );
  } catch (err) {
    console.error("Could not delete old review video files:", objects, err);
  }
}

// ---------------------------------------------------------------------------

/** Renders a queued review video and uploads the results to S3. */
export async function renderReviewVideo(job: RenderJob, ctx: RenderContext): Promise<RenderResult> {
  if (!job.script_json) throw new Error("This video has no script.");
  const hash = scriptHash(job.script_json)!;
  const article = await loadArticleForVideo(Number(job.post_id));
  if (!article) throw new Error("The article for this video no longer exists.");

  let script: VideoScript;
  try {
    script = normalizeScript(JSON.parse(job.script_json), article.images.length);
  } catch (err) {
    throw new Error(`The saved script can't be used: ${(err as Error).message}`);
  }
  if (!script.scenes.some((scene) => scene.narration.trim())) {
    throw new Error("The script has no narration. Add narration to at least one scene.");
  }
  const voice = isTtsVoice(job.voice) ? job.voice : DEFAULT_VOICE;

  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), `review-video-${job.id}-`));
  try {
    await ctx.progress("Downloading photos");
    const photos = await loadPhotos(script, article.images);
    ctx.signal.throwIfAborted();

    const burnSubtitles = job.subtitles == null ? true : Boolean(Number(job.subtitles));
    const files = await makeVideos(script, photos, voice, burnSubtitles, ctx, dir);

    await ctx.progress("Uploading the videos");
    const now = new Date();
    const month = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}`;
    const slug = slugForFile(article.slug, article.id);
    const base = `uploads/review-videos/${month}/${job.id}-${slug}-${now.getTime()}`;
    const result: RenderResult = {
      landscapeKey: `${base}-16x9.mp4`,
      portraitKey: `${base}-9x16.mp4`,
      thumbnailKey: `${base}-thumbnail.jpg`,
      subtitlesKey: `${base}-subtitles.srt`,
      durationSeconds: files.durationSeconds,
      scriptHash: hash,
    };
    try {
      // All four at once; wait for every upload to end before deciding, so a
      // failure never leaves a late upload behind in S3.
      const uploads = await Promise.allSettled([
        uploadFile(files.landscape, result.landscapeKey, "video/mp4", `${slug}-16x9.mp4`),
        uploadFile(files.portrait, result.portraitKey, "video/mp4", `${slug}-9x16.mp4`),
        uploadFile(files.thumbnail, result.thumbnailKey, "image/jpeg", `${slug}-thumbnail.jpg`),
        uploadFile(files.subtitles, result.subtitlesKey, "application/x-subrip", `${slug}-subtitles.srt`),
      ]);
      const failedUpload = uploads.find((u): u is PromiseRejectedResult => u.status === "rejected");
      if (failedUpload) throw failedUpload.reason;
      ctx.signal.throwIfAborted();
    } catch (err) {
      await deleteOutputs([result.landscapeKey, result.portraitKey, result.thumbnailKey, result.subtitlesKey]);
      throw err;
    }
    return result;
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
