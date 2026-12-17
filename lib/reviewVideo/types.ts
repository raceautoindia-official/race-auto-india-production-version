// Shared types for the review-video feature. Safe to import from client components
// (no server-only imports here).

export type LengthPreset = "short" | "standard" | "long";

export const LENGTH_PRESETS: Record<
  LengthPreset,
  { label: string; minWords: number; maxWords: number; minScenes: number; maxScenes: number }
> = {
  // Narration runs at roughly 150 words per minute.
  short: { label: "Short (60–90 sec)", minWords: 150, maxWords: 225, minScenes: 5, maxScenes: 8 },
  standard: { label: "Standard (2–3 min)", minWords: 300, maxWords: 450, minScenes: 8, maxScenes: 14 },
  long: { label: "Long (4–6 min)", minWords: 600, maxWords: 900, minScenes: 14, maxScenes: 24 },
};

export const WORDS_PER_MINUTE = 150;

/**
 * Typical waits shown on the review-video pages, in minutes. Rendering takes
 * longer for longer videos and depends on the server's CPU cores.
 */
export const TYPICAL_MINUTES: {
  /** One Claude step: the research or the script. */
  claudeStep: string;
  /** Rendering both videos. */
  render: Record<LengthPreset, string>;
  /** From Create video to the finished MP4s. */
  oneClick: Record<LengthPreset, string>;
} = {
  claudeStep: "1–4",
  render: { short: "1–3", standard: "2–6", long: "5–12" },
  oneClick: { short: "2–7", standard: "4–10", long: "7–16" },
};

export function isLengthPreset(value: unknown): value is LengthPreset {
  return value === "short" || value === "standard" || value === "long";
}

export type VideoStatus =
  | "researching"
  | "facts_ready"
  | "scripting"
  | "script_ready"
  | "render_queued"
  | "rendering"
  | "done"
  | "failed";

export const IN_PROGRESS_STATUSES: VideoStatus[] = ["researching", "scripting"];
export const RENDER_STATUSES: VideoStatus[] = ["render_queued", "rendering"];

/** OpenAI voices offered for the voiceover: male voices first, then female, then neutral. */
export const TTS_VOICES = [
  "onyx",
  "ash",
  "echo",
  "fable",
  "coral",
  "nova",
  "shimmer",
  "sage",
  "alloy",
] as const;

export type TtsVoice = (typeof TTS_VOICES)[number];
/** Male: used unless the editor picks Female. */
export const DEFAULT_VOICE: TtsVoice = "onyx";
/** Used when the editor picks Female on the Create video form. */
export const DEFAULT_FEMALE_VOICE: TtsVoice = "coral";

export type VoiceGender = "male" | "female" | "neutral";
export const VOICE_GENDERS: Record<TtsVoice, VoiceGender> = {
  onyx: "male",
  ash: "male",
  echo: "male",
  fable: "male",
  coral: "female",
  nova: "female",
  shimmer: "female",
  sage: "female",
  alloy: "neutral",
};

export function isTtsVoice(value: unknown): value is TtsVoice {
  return typeof value === "string" && (TTS_VOICES as readonly string[]).includes(value);
}

/** "Onyx" */
export function voiceName(voice: string): string {
  return voice.charAt(0).toUpperCase() + voice.slice(1);
}

/** "Onyx (male)" */
export function voiceLabel(voice: string): string {
  return isTtsVoice(voice) ? `${voiceName(voice)} (${VOICE_GENDERS[voice]})` : voiceName(voice);
}

/**
 * Rough OpenAI cost per minute of narration, US dollars: the voice
 * (gpt-4o-mini-tts, ~$0.015) plus subtitle timing (whisper-1, ~$0.006).
 */
export const TTS_USD_PER_MINUTE = 0.021;

export const SCENE_TYPES = [
  "intro",
  "photo",
  "specs",
  "price",
  "comparison",
  "pros_cons",
  "verdict",
  "outro",
] as const;

