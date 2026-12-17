/* eslint-disable @next/next/no-img-element */
"use client";

import React, { useEffect, useRef, useState } from "react";
import axios from "axios";
import { useRouter } from "next/navigation";
import { Badge, Button, Form, Modal, ProgressBar } from "react-bootstrap";
import { toast } from "react-toastify";
import {
  CARD_SECONDS,
  DEFAULT_FEMALE_VOICE,
  DEFAULT_SPEED,
  DEFAULT_SYNC_MODE,
  DEFAULT_VOICE,
  LENGTH_PRESETS,
  MEDIA_KINDS,
  MEDIA_KIND_LABELS,
  MEDIA_LIMITS,
  PICTURE_SPEED_HELP,
  SPEEDS,
  SPEED_LABELS,
  SYNC_MODES,
  SYNC_MODE_HELP,
  SYNC_MODE_LABELS,
  TYPICAL_MINUTES,
  VOICE_GENDERS,
  VOICE_SPEED_FACTORS,
  VOICE_SPEED_HELP,
  WORDS_PER_MINUTE,
  clampCardSeconds,
  clampSeconds,
  isSpeed,
  isSyncMode,
  isTtsVoice,
  mediaTypeOf,
  mediaWordLimit,
  parseKeywords,
  sectionOverLimit,
  splitSeconds,
  voiceName,
  type LengthPreset,
  type MediaKind,
  type MediaType,
  type Speed,
  type SyncMode,
  type TtsVoice,
} from "@/lib/reviewVideo/types";

const API = `${process.env.NEXT_PUBLIC_BACKEND_URL}api/admin/review-videos`;
/** Files go up in pieces under 1 MB, so the web server's upload limit never blocks a video. */
const CHUNK_BYTES = 768 * 1024;

const ACCEPT =
  ".jpg,.jpeg,.png,.webp,.avif,.mp4,.mov,.m4v,.webm,image/jpeg,image/png,image/webp,image/avif,video/mp4,video/quicktime,video/webm";

const KIND_HELP: Record<MediaKind, string> = {
  exterior: "Outside shots of the vehicle: front, side, rear, details.",
  interior: "Cabin, dashboard, seats, load area, controls.",
  performance: "The vehicle on the move: acceleration, cornering, off-road, pulling a load.",
  testing: "Test drives and test runs: braking, ride quality, mileage, load or gradient tests.",
  competitor:
    "Rival models. Write the model in the note. If you add none, Claude looks up the main rivals online (with sources) and shows a comparison table.",
};

type Draft = {
  localId: string;
  kind: MediaKind;
  name: string;
  type: MediaType;
  status: "uploading" | "ready" | "failed";
  progress: number;
  error?: string;
  key?: string;
  thumb_key?: string;
  thumb_url?: string;
  width?: number;
  height?: number;
  duration?: number | null;
  seconds: number;
  note: string;
  /** Carried over from the previous version: already in use, so never deleted here. */
  fromEarlier?: boolean;
};

export type CreateTarget = { id: number; title: string; video_id: number | null };

let nextLocalId = 1;

const SECOND_CHOICES = Array.from(
  { length: MEDIA_LIMITS.maxSeconds - MEDIA_LIMITS.minSeconds + 1 },
  (_, i) => MEDIA_LIMITS.minSeconds + i
);

/** A section's total seconds; null = Auto (each file keeps its own seconds). */
type Totals = Record<MediaKind, number | null>;
const NO_TOTALS: Totals = { exterior: null, interior: null, performance: null, testing: null, competitor: null };

const TOTAL_STEPS = [2, 3, 4, 5, 6, 8, 10, 12, 15, 20, 25, 30, 40, 45, 50, 60, 75, 90, 120, 150, 180];
/** Most seconds offered for a section that has no files yet. */
const EMPTY_SECTION_MAX = 180;

