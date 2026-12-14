export const dynamic = "force-dynamic";
import { requireAdminPermission } from "@/lib/adminAuth";
import { speakPreviewMp3 } from "@/lib/reviewVideo/tts";
import { isTtsVoice } from "@/lib/reviewVideo/types";
import { NextRequest, NextResponse } from "next/server";

const MAX_CHARS = 600;

/**
 * POST /api/admin/review-videos/voice-preview  { text, voice }
 * Reads a scene's narration aloud (MP3) so the editor can check the voice and
 * pronunciation before rendering. Costs a fraction of a cent per call.
 */
export async function POST(req: NextRequest) {
  const auth = await requireAdminPermission(req, "ai_powered");
  if ("denied" in auth) return auth.denied;

  let body: any;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  if (!isTtsVoice(body?.voice)) return NextResponse.json({ error: "Unknown voice" }, { status: 400 });
  const text = typeof body?.text === "string" ? body.text.replace(/\s+/g, " ").trim().slice(0, MAX_CHARS) : "";
  if (!text) return NextResponse.json({ error: "This scene has no narration to read." }, { status: 400 });
  if (!process.env.OPENAI_API_KEY) {
    return NextResponse.json({ error: "OPENAI_API_KEY is not set in the server's .env file." }, { status: 503 });
  }

  try {
    const mp3 = await speakPreviewMp3(text, body.voice);
    return new NextResponse(new Uint8Array(mp3), {
      headers: { "Content-Type": "audio/mpeg", "Cache-Control": "no-store" },
    });
  } catch (err: any) {
    console.error("review video voice preview failed:", err);
    return NextResponse.json({ error: err?.message || "Text-to-speech failed." }, { status: 502 });
  }
}