export type SceneType = (typeof SCENE_TYPES)[number];

export const SCENE_TYPE_LABELS: Record<SceneType, string> = {
  intro: "Intro",
  photo: "Photo",
  specs: "Specs card",
  price: "Price card",
  comparison: "Comparison card",
  pros_cons: "Pros & cons card",
  verdict: "Verdict card",
  outro: "Outro",
};

/** A comparison card's table: column names, then one row per model (the reviewed vehicle first). */
export type ComparisonTable = { columns: string[]; rows: string[][] };

export type ScriptScene = {
  type: SceneType;
  /** Short on-screen heading. */
  heading: string;
  /** Voiceover text for this scene. */
  narration: string;
  /** On-screen bullet points (specs, price lines, pros, verdict points). */
  points: string[];
  /** Cons; used by pros_cons scenes only. */
  cons: string[];
  /** Index into the article's image list, or -1 for no photo. */
  image: number;
  /** Where the scene's facts come from: "article" and/or fact ids such as "F3". */
  sources: string[];
  /** An editor upload (a MediaItem id such as "M2") shown instead of a photo. Intro and photo scenes only. */
  media?: string;
  /** How long a media scene (or a comparison card given seconds) lasts: exactly this long. */
  seconds?: number;
  /** Comparison cards only. */
  table?: ComparisonTable;
};

// ---------------------------------------------------------------------------
// Editor uploads: photos and video clips added when creating a video.

export const MEDIA_KINDS = ["exterior", "interior", "performance", "testing", "competitor"] as const;
export type MediaKind = (typeof MEDIA_KINDS)[number];

export const MEDIA_KIND_LABELS: Record<MediaKind, string> = {
  exterior: "Exterior",
  interior: "Interior",
  performance: "Performance",
  testing: "Testing",
  competitor: "Competitor",
};

export type MediaType = "photo" | "video";

export type MediaItem = {
  /** "M1", "M2"... in the order the editor arranged them. */
  id: string;
  kind: MediaKind;
  type: MediaType;
  /** S3 key of the uploaded file. */
  key: string;
  /** S3 key of a small JPEG preview. */
  thumb_key: string;
  /** How long it shows in the video, in seconds. */
  seconds: number;
  /** What it shows, from the editor, e.g. "Dashboard" or "Ashok Leyland 2820". */
  note: string;
  /** Shape of the picture as displayed (for videos, after rotation). */
  width: number;
  height: number;
  /** Length of a video clip in seconds (null for photos). */
  duration: number | null;
};

/** Uploads live under this S3 folder; anything else is refused. */
export const MEDIA_KEY_PREFIX = "uploads/review-videos/media/";

export const MEDIA_LIMITS = {
  /** Photos and videos together, in each section (checked when a video is created). */
  perSection: 5,
  /** In all: every section full (5 sections x 5). */
  maxItems: 25,
  minSeconds: 2,
  maxSeconds: 30,
  photoSeconds: 5,
  videoSeconds: 8,
  maxPhotoMb: 25,
  maxVideoMb: 300,
  maxKeywords: 12,
};

export const MEDIA_EXTENSIONS: Record<MediaType, string[]> = {
  photo: ["jpg", "jpeg", "png", "webp", "avif"],
  video: ["mp4", "mov", "m4v", "webm"],
};

/** Photo or video, from a file name; null if the type isn't supported. */
export function mediaTypeOf(fileName: string): MediaType | null {
  const ext = (fileName.split(".").pop() || "").toLowerCase();
  if (MEDIA_EXTENSIONS.photo.includes(ext)) return "photo";
  if (MEDIA_EXTENSIONS.video.includes(ext)) return "video";
  return null;
}

