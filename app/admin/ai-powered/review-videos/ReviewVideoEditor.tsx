/* eslint-disable react-hooks/exhaustive-deps */
/* eslint-disable @next/next/no-img-element */
"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import axios from "axios";
import { Alert, Badge, Button, Card, Col, Form, Modal, Row, Spinner } from "react-bootstrap";
import { toast } from "react-toastify";
import { formatDate } from "@/components/Time";
import {
  CARD_SECONDS,
  DEFAULT_SPEED,
  DEFAULT_SYNC_MODE,
  DEFAULT_VOICE,
  LENGTH_PRESETS,
  MEDIA_KIND_LABELS,
  MEDIA_LIMITS,
  MEDIA_SCENE_TYPES,
  PICTURE_SPEED_HELP,
  SCENE_TYPES,
  SCENE_TYPE_LABELS,
  SPEEDS,
  SPEED_LABELS,
  SYNC_MODES,
  SYNC_MODE_HELP,
  SYNC_MODE_LABELS,
  TTS_USD_PER_MINUTE,
  TTS_VOICES,
  TYPICAL_MINUTES,
  VOICE_GENDERS,
  VOICE_SPEED_FACTORS,
  VOICE_SPEED_HELP,
  WORDS_PER_MINUTE,
  clampCardSeconds,
  clampSeconds,
  countWords,
  fixedSceneSeconds,
  isLengthPreset,
  isSpeed,
  isSyncMode,
  isTtsVoice,
  mediaWordLimit,
  sceneRange,
  voiceLabel,
  type ArticleImage,
  type ComparisonTable,
  type MediaItem,
  type ResearchResult,
  type ScriptScene,
  type SceneType,
  type Speed,
  type SyncMode,
  type TtsVoice,
  type VideoScript,
  type VoiceGender,
} from "@/lib/reviewVideo/types";
import { StatusBadge } from "./StatusBadge";

type VideoData = {
  video: {
    id: number;
    post_id: number;
    status: string;
    length_preset: string;
    research: ResearchResult | null;
    script: VideoScript | null;
    script_instructions: string;
    /** Whether migration 010 (the editor's own photos, videos and keywords) has been run. */
    media_available?: boolean;
    media?: (MediaItem & { url: string | null; thumb_url: string | null })[];
    keywords?: string[];
    /** How the voice and the set seconds of scenes are kept in step. */
    sync_mode?: SyncMode;
    /** How fast the voice reads, and how often the picture changes (the script's number of scenes). */
    voice_speed?: Speed;
    picture_speed?: Speed;
    failed_step: string | null;
    error_message: string | null;
    cost_usd: number;
    usage: { input_tokens: number; output_tokens: number; web_searches: number };
    running: boolean;
    /** A one-click video: the render starts by itself once the script is written. */
    renders_when_scripted?: boolean;
    created_at: string;
    updated_at: string;
    render_available: boolean;
    voice: string | null;
    subtitles: boolean;
    subtitles_setting_available: boolean;
    render_progress: string | null;
    rendered_at: string | null;
    duration_seconds: number | null;
    outputs: {
      landscape: string | null;
      portrait: string | null;
      thumbnail: string | null;
      subtitles?: string | null;
    } | null;
    outputs_current: boolean;
    voice_cost_usd: number;
    seconds_since_update: number;
    worker_problem?: string | null;
  };
  article: { id: number; title: string; url: string; images: ArticleImage[] } | null;
  versions: { id: number; status: string; length_preset: string; created_at: string }[];
};

const API = `${process.env.NEXT_PUBLIC_BACKEND_URL}api/admin/review-videos`;
const RUNNING = ["researching", "scripting"];
const RENDERING = ["render_queued", "rendering"];
const CARD_TYPES: SceneType[] = ["specs", "price", "comparison", "pros_cons", "verdict"];
const SECOND_CHOICES = Array.from(
  { length: MEDIA_LIMITS.maxSeconds - MEDIA_LIMITS.minSeconds + 1 },
  (_, i) => MEDIA_LIMITS.minSeconds + i
);
const CARD_SECOND_CHOICES = Array.from(
  { length: CARD_SECONDS.max - CARD_SECONDS.min + 1 },
  (_, i) => CARD_SECONDS.min + i
);

/** A comparison table as text: one line per row, cells split by "|". */
function tableToText(table: ComparisonTable | undefined): string {
  if (!table) return "";
  return [table.columns, ...table.rows].map((cells) => cells.join(" | ")).join("\n");
}

/** What the video needs to draw the table (the same rule the server applies when saving). */
function tableUsable(table: ComparisonTable | undefined): boolean {
  return !!table && table.columns.length >= 2 && table.rows.some((row) => (row[0] || "").trim() !== "");
}

function textToTable(text: string): ComparisonTable {
  const [first = "", ...rest] = text.split("\n");
  const cells = (line: string) => line.split("|").map((cell) => cell.trim());
  return { columns: cells(first), rows: rest.map(cells) };
}

/** The comparison table's text box. Keeps the typed text (spaces and all) while the script holds the cells. */
function TableEditor({ table, onChange }: { table: ComparisonTable | undefined; onChange: (table: ComparisonTable) => void }) {
  const [text, setText] = useState(() => tableToText(table));
  useEffect(() => {
    // Replaced from outside (Discard changes, a reload): show the new table.
    if (JSON.stringify(textToTable(text)) !== JSON.stringify(table ?? textToTable(""))) setText(tableToText(table));
  }, [table]);
  return (
    <Form.Control
      as="textarea"
      rows={5}
      className="font-monospace small"
      placeholder={"Model | Power | GVW | Price\nThis truck | 250 HP | 28 t | ₹40 lakh\nRival A | 240 HP | 28 t | —"}
      value={text}
      onChange={(e) => {
        setText(e.target.value);
        onChange(textToTable(e.target.value));
      }}
    />
  );
}
const STEP_NAMES: Record<string, string> = { research: "research", script: "script", render: "render" };

