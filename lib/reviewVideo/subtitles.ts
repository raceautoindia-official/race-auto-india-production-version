import type { TimedWord } from "./tts";

// Subtitles for review videos: splits each scene's narration into short
// captions and times them against the voiceover. The wording always comes from
// the script; the speech-to-text result is used only for timing.

export type Caption = { text: string; start: number; end: number };

/** Longest caption, in characters (about one line in 16:9, two in 9:16). */
const MAX_CHARS = 56;
const MIN_SECONDS = 0.8;

type Token = { text: string; start: number; end: number };

const normalise = (text: string) =>
  text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]/g, "");

/** Letters and digits of a word list, with the word each character belongs to. */
function charStream(words: string[]) {
  let chars = "";
  const owner: number[] = [];
  words.forEach((word, index) => {
    const key = normalise(word);
    chars += key;
    for (let k = 0; k < key.length; k++) owner.push(index);
  });
  return { chars, owner };
}

/**
 * Gives each script word a start and end time by lining up the script with the
 * timed words, letter by letter (so "8.5" in the script matches "8" "5" heard).
 * Returns null if the two don't line up well enough to trust.
 */
function alignTimes(scriptWords: string[], heard: TimedWord[]): Token[] | null {
  const script = charStream(scriptWords);
  const spoken = charStream(heard.map((w) => w.word));
  const n = script.chars.length;
  const m = spoken.chars.length;
  if (!n || !m || n * m > 4_000_000) return null;

  // Edit-distance table, then walk back to pair up characters.
  const width = m + 1;
  const dp = new Uint16Array((n + 1) * width);
  for (let i = 0; i <= n; i++) dp[i * width] = i;
  for (let j = 0; j <= m; j++) dp[j] = j;
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const same = script.chars[i - 1] === spoken.chars[j - 1] ? 0 : 1;
      dp[i * width + j] = Math.min(
        dp[(i - 1) * width + (j - 1)] + same,
        dp[(i - 1) * width + j] + 1,
        dp[i * width + (j - 1)] + 1
      );
    }
  }
  if (dp[n * width + m] > n * 0.4) return null;

  const pairedWith = new Int32Array(n).fill(-1);
  let i = n;
  let j = m;
  while (i > 0 && j > 0) {
    const here = dp[i * width + j];
    const same = script.chars[i - 1] === spoken.chars[j - 1] ? 0 : 1;
    if (here === dp[(i - 1) * width + (j - 1)] + same) {
      pairedWith[i - 1] = j - 1;
      i--;
      j--;
    } else if (here === dp[(i - 1) * width + j] + 1) {
      i--;
    } else {
      j--;
    }
  }

  const tokens: (Token | null)[] = scriptWords.map(() => null);
  for (let c = 0; c < n; c++) {
    const s = pairedWith[c];
    if (s < 0) continue;
    const word = heard[spoken.owner[s]];
    const index = script.owner[c];
    const t = tokens[index];
    tokens[index] = t
      ? { text: t.text, start: Math.min(t.start, word.start), end: Math.max(t.end, word.end) }
      : { text: scriptWords[index], start: word.start, end: word.end };
  }

  // Words with no match (symbols, numbers written out differently) get times between their neighbours.
  const result: Token[] = [];
  for (let k = 0; k < scriptWords.length; k++) {
    const t = tokens[k];
    if (t) {
      result.push(t);
      continue;
    }
    const prevEnd = result.length ? result[result.length - 1].end : 0;
    let nextStart = prevEnd;
    for (let q = k + 1; q < tokens.length; q++) {
      const next = tokens[q];
      if (next) {
        nextStart = next.start;
        break;
      }
    }
    result.push({ text: scriptWords[k], start: prevEnd, end: Math.max(prevEnd, nextStart) });
  }
  return result;
}

/** Fallback timing: spreads the words over the clip by length, with pauses at punctuation. */
function estimateTimes(scriptWords: string[], seconds: number): Token[] {
  const weights = scriptWords.map(
    (w) => w.length + 1 + (/[.?!]$/.test(w) ? 5 : /[,;:]$/.test(w) ? 2 : 0)
  );
  const total = weights.reduce((a, b) => a + b, 0) || 1;
  let at = 0;
  return scriptWords.map((text, k) => {
    const start = (at / total) * seconds;
    at += weights[k];
    return { text, start, end: (at / total) * seconds };
  });
}

// Good places to break a long sentence: before these words...
const BREAK_BEFORE = new Set([
  "and", "but", "or", "so", "with", "while", "which", "that", "because", "although", "though",
  "as", "for", "from", "to", "at", "on", "in", "into", "than", "where", "when", "whereas",
]);
// ...and bad places: a caption that ends on one of these.
const WEAK_END = new Set([
  "a", "an", "the", "of", "to", "with", "and", "or", "but", "for", "in", "on", "at", "by", "from",
  "its", "their", "his", "her", "this", "that", "is", "are", "was", "has", "have", "very", "more",
  "most", "than", "as", "per", "rs",
]);