/** Whole seconds within the allowed range. */
export function clampSeconds(value: unknown, fallback: number): number {
  const n = Math.round(Number(value));
  const v = Number.isFinite(n) && n > 0 ? n : fallback;
  return Math.min(MEDIA_LIMITS.maxSeconds, Math.max(MEDIA_LIMITS.minSeconds, v));
}

/**
 * Most words of narration that fit a media scene of this length, leaving the
 * short pauses at the start and end of the scene. A faster voice fits more words.
 */
export function mediaWordLimit(seconds: number, voiceSpeed: Speed = DEFAULT_SPEED): number {
  return Math.max(0, Math.floor((seconds - 1) * 2.3 * VOICE_SPEED_FACTORS[voiceSpeed]));
}

// ---------------------------------------------------------------------------
// Pace: how fast the voice reads, and how often the picture changes.

export const SPEEDS = ["slow", "normal", "fast"] as const;
export type Speed = (typeof SPEEDS)[number];
export const DEFAULT_SPEED: Speed = "normal";

export const SPEED_LABELS: Record<Speed, string> = { slow: "Slow", normal: "Normal", fast: "Fast" };

export function isSpeed(value: unknown): value is Speed {
  return typeof value === "string" && (SPEEDS as readonly string[]).includes(value);
}

/** How fast the voiceover is played (pitch unchanged), against the normal reading pace. */
export const VOICE_SPEED_FACTORS: Record<Speed, number> = { slow: 0.9, normal: 1, fast: 1.15 };

export const VOICE_SPEED_HELP: Record<Speed, string> = {
  slow: "About 10% slower: calm and easy to follow. The video runs a little longer.",
  normal: "The standard reading pace.",
  fast: "About 15% faster: brisk, good for Shorts and Reels. The video runs a little shorter.",
};

/** How many scenes the script has, against the normal number for its length. */
const PICTURE_SPEED_SCENES: Record<Speed, number> = { slow: 0.65, normal: 1, fast: 1.5 };

export const PICTURE_SPEED_HELP: Record<Speed, string> = {
  slow: "Fewer, longer scenes: each picture stays on screen longer.",
  normal: "The standard number of scenes.",
  fast: "More, shorter scenes: the picture changes more often. Best when the article has plenty of photos or you add your own.",
};

/** The number of scenes Claude is asked for: the length's range, scaled by the picture speed. */
export function sceneRange(preset: LengthPreset, pictureSpeed: Speed = DEFAULT_SPEED): { minScenes: number; maxScenes: number } {
  const length = LENGTH_PRESETS[preset];
  const factor = PICTURE_SPEED_SCENES[pictureSpeed];
  const minScenes = Math.max(4, Math.round(length.minScenes * factor));
  const maxScenes = Math.max(minScenes + 1, Math.round(length.maxScenes * factor));
  return { minScenes, maxScenes };
}

/**
 * Splits a section's total seconds evenly over its photos and videos, each
 * 2-30 seconds (so the parts can add up to less or more than asked).
 * Earlier items get any spare second.
 */
export function splitSeconds(total: number, count: number): number[] {
  if (count <= 0) return [];
  const { minSeconds, maxSeconds } = MEDIA_LIMITS;
  const sum = Math.min(count * maxSeconds, Math.max(count * minSeconds, Math.round(Number(total) || 0)));
  const base = Math.floor(sum / count);
  const extra = sum - base * count;
  return Array.from({ length: count }, (_, i) => base + (i < extra ? 1 : 0));
}

/** How long a comparison card may be given (seconds). */
export const CARD_SECONDS = { min: 6, max: 30 };

/** Whole seconds for a comparison card, or null when not set. */
export function clampCardSeconds(value: unknown): number | null {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.min(CARD_SECONDS.max, Math.max(CARD_SECONDS.min, n));
}

/**
 * The first section with more photos and videos than MEDIA_LIMITS.perSection, or null.
 * Checked for new videos only: older ones keep what they were made with.
 */