/** The script is editable once written, after a render, and after a failed render. */
function canEditScript(video: VideoData["video"]) {
  return (
    video.status === "script_ready" ||
    video.status === "done" ||
    (video.status === "failed" && video.failed_step === "render")
  );
}

const VOICE_GROUPS: { gender: VoiceGender; label: string }[] = [
  { gender: "male", label: "Male" },
  { gender: "female", label: "Female" },
  { gender: "neutral", label: "Neutral" },
];

/** How long the voice takes to say this many words at the chosen voice speed. */
function secondsFor(words: number, speed: Speed = DEFAULT_SPEED) {
  return Math.round((words / WORDS_PER_MINUTE / VOICE_SPEED_FACTORS[speed]) * 60);
}

function formatDuration(totalSeconds: number) {
  const m = Math.floor(totalSeconds / 60);
  const s = totalSeconds % 60;
  return m > 0 ? `${m} min ${s} sec` : `${s} sec`;
}

export default function ReviewVideoEditor({ videoId }: { videoId: string }) {
  const [data, setData] = useState<VideoData | null>(null);
  const [loadError, setLoadError] = useState("");
  const [draft, setDraft] = useState<VideoScript | null>(null);
  const [dirty, setDirty] = useState(false);
  const [selectedFacts, setSelectedFacts] = useState<Set<string>>(new Set());
  const [acting, setActing] = useState(false);
  const [showRegenerate, setShowRegenerate] = useState(false);
  const [instructions, setInstructions] = useState("");
  const [voice, setVoice] = useState<TtsVoice>(DEFAULT_VOICE);
  const [showRender, setShowRender] = useState(false);
  const [subtitles, setSubtitles] = useState(true);
  const [sync, setSync] = useState<SyncMode>(DEFAULT_SYNC_MODE);
  const [voiceSpeed, setVoiceSpeed] = useState<Speed>(DEFAULT_SPEED);
  /** Picture speed for the next script (Regenerate script). */
  const [pictureSpeed, setPictureSpeed] = useState<Speed>(DEFAULT_SPEED);
  // Voice preview: which scene is loading or playing.
  const [preview, setPreview] = useState<{ index: number; loading: boolean } | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const voiceLoaded = useRef(false);
  const lastStatus = useRef<string | null>(null);
  const dirtyRef = useRef(false);
  dirtyRef.current = dirty;

  const load = async () => {
    try {
      const res = await axios.get(`${API}/${videoId}`);
      const next: VideoData = res.data;
      setData(next);
      setLoadError("");
      const status = next.video.status;
      const statusChanged = lastStatus.current !== status;
      lastStatus.current = status;

      if (!voiceLoaded.current) {
        voiceLoaded.current = true;
        if (isTtsVoice(next.video.voice)) setVoice(next.video.voice);
        setSubtitles(next.video.subtitles !== false);
        if (isSyncMode(next.video.sync_mode)) setSync(next.video.sync_mode);
        if (isSpeed(next.video.voice_speed)) setVoiceSpeed(next.video.voice_speed);
        if (isSpeed(next.video.picture_speed)) setPictureSpeed(next.video.picture_speed);
      }
      if (canEditScript(next.video) && next.video.script && (statusChanged || !dirtyRef.current)) {
        setDraft(structuredClone(next.video.script));
        setDirty(false);
      }
      if (status === "facts_ready" && statusChanged && next.video.research) {
        setSelectedFacts(
          new Set(next.video.research.facts.filter((f) => f.approved).map((f) => f.id))
        );
      }
      if (statusChanged) setInstructions(next.video.script_instructions || "");
    } catch (err: any) {
      setLoadError(err?.response?.data?.error || "Could not load this video.");
    }
  };

  useEffect(() => {
    load();
  }, [videoId]);

  // Poll while Claude or the video worker is working.
  const status = data?.video.status;
  useEffect(() => {
    if (!status || (!RUNNING.includes(status) && !RENDERING.includes(status))) return;
    const timer = setInterval(load, RENDERING.includes(status) ? 5000 : 4000);
    return () => clearInterval(timer);
  }, [status]);

  // Stop any voice preview when leaving the page.
  useEffect(() => () => audioRef.current?.pause(), []);

  // Warn before leaving with unsaved script edits.
  useEffect(() => {
    if (!dirty) return;
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [dirty]);

  const act = async (body: Record<string, unknown>, success?: string) => {
    setActing(true);
    try {
      const res = await axios.patch(`${API}/${videoId}`, body);
      if (success) toast.success(success);
      if (body.action === "save_script" && res.data.script) {
        setDraft(structuredClone(res.data.script));
        setDirty(false);
      }
      await load();
      return true;
    } catch (err: any) {
      toast.error(err?.response?.data?.error || "That didn't work. Please try again.");
      return false;
    } finally {
      setActing(false);
    }
  };

  const stopPreview = () => {
    audioRef.current?.pause();
    audioRef.current = null;
    setPreview(null);
  };

  /** Reads one scene's narration aloud in the chosen voice. */
  const listen = async (index: number, text: string) => {
    const wasThisScene = preview?.index === index;
    stopPreview();
    if (wasThisScene) return; // second click stops
    if (!text.trim()) {
      toast.info("This scene has no narration.");
      return;
    }
    setPreview({ index, loading: true });
    try {
      const res = await axios.post(
        `${API}/voice-preview`,
        { voice, text: text.slice(0, 600) },
        { responseType: "blob" }
      );
      const url = URL.createObjectURL(res.data);
      const audio = new Audio(url);
      // Heard at the chosen voice speed, as in the video (the browser keeps the pitch).
      audio.playbackRate = VOICE_SPEED_FACTORS[voiceSpeed];
      audioRef.current = audio;
      audio.onended = () => {
        URL.revokeObjectURL(url);
        if (audioRef.current === audio) stopPreview();
      };
      setPreview({ index, loading: false });
      await audio.play();
    } catch (err: any) {
      let message = "Could not play the voice preview.";
      const body = err?.response?.data;
      if (body instanceof Blob) {
        try {
          message = JSON.parse(await body.text()).error || message;
        } catch {
          // keep the generic message
        }
      }
      toast.error(message);
      setPreview(null);
    }
  };

  const startRender = async () => {
    if (dirty && draft) {
      const saved = await act({ action: "save_script", script: draft });
      if (!saved) return;
    }
    stopPreview();
    const ok = await act(
      { action: "render", voice, subtitles, sync, voice_speed: voiceSpeed },
      "Video queued for rendering"
    );
    if (ok) setShowRender(false);
  };

  const images = data?.article?.images || [];
  const facts = data?.video.research?.facts || [];
  const factById = useMemo(() => new Map(facts.map((f) => [f.id, f])), [facts]);
  const preset = isLengthPreset(data?.video.length_preset) ? data!.video.length_preset : "standard";
  const lengthKey = preset as keyof typeof LENGTH_PRESETS;
  const target = LENGTH_PRESETS[lengthKey];
  const savedPictureSpeed = isSpeed(data?.video.picture_speed) ? data!.video.picture_speed : DEFAULT_SPEED;
  const sceneTarget = sceneRange(lengthKey, savedPictureSpeed);

  const totalWords = useMemo(
    () => (draft ? draft.scenes.reduce((sum, s) => sum + countWords(s.narration), 0) : 0),
    [draft]
  );
  const uploads = data?.video.media || [];
  const uploadById = useMemo(() => new Map(uploads.map((m) => [m.id, m])), [uploads]);
  // Scenes with the editor's photos or clips (or a card given seconds) last their set
  // seconds; the rest follow the narration. With "Voice decides", so do set scenes with narration.
  const totalSeconds = useMemo(
    () =>
      draft
        ? draft.scenes.reduce(
            (sum, s) =>
              sum +
              ((sync === "voice" && s.narration.trim() ? null : fixedSceneSeconds(s)) ??
                secondsFor(countWords(s.narration), voiceSpeed)),
            0
          )
        : 0,
    [draft, sync, voiceSpeed]
  );
  // The sync setting only matters for scenes with set seconds.
  const hasSetSeconds = !!draft?.scenes.some((s) => fixedSceneSeconds(s) !== null);

  // --- script editing helpers ---
  const update = (fn: (script: VideoScript) => void) => {
    setDraft((prev) => {
      if (!prev) return prev;
      const next = structuredClone(prev);
      fn(next);
      return next;
    });
    setDirty(true);
  };
  const updateScene = (index: number, patch: Partial<ScriptScene>) =>
    update((s) => {
      s.scenes[index] = { ...s.scenes[index], ...patch };
    });
  const moveScene = (index: number, delta: number) =>
    update((s) => {
      const target = index + delta;
      if (target < 0 || target >= s.scenes.length) return;
      const [scene] = s.scenes.splice(index, 1);
      s.scenes.splice(target, 0, scene);
    });
  const deleteScene = (index: number) =>
    update((s) => {
      s.scenes.splice(index, 1);
    });
  const addScene = (index: number) =>
    update((s) => {
      s.scenes.splice(index + 1, 0, {
        type: "photo",
        heading: "",
        narration: "",
        points: [],
        cons: [],
        image: -1,
        sources: [],
      });
    });

  if (loadError && !data) {
    return (
      <div className="my-3">
        <Link href="/admin/ai-powered/review-videos">
          <Button variant="secondary" className="mb-3">Back to review videos</Button>
        </Link>
        <Alert variant="warning">{loadError}</Alert>
      </div>
    );
  }
  if (!data) {
    return (
      <div className="my-5 text-center">
        <Spinner animation="border" />
      </div>
    );
  }

  const { video, article, versions } = data;

  return (
    <div className="my-3" style={{ maxWidth: 1200 }}>
      <Link href="/admin/ai-powered/review-videos">
        <Button variant="secondary" className="mb-3">Back to review videos</Button>
      </Link>

      {/* Header */}
      <div className="d-flex flex-wrap align-items-start justify-content-between gap-3 mb-3">
        <div>
          <h4 className="mb-1">{article?.title || `Article #${video.post_id}`}</h4>
          <div className="text-muted small">
            {target.label} · <StatusBadge status={video.status} /> · Cost so far ~$
            {(video.cost_usd + video.voice_cost_usd).toFixed(2)} (Claude ~${video.cost_usd.toFixed(2)}
            {video.voice_cost_usd > 0 && `, voice and subtitles ~${video.voice_cost_usd.toFixed(2)}`}; estimate)
            {article && (
              <>
                {" · "}
                <a href={article.url} target="_blank" rel="noreferrer">Open article</a>
              </>
            )}
          </div>
        </div>
        {versions.length > 1 && (
          <Form.Select
            size="sm"
            style={{ maxWidth: 260 }}
            value={video.id}
            onChange={(e) => {
              if (dirty && !window.confirm("Leave without saving your script changes?")) return;
              window.location.href = `/admin/ai-powered/review-videos/${e.target.value}`;
            }}
          >
            {versions.map((v) => (
              <option key={v.id} value={v.id}>
                Version #{v.id} · {formatDate(v.created_at)} · {v.status.replace("_", " ")}
              </option>
            ))}
          </Form.Select>
        )}
      </div>

      {!article && (
        <Alert variant="danger">The article for this video no longer exists.</Alert>
      )}

      {/* In progress */}
      {RUNNING.includes(video.status) && (
        <Card className="mb-3">
          <Card.Body className="d-flex align-items-center gap-3">
            <Spinner animation="border" />
            <div>
              <div className="fw-semibold">
                {video.renders_when_scripted && (video.status === "researching" ? "Step 1 of 3: " : "Step 2 of 3: ")}
                {video.status === "researching"
                  ? "Claude is checking the article and researching anything missing..."
                  : "Claude is writing the script..."}
              </div>
              <div className="text-muted small">
                {video.renders_when_scripted
                  ? `Then the videos are made automatically. The whole video usually takes ${TYPICAL_MINUTES.oneClick[lengthKey]} minutes. You can leave this page and come back.`
                  : `This usually takes ${TYPICAL_MINUTES.claudeStep} minutes. You can leave this page and come back.`}
              </div>
            </div>
          </Card.Body>
        </Card>
      )}

      {/* Rendering */}
      {RENDERING.includes(video.status) && (
        <Card className="mb-3">
          <Card.Body className="d-flex align-items-start gap-3">
            <Spinner animation="border" />
            <div className="flex-grow-1">
              <div className="fw-semibold">
                {!video.outputs && "Step 3 of 3: "}
                {video.status === "render_queued"
                  ? "Starting the video worker..."
                  : "Making the videos..."}
              </div>
              <div className="text-muted small">
                {video.render_progress || ""}
                {video.status === "rendering" &&
                  ` · This usually takes ${TYPICAL_MINUTES.render[lengthKey]} minutes. You can leave this page and come back.`}
              </div>
              {video.status === "render_queued" && video.worker_problem && (
                <Alert variant="danger" className="py-2 mt-2 mb-0 small" style={{ whiteSpace: "pre-wrap" }}>
                  {video.worker_problem}
                </Alert>
              )}
              {video.status === "render_queued" && !video.worker_problem && video.seconds_since_update > 150 && (
                <Alert variant="warning" className="py-2 mt-2 mb-0 small">
                  This is taking longer than usual. While this page is open, the website tries to
                  start the video worker again every minute.
                </Alert>
              )}
            </div>
            <Button
              variant="outline-danger"
              size="sm"
              disabled={acting}
              onClick={() => {
                if (window.confirm("Cancel this render?")) act({ action: "cancel_render" }, "Render cancelled");
              }}
            >
              Cancel
            </Button>
          </Card.Body>
        </Card>
      )}

      {/* Finished videos */}
      {video.outputs && !RENDERING.includes(video.status) && (
        <Card className="mb-3">
          <Card.Header className="d-flex flex-wrap justify-content-between gap-2">
            <span className="fw-semibold">Videos</span>
            <span className="small text-muted">
              {video.duration_seconds != null && formatDuration(Math.round(video.duration_seconds))}
              {video.rendered_at && ` · made ${formatDate(video.rendered_at)}`}
              {video.voice && ` · ${voiceLabel(video.voice)} voice`}
            </span>
          </Card.Header>
          <Card.Body>
            {!video.outputs_current && (
              <Alert variant="warning" className="py-2">
                The script has changed since these videos were made. Render again to update them.
              </Alert>
            )}
            <Row className="g-3">
              {video.outputs.landscape && (
                <Col md={8}>
                  <div className="small fw-semibold mb-1">16:9 · YouTube, website</div>
                  <video
                    src={video.outputs.landscape}
                    poster={video.outputs.thumbnail || undefined}
                    controls
                    preload="metadata"
                    style={{ width: "100%", background: "#000", borderRadius: 4 }}
                  />
                  <a className="btn btn-primary btn-sm mt-2" href={video.outputs.landscape} download>
                    Download 16:9 MP4
                  </a>
                </Col>
              )}
              {video.outputs.portrait && (
                <Col md={4}>
                  <div className="small fw-semibold mb-1">9:16 · Shorts, Reels</div>
                  <video
                    src={video.outputs.portrait}
                    controls
                    preload="metadata"
                    style={{ width: "100%", maxHeight: 520, background: "#000", borderRadius: 4 }}
                  />
                  <a className="btn btn-primary btn-sm mt-2" href={video.outputs.portrait} download>
                    Download 9:16 MP4
                  </a>
                </Col>
              )}
            </Row>
            <div className="d-flex flex-wrap gap-3 mt-3 small">
              {video.outputs.thumbnail && (
                <a href={video.outputs.thumbnail} download>
                  Download thumbnail (JPG, 1280×720)
                </a>
              )}
              {video.outputs.subtitles && (
                <a href={video.outputs.subtitles} download>
                  Download subtitles (SRT, for YouTube captions)
                </a>
              )}
            </div>
          </Card.Body>
        </Card>
      )}

      {/* Failed */}
      {video.status === "failed" && (
        <Alert variant="danger">
          <div className="fw-semibold mb-1">
            The {STEP_NAMES[video.failed_step || ""] || "research"} step failed.
          </div>
          <div className="mb-2" style={{ whiteSpace: "pre-wrap" }}>{video.error_message}</div>
          {video.failed_step === "render" ? (
            <Button variant="danger" size="sm" disabled={acting} onClick={() => setShowRender(true)}>
              Retry render
            </Button>
          ) : video.failed_step === "script" && video.research ? (
            <Button
              variant="danger"
              size="sm"
              disabled={acting}
              onClick={() => act({ action: "regenerate_script", instructions }, "Writing the script again")}
            >
              Retry script
            </Button>
          ) : (
            <Button
              variant="danger"
              size="sm"
              disabled={acting}
              onClick={() => act({ action: "redo_research" }, "Researching again")}
            >
              Retry research
            </Button>
          )}
        </Alert>
      )}

      {/* Facts to approve */}
      {video.status === "facts_ready" && video.research && (
        <Card className="mb-3">
          <Card.Header className="fw-semibold">Check the facts Claude found online</Card.Header>
          <Card.Body>
            {video.research.gaps.length > 0 && (
              <p className="mb-2">
                <strong>The article was missing:</strong> {video.research.gaps.join(", ")}.
              </p>
            )}
            {video.research.notes && (
              <Alert variant="warning" className="py-2">
                <strong>Claude&apos;s notes:</strong> {video.research.notes}
              </Alert>
            )}
            <p className="text-muted small">
              Untick anything you don&apos;t trust. Only ticked facts can be used in the script.
            </p>
            <div className="table-responsive">
              <table className="table table-sm align-middle">
                <thead>
                  <tr>
                    <th style={{ width: 40 }}>
                      <Form.Check
                        aria-label="Select all facts"
                        checked={selectedFacts.size === facts.length && facts.length > 0}
                        onChange={() =>
                          setSelectedFacts(
                            selectedFacts.size === facts.length
                              ? new Set()
                              : new Set(facts.map((f) => f.id))
                          )
                        }
                      />
                    </th>
                    <th style={{ width: 130 }}>Topic</th>
                    <th>Fact</th>
                    <th style={{ width: 220 }}>Source</th>
                  </tr>
                </thead>
                <tbody>
                  {facts.map((fact) => (
                    <tr key={fact.id}>
                      <td>
                        <Form.Check
                          aria-label={`Use fact ${fact.id}`}
                          checked={selectedFacts.has(fact.id)}
                          onChange={() => {
                            const next = new Set(selectedFacts);
                            if (next.has(fact.id)) next.delete(fact.id);
                            else next.add(fact.id);
                            setSelectedFacts(next);
                          }}
                        />
                      </td>
                      <td className="small">{fact.topic}</td>
                      <td>{fact.statement}</td>
                      <td className="small">
                        <a href={fact.source_url} target="_blank" rel="noreferrer">
                          {fact.source_title || fact.source_url}
                        </a>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="d-flex gap-2">
              <Button
                variant="success"
                disabled={acting}
                onClick={() =>
                  act(
                    { action: "approve_facts", approved_ids: Array.from(selectedFacts) },
                    "Writing the script"
                  )
                }
              >
                Write script with {selectedFacts.size} fact{selectedFacts.size === 1 ? "" : "s"}
              </Button>
              <Button
                variant="outline-secondary"
                disabled={acting}
                onClick={() => act({ action: "redo_research" }, "Researching again")}
              >
                Redo research
              </Button>
            </div>
          </Card.Body>
        </Card>
      )}

      {/* Script editor */}
      {canEditScript(video) && draft && (
        <>
          <Card className="mb-3">
            <Card.Body>
              <Row className="g-3">
                <Col md={7}>
                  <Form.Group className="mb-2">
                    <Form.Label className="fw-semibold">Video title</Form.Label>
                    <Form.Control
                      value={draft.video_title}
                      onChange={(e) => {
                        const value = e.target.value;
                        update((s) => {
                          s.video_title = value;
                        });
                      }}
                    />
                  </Form.Group>
                  <Form.Group>
                    <Form.Label className="fw-semibold">YouTube description</Form.Label>
                    <Form.Control
                      as="textarea"
                      rows={3}
                      value={draft.description}
                      onChange={(e) => {
                        const value = e.target.value;
                        update((s) => {
                          s.description = value;
                        });
                      }}
                    />
                  </Form.Group>
                </Col>
                <Col md={5}>
                  <div className="p-3 bg-light rounded h-100">
                    <div>
                      <strong>{draft.scenes.length}</strong> scenes ·{" "}
                      <strong>{totalWords}</strong> words · about{" "}
                      <strong>{formatDuration(totalSeconds)}</strong>
                    </div>
                    <div className="small text-muted mb-2">
                      Target for {target.label}: {target.minWords}–{target.maxWords} words in{" "}
                      {sceneTarget.minScenes}–{sceneTarget.maxScenes} scenes
                      {savedPictureSpeed !== DEFAULT_SPEED && ` (${SPEED_LABELS[savedPictureSpeed].toLowerCase()} picture speed)`}.
                      {totalWords < target.minWords && " A little short."}
                      {totalWords > target.maxWords && " A little long."}
                    </div>
                    <div className="small text-muted">
                      Sources: <Badge bg="secondary">article</Badge> means the fact came from your
                      article; <Badge bg="info">F1</Badge> etc. are web facts (hover for details).
                    </div>
                    {(uploads.length > 0 || (video.keywords?.length ?? 0) > 0) && (
                      <div className="small text-muted mt-2">
                        {uploads.length > 0 && (
                          <div>
                            Your photos and videos: {uploads.length} (
                            {uploads.map((m) => m.id).join(", ")}), shown in the scenes marked{" "}
                            <Badge bg="warning" text="dark">M1</Badge> etc.
                          </div>
                        )}
                        {(video.keywords?.length ?? 0) > 0 && (
                          <div>
                            Keywords:{" "}
                            {video.keywords!.map((k) => (
                              <Badge key={k} bg="light" text="dark" className="me-1 border">
                                {k}
                              </Badge>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </Col>
              </Row>
            </Card.Body>
          </Card>

          {draft.scenes.map((scene, index) => {
            const words = countWords(scene.narration);
            // A comparison card shows its table; without a usable table it falls back to the points.
            const tableOk = scene.type === "comparison" && tableUsable(scene.table);
            const showPoints = (CARD_TYPES.includes(scene.type) && !tableOk) || scene.points.some(Boolean);
            const upload = scene.media ? uploadById.get(scene.media) : undefined;
            const canShowUpload = MEDIA_SCENE_TYPES.includes(scene.type);
            const fixed = fixedSceneSeconds(scene);
            // "Voice decides": a scene with narration lasts as long as its voice.
            const followsVoice = sync === "voice" && fixed !== null && !!scene.narration.trim();
            const wordLimit = fixed && !followsVoice ? mediaWordLimit(fixed, voiceSpeed) : null;
            return (
              <Card key={index} className="mb-3">
                <Card.Header className="d-flex flex-wrap align-items-center gap-2">
                  <strong>Scene {index + 1}</strong>
                  <Form.Select
                    size="sm"
                    style={{ width: 170 }}
                    value={scene.type}
                    onChange={(e) => {
                      const type = e.target.value as SceneType;
                      // Only intro and photo scenes show the editor's uploads.
                      updateScene(index, MEDIA_SCENE_TYPES.includes(type) ? { type } : { type, media: undefined, seconds: undefined });
                    }}
                  >
                    {SCENE_TYPES.map((t) => (
                      <option key={t} value={t}>
                        {SCENE_TYPE_LABELS[t]}
                      </option>
                    ))}
                  </Form.Select>
                  <span className={`small ${wordLimit !== null && words > wordLimit ? "text-danger" : "text-muted"}`}>
                    {followsVoice
                      ? `${words} words · ~${secondsFor(words, voiceSpeed)} sec (follows the voice; set ${fixed} sec)`
                      : fixed
                        ? `${words} of ${wordLimit} words · ${fixed} sec (set)`
                        : `${words} words · ~${secondsFor(words, voiceSpeed)} sec`}
                  </span>
                  <Button
                    size="sm"
                    variant={preview?.index === index ? "secondary" : "outline-secondary"}
                    disabled={!scene.narration.trim()}
                    onClick={() => listen(index, scene.narration)}
                    title={`Hear this narration in the ${voiceLabel(voice)} voice`}
                  >
                    {preview?.index === index ? (
                      preview.loading ? (
                        <Spinner animation="border" size="sm" />
                      ) : (
                        "■ Stop"
                      )
                    ) : (
                      "▶ Listen"
                    )}
                  </Button>
                  <span className="ms-auto d-flex gap-1">
                    <Button size="sm" variant="outline-secondary" disabled={index === 0} onClick={() => moveScene(index, -1)} title="Move up">
                      ↑
                    </Button>
                    <Button size="sm" variant="outline-secondary" disabled={index === draft.scenes.length - 1} onClick={() => moveScene(index, 1)} title="Move down">
                      ↓
                    </Button>
                    <Button size="sm" variant="outline-secondary" onClick={() => addScene(index)} title="Add a scene after this one">
                      + Scene
                    </Button>
                    <Button
                      size="sm"
                      variant="outline-danger"
                      disabled={draft.scenes.length <= 1}
                      onClick={() => deleteScene(index)}
                      title="Delete scene"
                    >
                      Delete
                    </Button>
                  </span>
                </Card.Header>
                <Card.Body>
                  <Row className="g-3">
                    <Col md={4}>
                      <div
                        className="bg-dark rounded mb-2 d-flex align-items-center justify-content-center"
                        style={{ aspectRatio: "16 / 9", overflow: "hidden" }}
                      >
                        {upload ? (
                          <div className="position-relative w-100 h-100">
                            {upload.thumb_url && (
                              <img src={upload.thumb_url} alt="" style={{ width: "100%", height: "100%", objectFit: "cover" }} />
                            )}
                            <Badge bg="warning" text="dark" className="position-absolute top-0 start-0 m-1">
                              {upload.id} · your {upload.type === "video" ? "video" : "photo"} ·{" "}
                              {MEDIA_KIND_LABELS[upload.kind]}
                            </Badge>
                          </div>
                        ) : scene.image >= 0 && images[scene.image] ? (
                          <img
                            src={images[scene.image].url}
                            alt=""
                            style={{ width: "100%", height: "100%", objectFit: "cover" }}
                          />
                        ) : (
                          <span className="text-white-50 small">
                            {CARD_TYPES.includes(scene.type) ? "Plain card background" : "No photo"}
                          </span>
                        )}
                      </div>
                      <div className="d-flex flex-wrap gap-1">
                        <button
                          type="button"
                          className={`btn btn-sm ${scene.image < 0 && !upload ? "btn-primary" : "btn-outline-secondary"}`}
                          onClick={() => updateScene(index, { image: -1, media: undefined, seconds: undefined })}
                        >
                          None
                        </button>
                        {canShowUpload &&
                          uploads.map((m) => (
                            <img
                              key={m.id}
                              src={m.thumb_url || ""}
                              alt={m.id}
                              title={`${m.id}: your ${m.type} (${MEDIA_KIND_LABELS[m.kind]}${m.note ? `, ${m.note}` : ""}), ${m.seconds} sec`}
                              loading="lazy"
                              onClick={() => updateScene(index, { media: m.id, seconds: m.seconds, image: -1 })}
                              style={{
                                width: 56,
                                height: 36,
                                objectFit: "cover",
                                cursor: "pointer",
                                border: scene.media === m.id ? "3px solid #ffc107" : "1px dashed #ffc107",
                                borderRadius: 3,
                              }}
                            />
                          ))}
                        {images.map((img, i) => (
                          <img
                            key={img.url}
                            src={img.url}
                            alt={`Photo ${i}`}
                            title={`Photo ${i} (${img.source})`}
                            loading="lazy"
                            onClick={() => updateScene(index, { image: i, media: undefined, seconds: undefined })}
                            style={{
                              width: 56,
                              height: 36,
                              objectFit: "cover",
                              cursor: "pointer",
                              border: !upload && scene.image === i ? "3px solid #0d6efd" : "1px solid #ccc",
                              borderRadius: 3,
                            }}
                          />
                        ))}
                      </div>
                      {upload && (
                        <div className="d-flex align-items-center gap-2 mt-2">
                          <Form.Label className="small mb-0">Seconds</Form.Label>
                          <Form.Select
                            size="sm"
                            style={{ width: 80 }}
                            value={scene.seconds ?? upload.seconds}
                            onChange={(e) => updateScene(index, { seconds: clampSeconds(e.target.value, upload.seconds) })}
                          >
                            {SECOND_CHOICES.map((n) => (
                              <option key={n} value={n}>
                                {n}
                              </option>
                            ))}
                          </Form.Select>
                          {upload.type === "video" && upload.duration && (scene.seconds ?? 0) > upload.duration + 0.5 && (
                            <span className="small text-muted">clip repeats</span>
                          )}
                        </div>
                      )}
                    </Col>
                    <Col md={8}>
                      <Form.Group className="mb-2">
                        <Form.Label className="small mb-1">On-screen heading</Form.Label>
                        <Form.Control
                          size="sm"
                          value={scene.heading}
                          onChange={(e) => updateScene(index, { heading: e.target.value })}
                        />
                      </Form.Group>
                      <Form.Group className="mb-2">
                        <Form.Label className="small mb-1">Narration (spoken)</Form.Label>
                        <Form.Control
                          as="textarea"
                          rows={3}
                          value={scene.narration}
                          onChange={(e) => updateScene(index, { narration: e.target.value })}
                        />
                        {wordLimit !== null && words > wordLimit && (
                          <Form.Text className="text-danger">
                            Longer than fits in {scene.seconds} seconds (about {wordLimit} words).{" "}
                            {sync === "exact"
                              ? "When rendering, Claude shortens it to fit and the shorter line is saved here."
                              : "The voice is read a little faster to fit; if it still doesn't fit, the scene runs longer."}
                          </Form.Text>
                        )}
                      </Form.Group>
                      {scene.type === "comparison" && (
                        <Form.Group className="mb-2">
                          <Form.Label className="small mb-1">
                            Comparison table: first line the column names, then one line per model (this
                            vehicle first). Separate cells with |
                          </Form.Label>
                          <TableEditor table={scene.table} onChange={(table) => updateScene(index, { table })} />
                          {!tableOk && (
                            <Form.Text className="text-danger">
                              The table needs at least two column names and one model line. Until then the
                              card shows the points below instead, and an incomplete table is dropped when you save.
                            </Form.Text>
                          )}
                          {tableOk && (
                            <div className="d-flex align-items-center gap-2 mt-2">
                              <Form.Label htmlFor={`card-seconds-${index}`} className="small mb-0">
                                Seconds on screen
                              </Form.Label>
                              <Form.Select
                                id={`card-seconds-${index}`}
                                size="sm"
                                style={{ width: 90 }}
                                value={scene.seconds ?? ""}
                                onChange={(e) =>
                                  updateScene(index, {
                                    seconds: e.target.value === "" ? undefined : clampCardSeconds(e.target.value) ?? undefined,
                                  })
                                }
                              >
                                <option value="">Auto</option>
                                {CARD_SECOND_CHOICES.map((n) => (
                                  <option key={n} value={n}>
                                    {n}
                                  </option>
                                ))}
                              </Form.Select>
                              <span className="small text-muted">Auto: as long as the voiceover.</span>
                            </div>
                          )}
                        </Form.Group>
                      )}
                      {showPoints && (
                        <Row className="g-2">
                          <Col md={scene.type === "pros_cons" ? 6 : 12}>
                            <Form.Label className="small mb-1">
                              {scene.type === "pros_cons" ? "Pros" : "On-screen points"} (one per line)
                            </Form.Label>
                            <Form.Control
                              as="textarea"
                              rows={4}
                              value={scene.points.join("\n")}
                              onChange={(e) => updateScene(index, { points: e.target.value.split("\n") })}
                            />
                          </Col>
                          {scene.type === "pros_cons" && (
                            <Col md={6}>
                              <Form.Label className="small mb-1">Cons (one per line)</Form.Label>
                              <Form.Control
                                as="textarea"
                                rows={4}
                                value={scene.cons.join("\n")}
                                onChange={(e) => updateScene(index, { cons: e.target.value.split("\n") })}
                              />
                            </Col>
                          )}
                        </Row>
                      )}
                      {scene.sources.length > 0 && (
                        <div className="mt-2 small">
                          Sources:{" "}
                          {scene.sources.map((src) => {
                            const fact = factById.get(src);
                            return (
                              <Badge
                                key={src}
                                bg={fact ? "info" : "secondary"}
                                className="me-1"
                                title={fact ? `${fact.statement} (${fact.source_title || fact.source_url})` : undefined}
                              >
                                {src}
                              </Badge>
                            );
                          })}
                        </div>
                      )}
                    </Col>
                  </Row>
                </Card.Body>
              </Card>
            );
          })}

          {/* Action bar */}
          <div
            className="d-flex flex-wrap gap-2 p-3 bg-white border rounded shadow-sm mb-4"
            style={{ position: "sticky", bottom: 8, zIndex: 5 }}
          >
            <Button
              variant="primary"
              disabled={!dirty || acting}
              onClick={() => act({ action: "save_script", script: draft }, "Script saved")}
            >
              {dirty ? "Save changes" : "Saved"}
            </Button>
            <Button
              variant="outline-secondary"
              disabled={!dirty || acting}
              onClick={() => {
                if (video.script) setDraft(structuredClone(video.script));
                setDirty(false);
              }}
            >
              Discard changes
            </Button>
            <Button variant="outline-primary" disabled={acting} onClick={() => setShowRegenerate(true)}>
              Regenerate script
            </Button>
            <Button
              variant="outline-secondary"
              disabled={acting}
              onClick={() => {
                if (window.confirm("Redo the research? This replaces the facts and the script.")) {
                  act({ action: "redo_research" }, "Researching again");
                }
              }}
            >
              Redo research
            </Button>
            <div className="ms-auto d-flex align-items-center gap-2">
              <Form.Label htmlFor="voice" className="small mb-0">
                Voice
              </Form.Label>
              <Form.Select
                id="voice"
                size="sm"
                style={{ width: 170 }}
                value={voice}
                onChange={(e) => {
                  stopPreview();
                  setVoice(e.target.value as TtsVoice);
                }}
              >
                {VOICE_GROUPS.map((group) => (
                  <optgroup key={group.gender} label={group.label}>
                    {TTS_VOICES.filter((v) => VOICE_GENDERS[v] === group.gender).map((v) => (
                      <option key={v} value={v}>
                        {voiceLabel(v)}
                      </option>
                    ))}
                  </optgroup>
                ))}
              </Form.Select>
              <Form.Label htmlFor="voice-speed" className="small mb-0">
                Speed
              </Form.Label>
              <Form.Select
                id="voice-speed"
                size="sm"
                style={{ width: 100 }}
                value={voiceSpeed}
                disabled={!video.media_available}
                title={
                  video.media_available
                    ? VOICE_SPEED_HELP[voiceSpeed]
                    : "Run db/migrations/010_review_video_media.sql to choose the voice speed"
                }
                onChange={(e) => {
                  stopPreview();
                  setVoiceSpeed(e.target.value as Speed);
                }}
              >
                {SPEEDS.map((speed) => (
                  <option key={speed} value={speed}>
                    {SPEED_LABELS[speed]}
                  </option>
                ))}
              </Form.Select>
              {(hasSetSeconds || sync !== DEFAULT_SYNC_MODE) && (
                <>
                  <Form.Label htmlFor="sync" className="small mb-0">
                    Sync
                  </Form.Label>
                  <Form.Select
                    id="sync"
                    size="sm"
                    style={{ width: 200 }}
                    value={sync}
                    disabled={!video.media_available}
                    title={
                      video.media_available
                        ? SYNC_MODE_HELP[sync]
                        : "Run db/migrations/010_review_video_media.sql to choose how the voice and set seconds are kept in step"
                    }
                    onChange={(e) => setSync(e.target.value as SyncMode)}
                  >
                    {SYNC_MODES.map((mode) => (
                      <option key={mode} value={mode}>
                        {SYNC_MODE_LABELS[mode]}
                      </option>
                    ))}
                  </Form.Select>
                </>
              )}
              <Button
                variant="success"
                disabled={acting || !video.render_available}
                title={
                  video.render_available
                    ? undefined
                    : "Run db/migrations/008_review_video_render.sql to enable rendering"
                }
                onClick={() => setShowRender(true)}
              >
                {video.outputs && video.outputs_current && !dirty ? "Render again" : "Render video"}
              </Button>
            </div>
          </div>
          {!video.render_available && (
            <Alert variant="warning" className="py-2 small">
              Rendering needs a database update: run <code>db/migrations/008_review_video_render.sql</code>.
            </Alert>
          )}

          {facts.length > 0 && (
            <details className="mb-4">
              <summary className="fw-semibold">Web facts for this video</summary>
              <ul className="mt-2">
                {facts.map((fact) => (
                  <li key={fact.id} className={fact.approved ? "" : "text-muted text-decoration-line-through"}>
                    <Badge bg={fact.approved ? "info" : "secondary"} className="me-1">{fact.id}</Badge>
                    {fact.statement}{" "}
                    <a href={fact.source_url} target="_blank" rel="noreferrer" className="small">
                      ({fact.source_title || "source"})
                    </a>
                  </li>
                ))}
              </ul>
            </details>
          )}
        </>
      )}

      <Modal show={showRender} onHide={() => setShowRender(false)} centered>
        <Modal.Header closeButton>
          <Modal.Title>Render video</Modal.Title>
        </Modal.Header>
        <Modal.Body>
          <p className="mb-2">
            This makes two MP4 files from the script, with the <strong>{voiceLabel(voice)}</strong>{" "}
            voice:
          </p>
          <ul className="mb-2">
            <li>16:9 (1920×1080) for YouTube and the website</li>
            <li>9:16 (1080×1920) for Shorts and Reels</li>
          </ul>
          <p className="mb-2 small">
            Voice speed: <strong>{SPEED_LABELS[voiceSpeed]}</strong>. {VOICE_SPEED_HELP[voiceSpeed]}
          </p>
          {hasSetSeconds && (
            <p className="mb-2 small">
              Sync: <strong>{SYNC_MODE_LABELS[sync]}</strong>. {SYNC_MODE_HELP[sync]}
            </p>
          )}
          <Form.Check
            type="checkbox"
            id="render-subtitles"
            className="mb-2"
            label="Burn subtitles into the video"
            checked={video.subtitles_setting_available ? subtitles : true}
            disabled={!video.subtitles_setting_available}
            onChange={(e) => setSubtitles(e.target.checked)}
          />
          <p className="mb-2 small text-muted">
            {video.subtitles_setting_available
              ? "Most people watch social videos without sound. A subtitle file (SRT) is made either way, for YouTube captions."
              : "Subtitles are always burned in until db/migrations/009_review_video_subtitles.sql is run."}
          </p>
          <p className="mb-2 small text-muted">
            About {formatDuration(secondsFor(totalWords, voiceSpeed) + (draft?.scenes.length || 0))} long. Rendering
            usually takes {TYPICAL_MINUTES.render[lengthKey]} minutes and you can leave this page. Voice and subtitle timing cost about $
            {Math.max(0.01, ((secondsFor(totalWords) / 60) * TTS_USD_PER_MINUTE)).toFixed(2)}.
            {video.outputs && " The new videos replace the current ones."}
          </p>
          {dirty && <Alert variant="info" className="py-2 small mb-0">Your unsaved script changes will be saved first.</Alert>}
        </Modal.Body>
        <Modal.Footer>
          <Button variant="secondary" onClick={() => setShowRender(false)}>
            Cancel
          </Button>
          <Button variant="success" disabled={acting || !draft} onClick={startRender}>
            {dirty ? "Save and render" : "Render"}
          </Button>
        </Modal.Footer>
      </Modal>

      <Modal show={showRegenerate} onHide={() => setShowRegenerate(false)} centered>
        <Modal.Header closeButton>
          <Modal.Title>Regenerate script</Modal.Title>
        </Modal.Header>
        <Modal.Body>
          <p>
            Claude writes a new script from the article and the approved facts. This
            replaces the current script{dirty ? ", including your unsaved changes" : ""}.
          </p>
          <Form.Label>Notes for Claude (optional)</Form.Label>
          <Form.Control
            as="textarea"
            rows={3}
            placeholder="e.g. Focus more on payload and running costs; shorter intro."
            value={instructions}
            onChange={(e) => setInstructions(e.target.value)}
          />
          <Form.Label htmlFor="picture-speed" className="mt-3 mb-1">
            Picture speed
          </Form.Label>
          <Form.Select
            id="picture-speed"
            value={pictureSpeed}
            disabled={!video.media_available}
            onChange={(e) => setPictureSpeed(e.target.value as Speed)}
          >
            {SPEEDS.map((speed) => (
              <option key={speed} value={speed}>
                {SPEED_LABELS[speed]}
              </option>
            ))}
          </Form.Select>
          <Form.Text>
            {video.media_available
              ? PICTURE_SPEED_HELP[pictureSpeed]
              : "Run db/migrations/010_review_video_media.sql to choose the picture speed."}
          </Form.Text>
        </Modal.Body>
        <Modal.Footer>
          <Button variant="secondary" onClick={() => setShowRegenerate(false)}>
            Cancel
          </Button>
          <Button
            variant="primary"
            disabled={acting}
            onClick={async () => {
              const ok = await act(
                { action: "regenerate_script", instructions, picture_speed: pictureSpeed },
                "Writing a new script"
              );
              if (ok) {
                setShowRegenerate(false);
                setDirty(false);
              }
            }}
          >
            Regenerate
          </Button>
        </Modal.Footer>
      </Modal>
    </div>
  );
}
