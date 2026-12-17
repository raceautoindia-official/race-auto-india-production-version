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
import { usageFromError, type UsageTotals } from "./claude";
import { downloadImage } from "./images";
import { downloadMediaObject, hdrToSdr, probeVideo, readMediaObject } from "./media";
import { scriptHash } from "./outputs";
import { shortenNarration, type LineToShorten } from "./script";
import { buildCaptions, toSrt, type Caption } from "./subtitles";
import { PCM_BYTES_PER_SAMPLE, PCM_SAMPLE_RATE, pcmSeconds, speakPcm, transcribeWords, type TimedWord } from "./tts";
import {
  DEFAULT_SPEED,
  DEFAULT_SYNC_MODE,
  DEFAULT_VOICE,
  VOICE_SPEED_FACTORS,
  countWords,
  fixedSceneSeconds,
  isTtsVoice,
  mediaWordLimit,
  normalizeScript,
  parseMediaPlan,
  type ArticleImage,
  type MediaItem,
  type ScriptScene,
  type Speed,
  type SyncMode,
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
  /** The editor's uploads, the sync mode and the voice speed (JSON). Missing before migration 010. */
  media_json?: string | null;
};

export type RenderContext = {
  signal: AbortSignal;
  progress: (message: string) => Promise<void>;
  /** Seconds of speech generated so far; counted even if the render later fails. */
  voiceSeconds: number;
  /** Claude tokens used (shortening lines for "Exact seconds"); counted even if the render later fails. */
  usage?: UsageTotals;
  /** Saves the script when the render changed it (lines shortened for "Exact seconds"), before the voice is recorded. */
  saveScript?: (json: string) => Promise<void>;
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

/** The editor's uploads used by the script: photos, and video clips saved in the render folder. */
export type LoadedMedia = {
  photos: Map<string, Photo>;
  /** Each video upload: its file, and any filters it needs (HDR phone clips get normal colour). Its photo is a still from the clip, for the layout and thumbnail. */
  videos: Map<string, ClipFile>;
};

export type ClipFile = { path: string; colour: string };

const noMedia = (): LoadedMedia => ({ photos: new Map(), videos: new Map() });

/** A still from a video clip (FFmpeg turns phone videos upright), at most 1920 pixels on the long side. */
async function stillFromVideo(clip: ClipFile, atSeconds: number, signal: AbortSignal): Promise<Buffer> {
  const still = `${clip.path}-still.jpg`;
  await runFfmpeg(
    [
      "-ss", atSeconds.toFixed(2),
      "-i", clip.path,
      "-frames:v", "1",
      "-vf", ["scale='if(gt(iw,ih),min(1920,iw),-2)':'if(gt(iw,ih),-2,min(1920,ih))'", clip.colour].filter(Boolean).join(","),
      "-q:v", "2",
      still,
    ],
    { signal }
  );
  try {
    return await fs.promises.readFile(still);
  } finally {
    await fs.promises.rm(still, { force: true });
  }
}

/**
 * Downloads the editor's uploads that the script uses. Unlike article photos,
 * an upload that can't be loaded stops the render with a clear message: the
 * editor chose it, so it shouldn't quietly go missing.
 */
export async function loadMedia(
  script: VideoScript,
  media: MediaItem[],
  dir: string,
  signal: AbortSignal
): Promise<LoadedMedia> {
  const used = new Set(script.scenes.map((s) => s.media).filter(Boolean));
  const items = media.filter((item) => used.has(item.id));
  const loaded = noMedia();
  // Every download ends before this returns, even after a failure, so nothing
  // is still writing into the render folder when it is removed.
  const failures: unknown[] = [];
  await mapLimit(items, 3, async (item) => {
    if (failures.length) return;
    const label = `Upload ${item.id}${item.note ? ` (${item.note})` : ""}`;
    try {
      signal.throwIfAborted();
      if (item.type === "photo") {
        const photo = await preparePhoto(await readMediaObject(item.key, signal));
        if (!photo) throw new Error("the photo can't be read");
        loaded.photos.set(item.id, photo);
        return;
      }
      const ext = (item.key.split(".").pop() || "mp4").toLowerCase().replace(/[^a-z0-9]/g, "");
      const file = path.join(dir, `media-${item.id}.${ext}`);
      await downloadMediaObject(item.key, file, signal);
      const probe = await probeVideo(file);
      if (!probe) throw new Error("no video found in the file");
      const clip: ClipFile = { path: file, colour: await hdrToSdr(probe.hdr) };
      const still = await preparePhoto(await stillFromVideo(clip, Math.min(1, (probe.duration || 2) / 2), signal));
      if (!still) throw new Error("the video can't be read");
      loaded.photos.set(item.id, still);
      loaded.videos.set(item.id, clip);
    } catch (err) {
      failures.push(signal.aborted ? err : new Error(`${label} could not be loaded: ${(err as Error).message}`));
    }
  });
  if (failures.length) throw failures[0];
  return loaded;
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
  signal: AbortSignal,
  dir: string,
  syncMode: SyncMode = DEFAULT_SYNC_MODE,
  voiceSpeed: Speed = DEFAULT_SPEED
): Promise<VoicedScene> {
  let speech = await limits.speech(() => {
    signal.throwIfAborted();
    return speakPcm(scene.narration, voice, signal);
  });
  ctx.voiceSeconds += pcmSeconds(speech);

  // A scene with the editor's photo or clip lasts a set time. Narration a little
  // too long for it is read slightly faster (up to 1.25x, or 1.5x for "Exact
  // seconds") to fit. With "Voice decides", a scene with a voice follows it instead.
  const fixed = syncMode === "voice" && speech.length ? null : fixedSeconds(scene);
  const tempo = voiceTempo(speech, fixed, index, syncMode, voiceSpeed);
  if (speech.length && Math.abs(tempo - 1) > 0.01) {
    speech = await changeTempo(speech, tempo, path.join(dir, `speech-${index}`), signal);
  }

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
  const timing = sceneTiming(speech, index, count, fixed);
  if (fixed && timing.frames > Math.round(fixed * FPS)) {
    console.warn(
      `Scene ${index + 1}: the voiceover doesn't fit its ${fixed} seconds even read faster, so the scene lasts ${(timing.frames / FPS).toFixed(1)} seconds.`
    );
  }
  const clipEnd = timing.frames / FPS - 0.05;
  const captions = buildCaptions(scene.narration, pcmSeconds(speech), heard).map((c) => ({
    text: c.text,
    start: timing.leadSeconds + c.start,
    end: Math.min(timing.leadSeconds + c.end, clipEnd),
  }));
  return { speech, timing, captions };
}

/** Pause before the voice starts in a scene. */
const leadFor = (index: number) => (index === 0 ? 0.7 : 0.35);
/** Pause after the voice in a fixed-length (media) scene. */
const MEDIA_TAIL = 0.3;
const MAX_SPEED_UP = 1.25;
/** "Exact seconds": lines are shortened first, then read up to this much faster. */
const EXACT_MAX_SPEED_UP = 1.5;

/** The set length of a scene showing the editor's upload (or a card given seconds), or null for a normal scene. */
function fixedSeconds(scene: ScriptScene): number | null {
  return fixedSceneSeconds(scene);
}

/**
 * How fast a scene's voice is played: the chosen voice speed, or faster when
 * the scene has set seconds and the voice doesn't fit them. That speed-up is at
 * most the sync limit over the chosen speed (1.25x, or 1.5x for "Exact
 * seconds"), and never past the limit over the normal pace, so a Fast voice is
 * not rushed further. A Slow voice stays slow wherever it fits.
 */
export function voiceTempo(
  speech: Buffer,
  fixed: number | null,
  index: number,
  syncMode: SyncMode = DEFAULT_SYNC_MODE,
  voiceSpeed: Speed = DEFAULT_SPEED
): number {
  const chosen = VOICE_SPEED_FACTORS[voiceSpeed];
  if (!fixed || !speech.length) return chosen;
  const room = fixed - leadFor(index) - MEDIA_TAIL;
  if (room <= 0) return chosen;
  const limit = syncMode === "exact" ? EXACT_MAX_SPEED_UP : MAX_SPEED_UP;
  const ceiling = Math.max(chosen, Math.min(chosen * limit, limit));
  const needed = pcmSeconds(speech) / room;
  return Math.min(ceiling, Math.max(chosen, needed));
}

/** Plays speech faster or slower without changing the pitch (FFmpeg atempo). */
async function changeTempo(pcm: Buffer, factor: number, base: string, signal: AbortSignal): Promise<Buffer> {
  const pcmArgs = ["-f", "s16le", "-ar", String(PCM_SAMPLE_RATE), "-ac", "1"];
  const inPath = `${base}-in.pcm`;
  const outPath = `${base}-tempo.pcm`;
  try {
    await fs.promises.writeFile(inPath, pcm);
    await runFfmpeg([...pcmArgs, "-i", inPath, "-filter:a", `atempo=${factor.toFixed(3)}`, ...pcmArgs, outPath], { signal });
    return await fs.promises.readFile(outPath);
  } finally {
    await Promise.all([inPath, outPath].map((file) => fs.promises.rm(file, { force: true })));
  }
}

/**
 * Scene length: a short pause, the narration, then a pause before the next
 * scene. A scene with the editor's upload lasts exactly its set seconds, unless
 * its narration (already sped up) still doesn't fit; then it is just long enough.
 */
function sceneTiming(speech: Buffer, index: number, count: number, fixed: number | null = null): Timing {
  const spoken = pcmSeconds(speech);
  if (fixed) {
    if (spoken <= 0) return { frames: Math.round(fixed * FPS), leadSeconds: 0 };
    // A voice a fraction over (after speeding up) just shortens the closing pause.
    const needed = leadFor(index) + spoken + MEDIA_TAIL;
    const fits = needed <= fixed + MEDIA_TAIL * 0.6;
    return { frames: fits ? Math.round(fixed * FPS) : Math.ceil(needed * FPS), leadSeconds: leadFor(index) };
  }
  if (spoken <= 0) return { frames: 4 * FPS, leadSeconds: 0 }; // silent scene
  const lead = leadFor(index);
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
  threads = 1,
  clip: ClipFile | null = null
): Promise<string> {
  const { width, height } = FORMATS[format];
  const name = `${format}-${String(index).padStart(3, "0")}`;
  const bgPath = path.join(dir, `${name}-bg.jpg`);
  const overlayPath = path.join(dir, `${name}-text.png`);
  const clipPath = path.join(dir, `${name}.mp4`);
  if (!clip) await fs.promises.writeFile(bgPath, art.background);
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
    clip
      ? clipBackground(art, width, height, clip.colour)
      : `[0:v]format=yuv420p,zoompan=z='${move.z}':x='${move.x}':y='${move.y}':d=${frames}:s=${width}x${height}:fps=${FPS},setsar=1[bg]`,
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
      // A clip shorter than its scene plays again from the start.
      ...(clip ? ["-stream_loop", "-1", "-i", clip.path] : ["-i", bgPath]),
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

const even = (n: number) => Math.max(2, 2 * Math.round(n / 2));

/**
 * FFmpeg filters that turn the editor's clip into the scene background, laid
 * out like a photo: filling the frame, or whole on a blurred, darkened copy of
 * itself when its shape is far from the frame's.
 */
function clipBackground(art: SceneArt, width: number, height: number, colour: string): string {
  // HDR clips are scaled down first (the colour conversion is slow at full size), then given normal colour.
  const longSide = Math.max(width, height);
  const input = colour
    ? `[0:v]fps=${FPS},scale='if(gt(iw,ih),min(iw,${longSide}),-2)':'if(gt(iw,ih),-2,min(ih,${longSide}))',${colour}`
    : `[0:v]fps=${FPS},format=yuv420p`;
  const placement = art.placement;
  if (!placement || placement.mode === "cover") {
    return `${input},scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},setsar=1[bg]`;
  }
  const { rect } = placement;
  const smallW = even(width / 8);
  const smallH = even(height / 8);
  return [
    `${input},split=2[clipa][clipb]`,
    `[clipa]scale=${smallW}:${smallH}:force_original_aspect_ratio=increase,crop=${smallW}:${smallH},boxblur=6:2,lutyuv=y=val*0.5,scale=${width}:${height},setsar=1[blur]`,
    `[clipb]scale=${even(rect.w)}:${even(rect.h)},setsar=1[fg]`,
    `[blur][fg]overlay=${Math.round(rect.x)}:${Math.round(rect.y)}:format=yuv420[bg]`,
  ].join(";");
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
  dir: string,
  media: LoadedMedia = noMedia(),
  syncMode: SyncMode = DEFAULT_SYNC_MODE,
  voiceSpeed: Speed = DEFAULT_SPEED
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
  const voiced = scenes.map((scene, i) =>
    guard(voiceScene(scene, i, count, voice, limits, ctx, signal, dir, syncMode, voiceSpeed))
  );

  // Both clips of a scene, started as soon as its voice is ready.
  const clips = scenes.map((scene, i) =>
    guard(
      voiced[i].then(async ({ timing, captions }) => {
        const photo = scene.media
          ? media.photos.get(scene.media) || null
          : scene.image >= 0
            ? photos.get(scene.image) || null
            : null;
        const clip = scene.media ? media.videos.get(scene.media) || null : null;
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
                return renderClip(art, scene, i, count, timing.frames, format, dir, signal, subs, threads, clip);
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

/** Scenes with set seconds whose narration has more words than fit in them at the chosen voice speed. */
function linesTooLong(script: VideoScript, voiceSpeed: Speed): LineToShorten[] {
  return script.scenes.flatMap((scene, index) => {
    const seconds = fixedSceneSeconds(scene);
    if (!seconds || !scene.narration.trim()) return [];
    const maxWords = mediaWordLimit(seconds, voiceSpeed);
    return countWords(scene.narration) > maxWords ? [{ index, seconds, maxWords }] : [];
  });
}

function addTokens(ctx: RenderContext, usage: UsageTotals) {
  if (!ctx.usage) return;
  ctx.usage.input += usage.input;
  ctx.usage.output += usage.output;
  ctx.usage.searches += usage.searches;
}

/**
 * "Exact seconds": has Claude shorten the lines too long for their scene.
 * Null when nothing changed. If Claude can't be reached, the lines stay as they
 * are and are read faster (up to 1.5x) instead.
 */
async function shortenForExactSeconds(script: VideoScript, ctx: RenderContext, voiceSpeed: Speed): Promise<VideoScript | null> {
  const targets = linesTooLong(script, voiceSpeed);
  if (!targets.length) return null;
  await ctx.progress(
    `Shortening ${targets.length} voiceover line${targets.length === 1 ? "" : "s"} to fit ${targets.length === 1 ? "its" : "their"} seconds`
  );
  try {
    const { lines, usage } = await shortenNarration(script, targets, ctx.signal);
    addTokens(ctx, usage);
    if (!lines.size) return null;
    return {
      ...script,
      scenes: script.scenes.map((scene, i) => (lines.has(i) ? { ...scene, narration: lines.get(i)! } : scene)),
    };
  } catch (err) {
    const used = usageFromError(err);
    if (used) addTokens(ctx, used);
    if (ctx.signal.aborted) throw err;
    console.warn(`Lines not shortened, so they are read faster instead: ${(err as Error).message}`);
    return null;
  }
}

/** Renders a queued review video and uploads the results to S3. */
export async function renderReviewVideo(job: RenderJob, ctx: RenderContext): Promise<RenderResult> {
  if (!job.script_json) throw new Error("This video has no script.");
  let hash = scriptHash(job.script_json)!;
  const article = await loadArticleForVideo(Number(job.post_id));
  if (!article) throw new Error("The article for this video no longer exists.");

  let media: MediaItem[] = [];
  let syncMode: SyncMode = DEFAULT_SYNC_MODE;
  let voiceSpeed: Speed = DEFAULT_SPEED;
  try {
    const plan = parseMediaPlan(job.media_json ? JSON.parse(job.media_json) : []);
    media = plan.items;
    syncMode = plan.syncMode;
    voiceSpeed = plan.voiceSpeed;
  } catch {
    // Unreadable upload list: the scenes that used uploads get a plain background.
  }
  let script: VideoScript;
  try {
    script = normalizeScript(JSON.parse(job.script_json), article.images.length, media);
  } catch (err) {
    throw new Error(`The saved script can't be used: ${(err as Error).message}`);
  }
  if (!script.scenes.some((scene) => scene.narration.trim())) {
    throw new Error("The script has no narration. Add narration to at least one scene.");
  }
  const voice = isTtsVoice(job.voice) ? job.voice : DEFAULT_VOICE;

  if (syncMode === "exact") {
    const shortened = await shortenForExactSeconds(script, ctx, voiceSpeed);
    if (shortened) {
      script = shortened;
      const json = JSON.stringify(script);
      hash = scriptHash(json)!;
      // Saved now, so the editor sees the shorter lines and a retry doesn't shorten again.
      await ctx.saveScript?.(json);
    }
  }

  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), `review-video-${job.id}-`));
  try {
    await ctx.progress("Downloading photos");
    const [photos, uploads] = await Promise.all([
      loadPhotos(script, article.images),
      loadMedia(script, media, dir, ctx.signal),
    ]);
    ctx.signal.throwIfAborted();

    const burnSubtitles = job.subtitles == null ? true : Boolean(Number(job.subtitles));
    const files = await makeVideos(script, photos, voice, burnSubtitles, ctx, dir, uploads, syncMode, voiceSpeed);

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
