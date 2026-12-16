import { spawn } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import db from "@/lib/db";

/**
 * Starts the review-video worker from the website, so nobody has to start it
 * on the server. When a video is waiting to render and no worker is running,
 * this starts one as its own process (the same program as
 * `npm run video-worker`). That worker renders everything queued, then stops
 * by itself after two idle minutes.
 *
 * A running worker holds the WORKER_LOCK MySQL lock. A worker kept running
 * with PM2 still works: this then sees the lock taken and does nothing.
 */

/** MySQL named lock held by the running video worker. */
export const WORKER_LOCK = "race_review_video_worker";

/** Start a worker at most this often (per website process). */
const RETRY_MS = 60 * 1000;
const MAX_LOG_BYTES = 5 * 1024 * 1024;

type AutostartState = { lastStart: number; problem: string | null };
// Shared across route bundles in the same process.
const g = globalThis as unknown as { __reviewVideoAutostart?: AutostartState };
const state: AutostartState =
  g.__reviewVideoAutostart ?? (g.__reviewVideoAutostart = { lastStart: 0, problem: null });

/** The log file of workers started by the website. */
export function workerLogFile(): string {
  return path.join(os.tmpdir(), "review-video-worker.log");
}

/** Why the last worker started by this process failed, or null. Shown on the video page. */
export function workerProblem(): string | null {
  return state.problem;
}

/** Starts the video worker if a video is waiting to render and no worker is running. */
export async function ensureVideoWorker(): Promise<void> {
  try {
    const [queued]: any = await db.query(
      `SELECT id FROM review_videos WHERE status = 'render_queued' LIMIT 1`
    );
    if (!queued?.length) return;
    const [lock]: any = await db.query(`SELECT IS_USED_LOCK(?) AS holder`, [WORKER_LOCK]);
    if (lock?.[0]?.holder != null) {
      state.problem = null; // a worker is running
      return;
    }
  } catch (err) {
    console.error("Review videos: could not check for a video worker:", err);
    return;
  }
  if (Date.now() - state.lastStart < RETRY_MS) return;
  state.lastStart = Date.now();
  startWorker();
}

function startWorker() {
  const root = process.cwd();
  const tsx = path.join(root, "node_modules", "tsx", "dist", "cli.mjs");
  const entry = path.join(root, "workers", "review-video-worker.ts");
  if (!fs.existsSync(tsx)) {
    state.problem =
      "The video worker needs the tsx package, which is not installed. Run npm install in the project folder on the server.";
    return;
  }
  if (!fs.existsSync(entry)) {
    state.problem = `The video worker file is missing: ${entry}`;
    return;
  }

  const logFile = workerLogFile();
  let out: number | "ignore" = "ignore";
  try {
    const tooBig = fs.existsSync(logFile) && fs.statSync(logFile).size > MAX_LOG_BYTES;
    out = fs.openSync(logFile, tooBig ? "w" : "a");
  } catch {
    // Run without a log file.
  }

  try {
    const child = spawn(process.execPath, [tsx, entry], {
      cwd: root,
      env: { ...process.env, REVIEW_VIDEO_WORKER_AUTO: "1" },
      // Its own process, not tied to the request that started it.
      detached: true,
      stdio: ["ignore", out, out],
      windowsHide: true,
    });
    state.problem = null;
    child.on("error", (err) => {
      state.problem = `Could not start the video worker: ${err.message}`;
    });
    child.on("exit", (code) => {
      if (code) state.problem = `The video worker stopped with an error: ${lastLogError(logFile)}`;
    });
    child.unref();
    console.log(`Review videos: started the video worker (process ${child.pid}). Log: ${logFile}`);
  } catch (err: any) {
    state.problem = `Could not start the video worker: ${err?.message || err}`;
  } finally {
    if (typeof out === "number") fs.closeSync(out);
  }
}

/** The worker's last error message from its log file. */
function lastLogError(file: string): string {
  try {
    const size = fs.statSync(file).size;
    const length = Math.min(size, 8192);
    const buffer = Buffer.alloc(length);
    const fd = fs.openSync(file, "r");
    try {
      fs.readSync(fd, buffer, 0, length, size - length);
    } finally {
      fs.closeSync(fd);
    }
    const lines = buffer
      .toString("utf8")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("at "));
    const crash = [...lines].reverse().find((line) => line.includes("Review video worker crashed:"));
    const message = (crash ?? lines[lines.length - 1] ?? "")
      .replace(/^.*Review video worker crashed:\s*/, "")
      .replace(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z\s+/, "")
      .replace(/^Error:\s*/, "");
    return message ? `${message} (log: ${file})` : `see ${file}`;
  } catch {
    return `see ${file}`;
  }
}