export function sectionOverLimit(items: { kind: MediaKind }[]): MediaKind | null {
  return MEDIA_KINDS.find((kind) => items.filter((item) => item.kind === kind).length > MEDIA_LIMITS.perSection) ?? null;
}

/** Coerces an untrusted media list (from the form or the database). Renumbers ids M1, M2... */
export function normalizeMedia(input: unknown): MediaItem[] {
  const list = Array.isArray(input) ? input : [];
  const out: MediaItem[] = [];
  for (const raw of list) {
    if (out.length >= MEDIA_LIMITS.maxItems) break;
    const kind = (MEDIA_KINDS as readonly string[]).includes(raw?.kind) ? (raw.kind as MediaKind) : null;
    const type: MediaType | null = raw?.type === "photo" || raw?.type === "video" ? raw.type : null;
    const key = typeof raw?.key === "string" ? raw.key.trim() : "";
    const thumb = typeof raw?.thumb_key === "string" ? raw.thumb_key.trim() : "";
    const safe = (k: string) => k.startsWith(MEDIA_KEY_PREFIX) && !k.includes("..") && k.length < 300;
    if (!kind || !type || !safe(key) || !safe(thumb)) continue;
    const width = Math.round(Number(raw?.width));
    const height = Math.round(Number(raw?.height));
    const duration = Number(raw?.duration);
    out.push({
      id: `M${out.length + 1}`,
      kind,
      type,
      key,
      thumb_key: thumb,
      seconds: clampSeconds(raw?.seconds, type === "video" ? MEDIA_LIMITS.videoSeconds : MEDIA_LIMITS.photoSeconds),
      note: (typeof raw?.note === "string" ? raw.note : "").replace(/\s+/g, " ").trim().slice(0, 120),
      width: width > 0 ? width : 1600,
      height: height > 0 ? height : 900,
      duration: type === "video" && Number.isFinite(duration) && duration > 0 ? duration : null,
    });
  }
  return out;
}

/**
 * How the voice and the set seconds of a scene with the editor's photo or clip
 * (or a comparison card given seconds) are kept in step when they don't match.
 * fit: the scene keeps its seconds; the voice is read up to 1.25x faster, and
 *   the scene grows only if it still doesn't fit (the way it always worked).
 * voice: a scene with narration lasts as long as its voice; its seconds are a guide.
 * exact: the scene keeps its seconds; lines too long are shortened by Claude
 *   before the voice is recorded, and the voice may be read up to 1.5x faster.
 */
export const SYNC_MODES = ["fit", "voice", "exact"] as const;
export type SyncMode = (typeof SYNC_MODES)[number];
export const DEFAULT_SYNC_MODE: SyncMode = "fit";

export const SYNC_MODE_LABELS: Record<SyncMode, string> = {
  fit: "Clips keep their seconds",
  voice: "Voice decides",
  exact: "Exact seconds",
};

export const SYNC_MODE_HELP: Record<SyncMode, string> = {
  fit: "A voiceover a little too long is read up to 1.25x faster; if it still doesn't fit, that scene runs longer.",
  voice: "Each scene lasts as long as its voiceover, so nothing is rushed. Scenes without voiceover keep their seconds; a clip shorter than its voiceover plays again.",
  exact: "Scenes keep exactly their seconds. Claude shortens any voiceover too long for its scene before recording, and the voice may be read up to 1.5x faster.",
};

export function isSyncMode(value: unknown): value is SyncMode {
  return typeof value === "string" && (SYNC_MODES as readonly string[]).includes(value);
}

/**
 * What a video's media_json holds: the editor's uploads and, when the
 * Competitor section had a total but no files, how long the comparison card
 * lasts; the sync mode; and the voice and picture speeds.
 */
export type MediaPlan = {
  items: MediaItem[];
  comparisonSeconds: number | null;
  syncMode?: SyncMode;
  voiceSpeed?: Speed;
  pictureSpeed?: Speed;
};