/** How awkward it is to end a caption after `prev` (0 = natural pause). */
function breakCost(prev: Token, next: Token | undefined): number {
  if (!next) return 0;
  if (/[,;:–—]["')\]]?$/.test(prev.text) || /^[–—-]$/.test(next.text)) return 0;
  let cost = BREAK_BEFORE.has(normaliseWord(next.text)) ? 0.4 : 1;
  if (WEAK_END.has(normaliseWord(prev.text))) cost += 1.5;
  return cost;
}

const normaliseWord = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, "");

/**
 * Splits a long sentence into captions of at most MAX_CHARS, close to even in
 * length, breaking at commas or before conjunctions where it can.
 */
function splitSentence(sentence: Token[]): Token[][] {
  const lengths = sentence.map((t) => t.text.length);
  const total = lengths.reduce((sum, n) => sum + n, 0) + sentence.length - 1;
  if (total <= MAX_CHARS) return [sentence];
  const target = total / Math.ceil(total / MAX_CHARS);

  // best[end] = lowest cost of captioning sentence[0..end); from[end] = where its last caption starts.
  const n = sentence.length;
  const best = new Array<number>(n + 1).fill(Infinity);
  const from = new Array<number>(n + 1).fill(0);
  best[0] = 0;
  for (let end = 1; end <= n; end++) {
    let length = -1;
    for (let start = end - 1; start >= 0; start--) {
      length += lengths[start] + 1;
      // A single word longer than the limit still gets a caption of its own.
      if (length > MAX_CHARS && start < end - 1) break;
      const shape = 6 * ((length - target) / target) ** 2;
      const cost = best[start] + 1 + shape + breakCost(sentence[end - 1], sentence[end]);
      if (cost < best[end]) {
        best[end] = cost;
        from[end] = start;
      }
    }
  }
  const groups: Token[][] = [];
  for (let end = n; end > 0; end = from[end]) groups.unshift(sentence.slice(from[end], end));
  return groups;
}

/** Groups words into captions: never across a sentence end; long sentences split at natural pauses. */
function groupWords(tokens: Token[]): Token[][] {
  const sentences: Token[][] = [];
  let current: Token[] = [];
  for (const token of tokens) {
    current.push(token);
    if (/[.?!]["')\]]?$/.test(token.text)) {
      sentences.push(current);
      current = [];
    }
  }
  if (current.length) sentences.push(current);
  return sentences.flatMap(splitSentence);
}

/**
 * Captions for one scene, timed from the start of its voiceover clip.
 * `heard` is the speech-to-text result, or null to estimate the timing.
 */
export function buildCaptions(narration: string, speechSeconds: number, heard: TimedWord[] | null): Caption[] {
  const words = narration.replace(/\s+/g, " ").trim().split(" ").filter(Boolean);
  if (!words.length || speechSeconds <= 0) return [];
  const tokens = (heard?.length ? alignTimes(words, heard) : null) || estimateTimes(words, speechSeconds);

  const captions: Caption[] = groupWords(tokens).map((group) => ({
    text: group.map((t) => t.text).join(" "),
    start: group[0].start,
    end: group[group.length - 1].end,
  }));

  // Close short gaps so captions don't flicker, and keep each on screen long enough to read.
  for (let k = 0; k < captions.length; k++) {
    const caption = captions[k];
    const next = captions[k + 1];
    if (next && next.start - caption.end < 0.6) caption.end = next.start;
    if (caption.end - caption.start < MIN_SECONDS) {
      caption.end = Math.min(caption.start + MIN_SECONDS, next ? next.start : speechSeconds + 0.4);
    }
    if (!next) caption.end = Math.min(caption.end + 0.3, speechSeconds + 0.4);
    caption.start = Math.max(0, caption.start);
  }
  return captions.filter((c) => c.end > c.start);
}

function srtTime(seconds: number): string {
  const ms = Math.max(0, Math.round(seconds * 1000));
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  const s = Math.floor((ms % 60_000) / 1000);
  const pad = (v: number, len = 2) => String(v).padStart(len, "0");
  return `${pad(h)}:${pad(m)}:${pad(s)},${pad(ms % 1000, 3)}`;
}

/** SubRip (.srt) file for the whole video, for uploading captions to YouTube. */
export function toSrt(captions: Caption[]): string {
  return (
    captions
      .map((c, k) => `${k + 1}\n${srtTime(c.start)} --> ${srtTime(c.end)}\n${c.text}\n`)
      .join("\n") + "\n"
  );
}