/** Totals a section can have: each file 2-30 seconds; with no files, the comparison card's range for Competitor. */
function totalChoices(kind: MediaKind, count: number, current: number | null): number[] {
  const { minSeconds, maxSeconds } = MEDIA_LIMITS;
  const [min, max] = count
    ? [count * minSeconds, count * maxSeconds]
    : kind === "competitor"
      ? [CARD_SECONDS.min, CARD_SECONDS.max]
      : [minSeconds, EMPTY_SECTION_MAX];
  const choices = new Set(TOTAL_STEPS.filter((n) => n >= min && n <= max));
  if (count) {
    choices.add(min);
    choices.add(max);
  }
  if (current) choices.add(current);
  return Array.from(choices).sort((a, b) => a - b);
}

/** One line under a section's heading explaining what its total does. */
function totalHint(kind: MediaKind, count: number, total: number | null, sum: number, voiceSpeed: Speed): string {
  if (count > 0) {
    // Auto: each file keeps its own seconds.
    if (total === null) return "";
    if (sum !== total) {
      return `Each file can be ${MEDIA_LIMITS.minSeconds}-${MEDIA_LIMITS.maxSeconds} seconds, so ${count} file${count === 1 ? "" : "s"} make ${sum} seconds.`;
    }
    return count > 1 ? `${total} seconds shared between the ${count} files. You can change each one below.` : "";
  }
  if (!total) return "";
  if (kind === "competitor") {
    return `No rival files, so the comparison card stays on screen ${total} seconds (voiceover up to ${mediaWordLimit(total, voiceSpeed)} words).`;
  }
  return `${total} seconds, shared between the photos and videos you add here.`;
}

