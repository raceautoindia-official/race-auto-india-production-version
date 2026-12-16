import OpenAI, { toFile } from "openai";
import type { TtsVoice } from "./types";

// Voiceover for review videos, using OpenAI text-to-speech (server only).

export const TTS_MODEL = "gpt-4o-mini-tts";

/** OpenAI "pcm" output: 24 kHz, 16-bit signed little-endian, mono. */
export const PCM_SAMPLE_RATE = 24000;
export const PCM_BYTES_PER_SAMPLE = 2;

const VOICE_INSTRUCTIONS = `Voice: a clear, confident automotive journalist presenting a vehicle review for industry professionals.
Accent: neutral Indian English.
Pace: steady and measured, slightly slower than conversation, with short natural pauses between sentences.
Tone: factual and professional. Not excited, not salesy.
Pronunciation: say Indian number words such as lakh and crore naturally; read model names and figures clearly.`;

let client: OpenAI | null = null;

function getOpenAI(): OpenAI {
  if (!process.env.OPENAI_API_KEY) {
    throw new Error("OPENAI_API_KEY is not set in the server's .env file.");
  }
  if (!client) {
    client = new OpenAI({
      apiKey: process.env.OPENAI_API_KEY,
      maxRetries: 3,
      timeout: 120_000,
    });
  }
  return client;
}

/** Collapses whitespace so line breaks in the editor don't become odd pauses. */
function cleanForSpeech(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** Turns OpenAI errors into messages an editor can act on. */
function ttsError(err: any): Error {
  const status = err?.status;
  if (status === 401) {
    return new Error("OpenAI rejected the OPENAI_API_KEY (401). Check the key in the server's .env file.");
  }
  if (status === 429) {
    return new Error(
      "OpenAI text-to-speech is rate limited or out of credit (429). Wait a minute, or check the OpenAI account balance."
    );
  }
  return new Error(`OpenAI text-to-speech failed${status ? ` (${status})` : ""}: ${err?.message || err}`);
}

async function speak(text: string, voice: TtsVoice, format: "pcm" | "mp3", signal?: AbortSignal): Promise<Buffer> {
  try {
    const res = await getOpenAI().audio.speech.create(
      {
        model: TTS_MODEL,
        voice,
        input: text.slice(0, 4000),
        instructions: VOICE_INSTRUCTIONS,
        response_format: format,
      },
      { signal }
    );
    return Buffer.from(await res.arrayBuffer());
  } catch (err) {
    if (signal?.aborted) throw err; // stopped on purpose, not an OpenAI problem
    throw ttsError(err);
  }
}

/** Speaks the text and returns raw PCM audio (see PCM_SAMPLE_RATE). */
export async function speakPcm(text: string, voice: TtsVoice, signal?: AbortSignal): Promise<Buffer> {
  const input = cleanForSpeech(text);
  if (!input) return Buffer.alloc(0);
  const audio = await speak(input, voice, "pcm", signal);
  // Keep whole 16-bit samples only.
  return audio.length % 2 === 0 ? audio : audio.subarray(0, audio.length - 1);
}

/** Speaks a short text as MP3, for the editor's "Listen" button. */
export async function speakPreviewMp3(text: string, voice: TtsVoice): Promise<Buffer> {
  return speak(cleanForSpeech(text), voice, "mp3");
}

export function pcmSeconds(pcm: Buffer): number {
  return pcm.length / (PCM_SAMPLE_RATE * PCM_BYTES_PER_SAMPLE);
}

/** Wraps raw PCM in a WAV header so it can be uploaded as a file. */
function pcmToWav(pcm: Buffer): Buffer {
  const header = Buffer.alloc(44);
  const byteRate = PCM_SAMPLE_RATE * PCM_BYTES_PER_SAMPLE;
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16); // fmt chunk size
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(PCM_SAMPLE_RATE, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(PCM_BYTES_PER_SAMPLE, 32); // block align
  header.writeUInt16LE(16, 34); // bits per sample
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

export type TimedWord = { word: string; start: number; end: number };

/**
 * Finds when each word is spoken in a voiceover clip (OpenAI whisper-1 word
 * timestamps), so subtitles can follow the voice. The script text is passed as
 * a hint for spelling.
 */
export async function transcribeWords(pcm: Buffer, scriptText: string, signal?: AbortSignal): Promise<TimedWord[]> {
  if (pcm.length === 0) return [];
  try {
    const result = await getOpenAI().audio.transcriptions.create(
      {
        file: await toFile(pcmToWav(pcm), "narration.wav", { type: "audio/wav" }),
        model: "whisper-1",
        language: "en",
        response_format: "verbose_json",
        timestamp_granularities: ["word"],
        prompt: cleanForSpeech(scriptText).slice(0, 800),
      },
      { signal }
    );
    return (result.words || []).map((w) => ({ word: w.word, start: w.start, end: w.end }));
  } catch (err) {
    if (signal?.aborted) throw err;
    throw ttsError(err);
  }
}
