import { spawn } from "child_process";
import fs from "fs";
import os from "os";
import ffmpegStatic from "ffmpeg-static";

// Runs FFmpeg for the review-video worker (server only).

/** FFMPEG_PATH in .env wins; then the ffmpeg-static binary; then "ffmpeg" on the PATH. */
export function ffmpegPath(): string {
  if (process.env.FFMPEG_PATH) return process.env.FFMPEG_PATH;
  if (ffmpegStatic && fs.existsSync(ffmpegStatic)) return ffmpegStatic;
  return "ffmpeg";
}

const TIMEOUT_MS = 30 * 60 * 1000;

/**
 * Runs ffmpeg with the given arguments at below-normal CPU priority, so the
 * website stays responsive while a video renders. Rejects with the end of
 * ffmpeg's error output if it fails.
 */
export function runFfmpeg(args: string[], opts: { signal?: AbortSignal } = {}): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath(), ["-hide_banner", "-loglevel", "error", "-nostdin", "-y", ...args], {
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
      timeout: TIMEOUT_MS,
      signal: opts.signal,
    });
    if (child.pid) {
      try {
        os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
      } catch {
        // Not allowed on this system; run at normal priority.
      }
    }

    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-4000);
    });
    child.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") {
        reject(
          new Error(
            "FFmpeg was not found. On the server, install it with: sudo apt install ffmpeg (or set FFMPEG_PATH in .env)."
          )
        );
      } else {
        reject(err);
      }
    });
    child.on("close", (code, signal) => {
      if (code === 0) return resolve();
      const detail = stderr.trim().split("\n").slice(-6).join("\n");
      reject(
        new Error(
          `FFmpeg failed (${signal ? `stopped by ${signal}` : `exit code ${code}`})${detail ? `: ${detail}` : ""}`
        )
      );
    });
  });
}
