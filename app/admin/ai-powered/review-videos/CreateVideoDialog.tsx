/* eslint-disable @next/next/no-img-element */
"use client";

import React, { useEffect, useRef, useState } from "react";
import axios from "axios";
import { useRouter } from "next/navigation";
import { Badge, Button, Form, Modal, ProgressBar } from "react-bootstrap";
import { toast } from "react-toastify";
import {
  LENGTH_PRESETS,
  MEDIA_KINDS,
  MEDIA_KIND_LABELS,
  MEDIA_LIMITS,
  TYPICAL_MINUTES,
  WORDS_PER_MINUTE,
  clampSeconds,
  mediaTypeOf,
  mediaWordLimit,
  parseKeywords,
  type LengthPreset,
  type MediaKind,
  type MediaType,
} from "@/lib/reviewVideo/types";

const API = `${process.env.NEXT_PUBLIC_BACKEND_URL}api/admin/review-videos`;
/** Files go up in pieces under 1 MB, so the web server's upload limit never blocks a video. */
const CHUNK_BYTES = 768 * 1024;

const ACCEPT = ".jpg,.jpeg,.png,.webp,.mp4,.mov,.m4v,.webm,image/jpeg,image/png,image/webp,video/mp4,video/quicktime,video/webm";

const KIND_HELP: Record<MediaKind, string> = {
  exterior: "Outside shots of the vehicle: front, side, rear, details.",
  interior: "Cabin, dashboard, seats, load area, controls.",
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

export default function CreateVideoDialog({ target, onClose }: { target: CreateTarget | null; onClose: () => void }) {
  const router = useRouter();
  const [preset, setPreset] = useState<LengthPreset>("standard");
  const [items, setItems] = useState<Draft[]>([]);
  const [keywords, setKeywords] = useState("");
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
    setItems([]);
    setKeywords("");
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
        const seconds =
          item.type === "video" && item.duration
            ? clampSeconds(Math.min(MEDIA_LIMITS.videoSeconds, Math.floor(item.duration)), MEDIA_LIMITS.videoSeconds)
            : MEDIA_LIMITS.photoSeconds;
        update(localId, {
          status: "ready",
          progress: 1,
          key: item.key,
          thumb_key: item.thumb_key,
          thumb_url: item.thumb_url,
          width: item.width,
          height: item.height,
          duration: item.duration,
          seconds,
        });
      }
    } catch (err: any) {
      if (controller.signal.aborted) return;
      update(localId, { status: "failed", error: err?.response?.data?.error || "The upload failed." });
    } finally {
      aborts.current.delete(localId);
      finishing.current.delete(localId);
    }
  };

  const addFiles = (kind: MediaKind, files: FileList | null) => {
    if (!files?.length) return;
    const room = MEDIA_LIMITS.maxItems - itemsRef.current.length;
    if (room <= 0) {
      toast.warn(`You can add up to ${MEDIA_LIMITS.maxItems} photos and videos.`);
      return;
    }
    const chosen = Array.from(files).slice(0, room);
    if (files.length > room) toast.warn(`Only the first ${room} file(s) were added (limit ${MEDIA_LIMITS.maxItems}).`);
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
    setItems((list) => [...list, ...added]);
  };

  const remove = (item: Draft) => {
    discard([item]);
    setItems((list) => list.filter((d) => d.localId !== item.localId));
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
  const mediaSeconds = ready.reduce((sum, d) => sum + d.seconds, 0);
  const presetSeconds = Math.round((LENGTH_PRESETS[preset].maxWords / WORDS_PER_MINUTE) * 60);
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

        <div className="fw-semibold">Your own photos and videos (optional)</div>
        <p className="text-muted small mb-2">
          Each one becomes a scene that lasts exactly the seconds you set; the voiceover is written to fit
          (about 2 words a second). Anything you leave empty is made from the article&apos;s photos, as before.
          {prefilling && " Loading the previous version's media..."}
        </p>

        {MEDIA_KINDS.map((kind) => {
          const group = items.filter((d) => d.kind === kind);
          return (
            <div key={kind} className="border rounded p-2 mb-2">
              <div className="d-flex align-items-center justify-content-between">
                <div>
                  <span className="fw-semibold">{MEDIA_KIND_LABELS[kind]}</span>
                  <div className="small text-muted">{KIND_HELP[kind]}</div>
                </div>
                <Form.Label className={`btn btn-outline-primary btn-sm mb-0 ms-2 text-nowrap${starting || prefilling ? " disabled" : ""}`}>
                  + Add photos / videos
                  <input
                    type="file"
                    accept={ACCEPT}
                    multiple
                    hidden
                    disabled={starting || prefilling}
                    onChange={(e) => {
                      addFiles(kind, e.target.files);
                      e.target.value = "";
                    }}
                  />
                </Form.Label>
              </div>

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
                            onChange={(e) => update(item.localId, { seconds: clampSeconds(e.target.value, item.seconds) })}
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
                            sec · up to {mediaWordLimit(item.seconds)} words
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

        {ready.length > 0 && (
          <div className={`small mb-2 ${mediaSeconds > presetSeconds ? "text-danger" : "text-muted"}`}>
            Your photos and videos: {ready.length} item{ready.length === 1 ? "" : "s"}, {mediaSeconds} seconds.
            {mediaSeconds > presetSeconds &&
              ` That is longer than the chosen length (up to ${Math.round(presetSeconds / 60)} min), so the video will run longer. Choose a longer length or fewer seconds.`}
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
        <Button variant="success" disabled={starting || uploading || prefilling || !target} onClick={create}>
          {starting ? "Starting..." : "Create video"}
        </Button>
      </Modal.Footer>
    </Modal>
  );
}
