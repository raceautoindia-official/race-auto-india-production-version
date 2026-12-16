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

/** OpenAI voices offered for the voiceover. */
export const TTS_VOICES = [
  "onyx",
  "ash",
  "echo",
  "alloy",
  "sage",
  "coral",
  "nova",
  "shimmer",
  "fable",
] as const;

export type TtsVoice = (typeof TTS_VOICES)[number];
export const DEFAULT_VOICE: TtsVoice = "onyx";

export function isTtsVoice(value: unknown): value is TtsVoice {
  return typeof value === "string" && (TTS_VOICES as readonly string[]).includes(value);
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
  pros_cons: "Pros & cons card",
  verdict: "Verdict card",
  outro: "Outro",
};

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
};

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

/**
 * Coerces an untrusted script (from Claude or from the editor form) into a valid
 * VideoScript. Unknown scene types become "photo"; image indexes outside the
 * image list become -1. Throws if the overall shape is unusable.
 */
export function normalizeScript(input: any, imageCount: number): VideoScript {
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

  const scenes: ScriptScene[] = input.scenes.map((scene: any) => {
    const type: SceneType = (SCENE_TYPES as readonly string[]).includes(scene?.type)
      ? scene.type
      : "photo";
    const imageNum = Number(scene?.image);
    const image =
      Number.isInteger(imageNum) && imageNum >= 0 && imageNum < imageCount ? imageNum : -1;
    return {
      type,
      heading: str(scene?.heading, 120),
      narration: str(scene?.narration, 3000),
      points: strList(scene?.points, 12, 200),
      cons: type === "pros_cons" ? strList(scene?.cons, 12, 200) : [],
      image,
      sources: strList(scene?.sources, 20, 20),
    };
  });

  return {
    video_title: str(input.video_title, 200),
    description: str(input.description, 5000),
    scenes,
  };
}