/** Reads media_json: a plain upload list, or {items, comparison_seconds, sync, voice_speed, picture_speed}. */
export function parseMediaPlan(input: unknown): Required<MediaPlan> {
  const obj: any = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  return {
    items: normalizeMedia(Array.isArray(input) ? input : obj.items),
    comparisonSeconds: clampCardSeconds(obj.comparison_seconds),
    syncMode: isSyncMode(obj.sync) ? obj.sync : DEFAULT_SYNC_MODE,
    voiceSpeed: isSpeed(obj.voice_speed) ? obj.voice_speed : DEFAULT_SPEED,
    pictureSpeed: isSpeed(obj.picture_speed) ? obj.picture_speed : DEFAULT_SPEED,
  };
}

/** What to store in media_json: a plain list unless a setting isn't the default; null when there is nothing. */
export function mediaPlanJson(plan: MediaPlan): string | null {
  const changed = <T,>(value: T | undefined, standard: T) => (value !== undefined && value !== standard ? value : null);
  const sync = changed(plan.syncMode, DEFAULT_SYNC_MODE);
  const voiceSpeed = changed(plan.voiceSpeed, DEFAULT_SPEED);
  const pictureSpeed = changed(plan.pictureSpeed, DEFAULT_SPEED);
  if (plan.comparisonSeconds || sync || voiceSpeed || pictureSpeed) {
    return JSON.stringify({
      items: plan.items,
      ...(plan.comparisonSeconds ? { comparison_seconds: plan.comparisonSeconds } : {}),
      ...(sync ? { sync } : {}),
      ...(voiceSpeed ? { voice_speed: voiceSpeed } : {}),
      ...(pictureSpeed ? { picture_speed: pictureSpeed } : {}),
    });
  }
  return plan.items.length ? JSON.stringify(plan.items) : null;
}

/** Keywords from a list or a comma-separated string: trimmed, no repeats. */
export function parseKeywords(input: unknown): string[] {
  const parts = Array.isArray(input) ? input : typeof input === "string" ? input.split(/[,\n]/) : [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of parts) {
    const word = (typeof part === "string" ? part : "").replace(/\s+/g, " ").trim().slice(0, 60);
    if (!word || seen.has(word.toLowerCase())) continue;
    seen.add(word.toLowerCase());
    out.push(word);
    if (out.length >= MEDIA_LIMITS.maxKeywords) break;
  }
  return out;
}

export type VideoScript = {
  video_title: string;
  description: string;
  scenes: ScriptScene[];
};

export type ResearchFact = {
  id: string;
  topic: string;
  statement: string;
  source_url: string;
  source_title: string;
  approved: boolean;
};

export type ResearchResult = {
  /** false when the article already had enough for the chosen length. */
  needed: boolean;
  gaps: string[];
  notes: string;
  facts: ResearchFact[];
};

export type ArticleImage = {
  url: string;
  source: "main" | "gallery" | "content";
};

export function countWords(text: string): number {
  const trimmed = text.trim();
  return trimmed ? trimmed.split(/\s+/).length : 0;
}

/** Scene types that can show an editor upload. */
export const MEDIA_SCENE_TYPES: SceneType[] = ["intro", "photo"];

export const COMPARISON_LIMITS = { columns: 5, rows: 5, cellChars: 40 };

/**
 * Coerces an untrusted script (from Claude or from the editor form) into a valid
 * VideoScript. Unknown scene types become "photo"; image indexes outside the
 * image list become -1; media ids not in `media` are dropped. Throws if the
 * overall shape is unusable.
 */