export default function CreateVideoDialog({ target, onClose }: { target: CreateTarget | null; onClose: () => void }) {
  const router = useRouter();
  const [preset, setPreset] = useState<LengthPreset>("standard");
  const [voice, setVoice] = useState<TtsVoice>(DEFAULT_VOICE);
  const [sync, setSync] = useState<SyncMode>(DEFAULT_SYNC_MODE);
  const [voiceSpeed, setVoiceSpeed] = useState<Speed>(DEFAULT_SPEED);
  const [pictureSpeed, setPictureSpeed] = useState<Speed>(DEFAULT_SPEED);
  const [items, setItems] = useState<Draft[]>([]);
  const [keywords, setKeywords] = useState("");
  const [totals, setTotals] = useState<Totals>(NO_TOTALS);
  const totalsRef = useRef<Totals>(NO_TOTALS);
  totalsRef.current = totals;
  const [starting, setStarting] = useState(false);
  const [prefilling, setPrefilling] = useState(false);
  const aborts = useRef(new Map<string, AbortController>());
  /** Uploads whose last piece is on its way: let them finish, then delete the file if it was removed. */
  const finishing = useRef(new Set<string>());
  const queue = useRef<Promise<void>>(Promise.resolve());
  const itemsRef = useRef<Draft[]>([]);
  itemsRef.current = items;

  // Fresh form each time it opens; a new version starts with the last version's media and keywords.
  useEffect(() => {
    if (!target) return;
    setPreset("standard");
    setVoice(DEFAULT_VOICE);
    setSync(DEFAULT_SYNC_MODE);
    setVoiceSpeed(DEFAULT_SPEED);
    setPictureSpeed(DEFAULT_SPEED);
    setItems([]);
    setKeywords("");
    totalsRef.current = NO_TOTALS;
    setTotals(NO_TOTALS);
    setStarting(false);
    setPrefilling(false);
    if (!target.video_id) return;
    let cancelled = false;
    setPrefilling(true);
    axios
      .get(`${API}/${target.video_id}`)
      .then((res) => {
        if (cancelled) return;
        const v = res.data?.video;
        if (v?.length_preset && v.length_preset in LENGTH_PRESETS) setPreset(v.length_preset);
        if (isTtsVoice(v?.voice)) setVoice(v.voice);
        if (isSyncMode(v?.sync_mode)) setSync(v.sync_mode);
        if (isSpeed(v?.voice_speed)) setVoiceSpeed(v.voice_speed);
        if (isSpeed(v?.picture_speed)) setPictureSpeed(v.picture_speed);
        setKeywords(Array.isArray(v?.keywords) ? v.keywords.join(", ") : "");
        const earlier: Draft[] = (Array.isArray(v?.media) ? v.media : []).map((m: any) => ({
            localId: `L${nextLocalId++}`,
            kind: m.kind,
            name: m.note || `${MEDIA_KIND_LABELS[m.kind as MediaKind]} ${m.type}`,
            type: m.type,
            status: "ready" as const,
            progress: 1,
            key: m.key,
            thumb_key: m.thumb_key,
            thumb_url: m.thumb_url,
            width: m.width,
            height: m.height,
            duration: m.duration,
            seconds: m.seconds,
            note: m.note || "",
            fromEarlier: true,
          }));
        // Kept in front of anything added meanwhile (adding is off while this loads, but to be safe).
        itemsRef.current = [...earlier, ...itemsRef.current];
        setItems((list) => [...earlier, ...list]);
        // The comparison card's seconds, when the last version had no rival files.
        const cardSeconds = clampCardSeconds(v?.comparison_seconds);
        if (cardSeconds && !earlier.some((d) => d.kind === "competitor")) {
          totalsRef.current = { ...totalsRef.current, competitor: cardSeconds };
          setTotals(totalsRef.current);
        }
      })
      .catch(() => {
        // Start with an empty form.
      })
      .finally(() => !cancelled && setPrefilling(false));
    return () => {
      cancelled = true;
      setPrefilling(false);
    };
  }, [target]);

  const update = (localId: string, change: Partial<Draft>) =>
    setItems((list) => list.map((item) => (item.localId === localId ? { ...item, ...change } : item)));

  /** Shares a section's total evenly over its files that are uploading or uploaded (Auto: no change). */
  const shareTotal = (list: Draft[], kind: MediaKind): Draft[] => {
    const total = totalsRef.current[kind];
    if (total === null) return list;
    const live = list.filter((d) => d.kind === kind && d.status !== "failed");
    const parts = splitSeconds(total, live.length);
    const share = new Map(live.map((d, i) => [d.localId, parts[i]]));
    return list.map((d) => (share.has(d.localId) ? { ...d, seconds: share.get(d.localId)! } : d));
  };

  const setTotal = (kind: MediaKind, total: number | null) => {
    totalsRef.current = { ...totalsRef.current, [kind]: total };
    setTotals(totalsRef.current);
    setItems((list) => shareTotal(list, kind));
  };

  /** One file's seconds changed by hand: the section's total becomes the new sum. */
  const changeSeconds = (item: Draft, seconds: number) => {
    const list = itemsRef.current.map((d) => (d.localId === item.localId ? { ...d, seconds } : d));
    if (totalsRef.current[item.kind] !== null) {
      const sum = list
        .filter((d) => d.kind === item.kind && d.status !== "failed")
        .reduce((total, d) => total + d.seconds, 0);
      totalsRef.current = { ...totalsRef.current, [item.kind]: sum };
      setTotals(totalsRef.current);
    }
    update(item.localId, { seconds });
  };

  /** An upload failed: it no longer takes a share of the section's seconds. */
  const fail = (localId: string, error: string) =>
    setItems((list) => {
      const item = list.find((d) => d.localId === localId);
      const next = list.map((d) => (d.localId === localId ? { ...d, status: "failed" as const, error } : d));
      return item ? shareTotal(next, item.kind) : next;
    });

  /** Removes uploads made in this form (best effort); the files of an earlier version stay. */
  const discard = (list: Draft[]) => {
    for (const item of list) {
      if (!finishing.current.has(item.localId)) aborts.current.get(item.localId)?.abort();
      if (item.status === "ready" && !item.fromEarlier && item.key) {
        axios.delete(`${API}/media`, { params: { key: item.key, thumb: item.thumb_key } }).catch(() => {});
      }
    }
  };

  const close = () => {
    if (starting) return;
    discard(itemsRef.current);
    itemsRef.current = [];
    setItems([]);
    onClose();
  };

  const uploadOne = async (localId: string, file: File) => {
    // Removed (or the form closed) while it waited its turn.
    if (!itemsRef.current.some((d) => d.localId === localId)) return;
    const controller = new AbortController();
    aborts.current.set(localId, controller);
    try {
      let upload: string | null = null;
      let offset = 0;
      while (offset < file.size) {
        const end = Math.min(file.size, offset + CHUNK_BYTES);
        const last = end >= file.size;
        if (last) finishing.current.add(localId);
        const res: any = await axios.post(`${API}/media`, file.slice(offset, end), {
          params: { upload: upload || undefined, offset, size: file.size, name: file.name, last: last ? 1 : undefined },
          headers: { "Content-Type": "application/octet-stream" },
          signal: controller.signal,
        });
        upload = res.data.upload;
        offset = end;
        if (!last) {
          update(localId, { progress: offset / file.size });
          continue;
        }
        const item = res.data.item;
        // Removed while the last piece was on its way: throw the file away again.
        if (!itemsRef.current.some((d) => d.localId === localId)) {
          axios.delete(`${API}/media`, { params: { key: item.key, thumb: item.thumb_key } }).catch(() => {});
          return;
        }
        // A short clip defaults to its own length; with a section total, the file keeps its share.
        const kind = itemsRef.current.find((d) => d.localId === localId)?.kind;
        const seconds =
          kind && totalsRef.current[kind] !== null
            ? {}
            : {
                seconds:
                  item.type === "video" && item.duration
                    ? clampSeconds(Math.min(MEDIA_LIMITS.videoSeconds, Math.floor(item.duration)), MEDIA_LIMITS.videoSeconds)
                    : MEDIA_LIMITS.photoSeconds,
              };
        update(localId, {
          status: "ready",
          progress: 1,
          key: item.key,
          thumb_key: item.thumb_key,
          thumb_url: item.thumb_url,
          width: item.width,
          height: item.height,
          duration: item.duration,
          ...seconds,
        });
      }
    } catch (err: any) {
      if (controller.signal.aborted) return;
      fail(localId, err?.response?.data?.error || "The upload failed.");
    } finally {
      aborts.current.delete(localId);
      finishing.current.delete(localId);
    }
  };

  const addFiles = (kind: MediaKind, files: FileList | null) => {
    if (!files?.length) return;
    // Each section takes up to MEDIA_LIMITS.perSection photos and videos (failed uploads don't count).
    const { perSection } = MEDIA_LIMITS;
    const label = MEDIA_KIND_LABELS[kind];
    const room = perSection - itemsRef.current.filter((d) => d.kind === kind && d.status !== "failed").length;
    if (room <= 0) {
      toast.warn(`${label} is full: each section takes up to ${perSection} photos and videos.`);
      return;
    }
    const chosen = Array.from(files).slice(0, room);
    if (files.length > room) {
      toast.warn(`Only the first ${room} file${room === 1 ? " was" : "s were"} added: ${label} takes up to ${perSection}.`);
    }
    const added: Draft[] = [];
    for (const file of chosen) {
      const type = mediaTypeOf(file.name);
      const localId = `L${nextLocalId++}`;
      const limitMb = type === "video" ? MEDIA_LIMITS.maxVideoMb : MEDIA_LIMITS.maxPhotoMb;
      const problem = !type
        ? "Not a supported photo or video file."
        : file.size > limitMb * 1024 * 1024
          ? `Too big (the limit is ${limitMb} MB).`
          : file.size === 0
            ? "The file is empty."
            : "";
      added.push({
        localId,
        kind,
        name: file.name,
        type: type || "photo",
        status: problem ? "failed" : "uploading",
        error: problem || undefined,
        progress: 0,
        seconds: type === "video" ? MEDIA_LIMITS.videoSeconds : MEDIA_LIMITS.photoSeconds,
        note: "",
      });
      // One file at a time, in the order chosen.
      if (!problem) queue.current = queue.current.then(() => uploadOne(localId, file));
    }
    // Known to the upload queue at once, before the next render.
    itemsRef.current = [...itemsRef.current, ...added];
    setItems((list) => shareTotal([...list, ...added], kind));
  };

  const remove = (item: Draft) => {
    discard([item]);
    setItems((list) => shareTotal(list.filter((d) => d.localId !== item.localId), item.kind));
  };

  const move = (item: Draft, step: -1 | 1) =>
    setItems((list) => {
      const group = list.filter((d) => d.kind === item.kind);
      const at = group.findIndex((d) => d.localId === item.localId);
      const swapWith = group[at + step];
      if (!swapWith) return list;
      return list.map((d) => (d.localId === item.localId ? swapWith : d.localId === swapWith.localId ? item : d));
    });

  const ready = MEDIA_KINDS.flatMap((kind) => items.filter((d) => d.kind === kind && d.status === "ready"));
  const uploading = items.some((d) => d.status === "uploading");
  // Only possible with an earlier version's files (made before the limit): remove some first.
  const overSection = sectionOverLimit(items.filter((d) => d.status !== "failed"));
  const mediaSeconds = ready.reduce((sum, d) => sum + d.seconds, 0);
  // With no rival files, the Competitor total is how long the comparison card stays on screen.
  const cardSeconds = ready.some((d) => d.kind === "competitor") ? null : clampCardSeconds(totals.competitor);
  const plannedSeconds = mediaSeconds + (cardSeconds || 0);
  // A faster voice says the same words in less time.
  const presetSeconds = Math.round((LENGTH_PRESETS[preset].maxWords / WORDS_PER_MINUTE / VOICE_SPEED_FACTORS[voiceSpeed]) * 60);
  const keywordList = parseKeywords(keywords);

  const create = async () => {
    if (!target) return;
    setStarting(true);
    try {
      const res = await axios.post(API, {
        post_id: target.id,
        length_preset: preset,
        media: ready.map((d) => ({
          kind: d.kind,
          type: d.type,
          key: d.key,
          thumb_key: d.thumb_key,
          seconds: d.seconds,
          note: d.note,
          width: d.width,
          height: d.height,
          duration: d.duration,
        })),
        keywords: keywordList,
        comparison_seconds: cardSeconds,
        voice,
        sync,
        voice_speed: voiceSpeed,
        picture_speed: pictureSpeed,
      });
      router.push(`/admin/ai-powered/review-videos/${res.data.id}`);
    } catch (err: any) {
      toast.error(err?.response?.data?.error || "Could not start the video");
      setStarting(false);
    }
  };

  return (
    <Modal
      show={!!target}
      onHide={close}
      size="lg"
      scrollable
      centered
      // While files upload, only the Cancel button closes the form (it also stops the uploads).
      backdrop={starting || uploading ? "static" : true}
      keyboard={!starting && !uploading}
    >
      <Modal.Header closeButton={!starting}>
        <Modal.Title>Create review video</Modal.Title>
      </Modal.Header>
      <Modal.Body>
        <p className="mb-3 fw-semibold">{target?.title}</p>

        <Form.Label className="fw-semibold">Length</Form.Label>
        <div className="mb-3">
          {(Object.keys(LENGTH_PRESETS) as LengthPreset[]).map((key) => (
            <Form.Check
              key={key}
              inline
              type="radio"
              id={`preset-${key}`}
              name="preset"
              label={LENGTH_PRESETS[key].label}
              checked={preset === key}
              onChange={() => setPreset(key)}
            />
          ))}
        </div>

        <Form.Label className="fw-semibold">Voiceover</Form.Label>
        <div className="mb-3">
          {(["male", "female"] as const).map((gender) => {
            // Keeps a voice of that kind chosen for the last version; otherwise the standard one.
            const pick = VOICE_GENDERS[voice] === gender ? voice : gender === "male" ? DEFAULT_VOICE : DEFAULT_FEMALE_VOICE;
            return (
              <Form.Check
                key={gender}
                inline
                type="radio"
                id={`voice-${gender}`}
                name="voice"
                label={`${gender === "male" ? "Male" : "Female"} (${voiceName(pick)})`}
                checked={VOICE_GENDERS[voice] === gender}
                disabled={starting}
                onChange={() => setVoice(pick)}
              />
            );
          })}
          {VOICE_GENDERS[voice] === "neutral" && (
            <Form.Check inline type="radio" id="voice-neutral" name="voice" label={`Neutral (${voiceName(voice)})`} checked readOnly />
          )}
          <div className="small text-muted">Other voices can be tried in the editor afterwards.</div>
        </div>

        <Form.Label className="fw-semibold">Voice speed</Form.Label>
        <div className="mb-3">
          {SPEEDS.map((speed) => (
            <Form.Check
              key={speed}
              inline
              type="radio"
              id={`voice-speed-${speed}`}
              name="voice-speed"
              label={SPEED_LABELS[speed]}
              checked={voiceSpeed === speed}
              disabled={starting}
              onChange={() => setVoiceSpeed(speed)}
            />
          ))}
          <div className="small text-muted">{VOICE_SPEED_HELP[voiceSpeed]} You can change it in the editor and render again.</div>
        </div>

        <Form.Label className="fw-semibold">Picture speed</Form.Label>
        <div className="mb-3">
          {SPEEDS.map((speed) => (
            <Form.Check
              key={speed}
              inline
              type="radio"
              id={`picture-speed-${speed}`}
              name="picture-speed"
              label={SPEED_LABELS[speed]}
              checked={pictureSpeed === speed}
              disabled={starting}
              onChange={() => setPictureSpeed(speed)}
            />
          ))}
          <div className="small text-muted">{PICTURE_SPEED_HELP[pictureSpeed]}</div>
        </div>

        <div className="fw-semibold">Your own photos and videos (optional)</div>
        <p className="text-muted small mb-2">
          Up to {MEDIA_LIMITS.perSection} photos and videos in each section. Each one becomes a scene that lasts
          the seconds you set; the voiceover is written to fit (about 2 words a second). Set a
          section&apos;s Total and it is shared evenly between its files. Anything you leave empty is made from
          the article&apos;s photos, as before.
          {prefilling && " Loading the previous version's media..."}
        </p>

        {MEDIA_KINDS.map((kind) => {
          const group = items.filter((d) => d.kind === kind);
          const live = group.filter((d) => d.status !== "failed");
          const sum = live.reduce((total, d) => total + d.seconds, 0);
          // With files, the box shows what they add up to; without, the total chosen (or Auto).
          const shown = live.length ? sum : totals[kind];
          const hint = totalHint(kind, live.length, totals[kind], sum, voiceSpeed);
          const { perSection } = MEDIA_LIMITS;
          const full = live.length >= perSection;
          const over = live.length - perSection;
          const addOff = starting || prefilling || full;
          return (
            <div key={kind} className="border rounded p-2 mb-2">
              <div className="d-flex flex-wrap align-items-center justify-content-between gap-2">
                <div style={{ flex: "1 1 260px" }}>
                  <span className="fw-semibold">{MEDIA_KIND_LABELS[kind]}</span>
                  <span className={`small ms-2 ${over > 0 ? "text-danger fw-semibold" : full ? "text-success" : "text-muted"}`}>
                    {live.length} of {perSection}
                  </span>
                  <div className="small text-muted">{KIND_HELP[kind]}</div>
                </div>
                <div className="d-flex align-items-center gap-2">
                  <div className="d-flex align-items-center gap-1">
                    <Form.Label htmlFor={`total-${kind}`} className="small mb-0 text-nowrap">
                      Total
                    </Form.Label>
                    <Form.Select
                      id={`total-${kind}`}
                      size="sm"
                      style={{ width: 86 }}
                      value={shown ?? ""}
                      disabled={starting || prefilling}
                      onChange={(e) => setTotal(kind, e.target.value === "" ? null : Number(e.target.value))}
                    >
                      <option value="">Auto</option>
                      {totalChoices(kind, live.length, shown).map((n) => (
                        <option key={n} value={n}>
                          {n}
                        </option>
                      ))}
                    </Form.Select>
                    <span className="small text-muted">sec</span>
                  </div>
                  <Form.Label
                    className={`btn btn-outline-primary btn-sm mb-0 text-nowrap${addOff ? " disabled" : ""}`}
                    title={full ? `Full: up to ${perSection} photos and videos in each section` : undefined}
                  >
                    + Add photos / videos
                    <input
                      type="file"
                      accept={ACCEPT}
                      multiple
                      hidden
                      disabled={addOff}
                      onChange={(e) => {
                        addFiles(kind, e.target.files);
                        e.target.value = "";
                      }}
                    />
                  </Form.Label>
                </div>
              </div>
              {hint && <div className="small text-primary mt-1">{hint}</div>}
              {over > 0 && (
                <div className="small text-danger mt-1">
                  Remove {over} to create the video: each section takes up to {perSection} photos and videos.
                </div>
              )}

              {group.map((item, index) => (
                <div key={item.localId} className="d-flex align-items-start gap-2 mt-2 pt-2 border-top">
                  <div style={{ width: 96, flex: "0 0 96px" }}>
                    {item.thumb_url ? (
                      <img src={item.thumb_url} alt="" width={96} height={54} style={{ objectFit: "cover", borderRadius: 4 }} />
                    ) : (
                      <div className="bg-light border rounded small text-muted d-flex align-items-center justify-content-center" style={{ width: 96, height: 54 }}>
                        {item.type === "video" ? "Video" : "Photo"}
                      </div>
                    )}
                    <Badge bg={item.type === "video" ? "dark" : "secondary"} className="mt-1">
                      {item.type === "video" ? `Video${item.duration ? ` ${Math.round(item.duration)}s` : ""}` : "Photo"}
                    </Badge>
                  </div>

                  <div className="flex-grow-1" style={{ minWidth: 0 }}>
                    <div className="small text-truncate" title={item.name}>{item.name}</div>
                    {item.status === "uploading" && (
                      <ProgressBar now={Math.round(item.progress * 100)} label={`${Math.round(item.progress * 100)}%`} className="my-1" style={{ height: 14 }} />
                    )}
                    {item.status === "failed" && <div className="small text-danger">{item.error}</div>}
                    {item.status === "ready" && (
                      <div className="d-flex flex-wrap align-items-center gap-2 mt-1">
                        <Form.Control
                          size="sm"
                          placeholder={kind === "competitor" ? "Which model? e.g. Tata Signa 2830.K" : "What it shows (optional)"}
                          value={item.note}
                          maxLength={120}
                          onChange={(e) => update(item.localId, { note: e.target.value })}
                          style={{ flex: "1 1 220px" }}
                        />
                        <div className="d-flex align-items-center gap-1">
                          <Form.Select
                            size="sm"
                            value={item.seconds}
                            onChange={(e) => changeSeconds(item, clampSeconds(e.target.value, item.seconds))}
                            style={{ width: 76 }}
                            aria-label="Seconds"
                          >
                            {SECOND_CHOICES.map((n) => (
                              <option key={n} value={n}>
                                {n}
                              </option>
                            ))}
                          </Form.Select>
                          <span className="small text-muted text-nowrap">
                            sec · up to {mediaWordLimit(item.seconds, voiceSpeed)} words
                            {item.type === "video" && item.duration && item.seconds > item.duration + 0.5 ? " · clip repeats" : ""}
                          </span>
                        </div>
                      </div>
                    )}
                  </div>

                  <div className="d-flex flex-column gap-1">
                    <div className="btn-group btn-group-sm">
                      <Button variant="outline-secondary" disabled={index === 0} onClick={() => move(item, -1)} title="Move up">
                        ↑
                      </Button>
                      <Button variant="outline-secondary" disabled={index === group.length - 1} onClick={() => move(item, 1)} title="Move down">
                        ↓
                      </Button>
                    </div>
                    <Button size="sm" variant="outline-danger" onClick={() => remove(item)}>
                      Remove
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          );
        })}

        {(ready.length > 0 || cardSeconds) && (
          <div className={`small mb-2 ${plannedSeconds > presetSeconds ? "text-danger" : "text-muted"}`}>
            {ready.length > 0 &&
              `Your photos and videos: ${ready.length} item${ready.length === 1 ? "" : "s"}, ${mediaSeconds} seconds. `}
            {cardSeconds && `Comparison card: ${cardSeconds} seconds. `}
            {plannedSeconds > presetSeconds &&
              `That is longer than the chosen length (up to ${Math.round(presetSeconds / 60)} min), so the video will run longer. Choose a longer length or fewer seconds.`}
          </div>
        )}

        {(ready.length > 0 || cardSeconds) && (
          <div className="border rounded p-2 mb-2">
            <div className="fw-semibold small mb-1">When a voiceover and its scene&apos;s seconds don&apos;t match</div>
            {SYNC_MODES.map((mode) => (
              <Form.Check
                key={mode}
                type="radio"
                id={`sync-${mode}`}
                name="sync"
                label={
                  <>
                    {SYNC_MODE_LABELS[mode]}
                    {mode === DEFAULT_SYNC_MODE && <span className="text-muted"> (standard)</span>}
                    <span className="d-block small text-muted">{SYNC_MODE_HELP[mode]}</span>
                  </>
                }
                checked={sync === mode}
                disabled={starting}
                onChange={() => setSync(mode)}
              />
            ))}
          </div>
        )}

        <Form.Group className="mt-3">
          <Form.Label className="fw-semibold mb-1">Keywords (optional)</Form.Label>
          <Form.Control
            placeholder="e.g. BS6 truck, fuel efficiency, Ashok Leyland, 14-wheeler"
            value={keywords}
            onChange={(e) => setKeywords(e.target.value)}
          />
          <Form.Text>
            Separate with commas. Claude works them naturally into the voiceover and on-screen text.
            {keywordList.length > 0 && ` ${keywordList.length} keyword${keywordList.length === 1 ? "" : "s"}.`}
          </Form.Text>
        </Form.Group>

        <p className="text-muted small mt-3 mb-0">
          Claude checks the article (searching the web for anything missing, including the rivals for the
          comparison) and writes the script, then the 16:9 and 9:16 videos are made, with no more clicks. This
          usually takes {TYPICAL_MINUTES.oneClick[preset]} minutes in total. You can leave the page and come back.
          Afterwards you can edit the script, change the voice and render again.
        </p>
      </Modal.Body>
      <Modal.Footer>
        {uploading && <span className="small text-muted me-auto">Uploading... wait for it to finish.</span>}
        <Button variant="secondary" disabled={starting} onClick={close}>
          Cancel
        </Button>
        <Button variant="success" disabled={starting || uploading || prefilling || !target || !!overSection} onClick={create}>
          {starting ? "Starting..." : "Create video"}
        </Button>
      </Modal.Footer>
    </Modal>
  );
}