export function normalizeScript(input: any, imageCount: number, media: MediaItem[] = []): VideoScript {
  if (!input || typeof input !== "object" || !Array.isArray(input.scenes)) {
    throw new Error("Script must be an object with a scenes array");
  }
  if (input.scenes.length === 0) throw new Error("Script has no scenes");
  if (input.scenes.length > 60) throw new Error("Script has too many scenes (max 60)");

  const str = (v: unknown, max: number) =>
    (typeof v === "string" ? v : "").replace(/\r\n/g, "\n").trim().slice(0, max);
  const strList = (v: unknown, maxItems: number, maxLen: number) =>
    (Array.isArray(v) ? v : [])
      .map((item) => str(item, maxLen))
      .filter(Boolean)
      .slice(0, maxItems);
  const mediaById = new Map(media.map((item) => [item.id, item]));

  const scenes: ScriptScene[] = input.scenes.map((scene: any) => {
    const type: SceneType = (SCENE_TYPES as readonly string[]).includes(scene?.type)
      ? scene.type
      : "photo";
    const imageNum = Number(scene?.image);
    const image =
      Number.isInteger(imageNum) && imageNum >= 0 && imageNum < imageCount ? imageNum : -1;
    const out: ScriptScene = {
      type,
      heading: str(scene?.heading, 120),
      narration: str(scene?.narration, 3000),
      points: strList(scene?.points, 12, 200),
      cons: type === "pros_cons" ? strList(scene?.cons, 12, 200) : [],
      image,
      sources: strList(scene?.sources, 20, 20),
    };
    // Optional fields are only added when used, so scripts without them keep
    // exactly the shape (and the hash) they had before.
    const item = typeof scene?.media === "string" ? mediaById.get(scene.media.trim()) : undefined;
    if (item && MEDIA_SCENE_TYPES.includes(type)) {
      out.media = item.id;
      out.seconds = clampSeconds(scene?.seconds, item.seconds);
      out.image = -1;
    }
    if (type === "comparison") {
      const table = normalizeTable(scene?.table, str);
      if (table) {
        out.table = table;
        // A card the editor gave a set length (Competitor total with no files).
        const seconds = clampCardSeconds(scene?.seconds);
        if (seconds) out.seconds = seconds;
      }
    }
    return out;
  });

  return {
    video_title: str(input.video_title, 200),
    description: str(input.description, 5000),
    scenes,
  };
}

/** A comparison table with 2+ columns and 1+ rows, every row as wide as the header; null otherwise. */
function normalizeTable(input: any, str: (v: unknown, max: number) => string): ComparisonTable | null {
  const { columns: maxColumns, rows: maxRows, cellChars } = COMPARISON_LIMITS;
  const columns = (Array.isArray(input?.columns) ? input.columns : [])
    .slice(0, maxColumns)
    .map((c: unknown) => str(c, cellChars) || "—");
  if (columns.length < 2) return null;
  const rows = (Array.isArray(input?.rows) ? input.rows : [])
    .filter((row: unknown) => Array.isArray(row))
    .map((row: unknown[]) => columns.map((_: string, i: number) => str(row[i], cellChars) || "—"))
    .filter((row: string[]) => row[0] !== "—")
    .slice(0, maxRows);
  if (rows.length === 0) return null;
  return { columns, rows };
}

/**
 * A scene's set length in seconds: one showing the editor's upload, or a
 * comparison card (with its table) given seconds. Null when the scene's
 * length follows its narration.
 */
export function fixedSceneSeconds(scene: ScriptScene): number | null {
  if (!scene.seconds) return null;
  if (scene.media) return scene.seconds;
  // Same test as normalizeTable: 2+ columns and a row naming a model (the editor's form may hold a half-typed table).
  const table = scene.table;
  const named = (row: string[]) => {
    const cell = (row[0] || "").trim();
    return cell !== "" && cell !== "—";
  };
  if (scene.type === "comparison" && table && table.columns.length >= 2 && table.rows.some(named)) {
    return scene.seconds;
  }
  return null;
}

/** Seconds a script's fixed-length scenes add up to. */
export function mediaSceneSeconds(scenes: ScriptScene[]): number {
  return scenes.reduce((sum, s) => sum + (fixedSceneSeconds(s) || 0), 0);
}
