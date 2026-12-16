/* eslint-disable react-hooks/exhaustive-deps */
/* eslint-disable @next/next/no-img-element */
"use client";

import React, { useEffect, useState } from "react";
import Link from "next/link";
import axios from "axios";
import { useRouter } from "next/navigation";
import { Badge, Button, Form, InputGroup, Modal } from "react-bootstrap";
import { toast } from "react-toastify";
import { formatDate } from "@/components/Time";
import { LENGTH_PRESETS, TYPICAL_MINUTES, type LengthPreset } from "@/lib/reviewVideo/types";
import { StatusBadge } from "./StatusBadge";

type Row = {
  id: number;
  title: string;
  title_slug: string;
  image_small: string | null;
  created_at: string;
  post_status: number;
  video_id: number | null;
  video_status: string | null;
  video_updated_at: string | null;
  video_count: number;
};

const API = `${process.env.NEXT_PUBLIC_BACKEND_URL}api/admin/review-videos`;

export default function ReviewVideoList() {
  const router = useRouter();
  const [rows, setRows] = useState<Row[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [searchInput, setSearchInput] = useState("");
  const [search, setSearch] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [startFor, setStartFor] = useState<Row | null>(null);
  const [preset, setPreset] = useState<LengthPreset>("standard");
  const [starting, setStarting] = useState(false);

  const totalPages = Math.max(1, Math.ceil(total / pageSize));

  const load = async () => {
    setLoading(true);
    setError("");
    try {
      const res = await axios.get(API, { params: { page, q: search || undefined } });
      setRows(res.data.data);
      setTotal(res.data.total);
      setPageSize(res.data.pageSize);
    } catch (err: any) {
      setRows([]);
      setTotal(0);
      setError(err?.response?.data?.error || "Could not load review articles.");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, [page, search]);

  const startVideo = async () => {
    if (!startFor) return;
    setStarting(true);
    try {
      const res = await axios.post(API, { post_id: startFor.id, length_preset: preset });
      router.push(`/admin/ai-powered/review-videos/${res.data.id}`);
    } catch (err: any) {
      toast.error(err?.response?.data?.error || "Could not start the video");
      setStarting(false);
    }
  };

  return (
    <div className="my-3">
      <h4>Review Videos</h4>
      <p className="text-muted">
        Articles marked as reviews. Click Create video and the finished videos are made for
        you: Claude researches anything missing and writes the script, then the 16:9 and 9:16
        MP4s are rendered. You can edit the script and render again afterwards. Mark
        articles as reviews with the Review tick box on the article form, or from{" "}
        <Link href="/admin/article/reviews">Articles › Find Reviews</Link>.
      </p>

      <Form
        onSubmit={(e) => {
          e.preventDefault();
          setPage(1);
          setSearch(searchInput.trim());
        }}
        className="mb-3"
        style={{ maxWidth: 520 }}
      >
        <InputGroup>
          <Form.Control
            placeholder="Search review titles"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
          />
          <Button type="submit">Search</Button>
          {search && (
            <Button
              variant="outline-secondary"
              onClick={() => {
                setSearchInput("");
                setPage(1);
                setSearch("");
              }}
            >
              Clear
            </Button>
          )}
        </InputGroup>
      </Form>

      {error && <div className="alert alert-warning">{error}</div>}

      <div className="table-responsive">
        <table className="table table-bordered align-middle">
          <thead>
            <tr>
              <th>Review article</th>
              <th style={{ width: 170 }}>Latest video</th>
              <th style={{ width: 230 }}>Actions</th>
            </tr>
          </thead>
          <tbody>
            {!loading && rows.length === 0 && !error && (
              <tr>
                <td colSpan={3} className="text-muted text-center">
                  {search ? "No matching review articles." : "No articles are marked as reviews yet."}
                </td>
              </tr>
            )}
            {rows.map((row) => (
              <tr key={row.id}>
                <td>
                  <div className="d-flex align-items-center">
                    {row.image_small && (
                      <img
                        src={`${process.env.NEXT_PUBLIC_S3_BUCKET_URL}${row.image_small}`}
                        width={80}
                        height={45}
                        alt=""
                        style={{ objectFit: "cover" }}
                      />
                    )}
                    <div className="ms-3">
                      <div>{row.title}</div>
                      <small className="text-muted">
                        {formatDate(row.created_at)}
                        {Number(row.post_status) === 0 && (
                          <Badge bg="secondary" className="ms-2">Draft</Badge>
                        )}
                      </small>
                    </div>
                  </div>
                </td>
                <td>
                  {row.video_id ? (
                    <>
                      <StatusBadge status={row.video_status || ""} />
                      {row.video_count > 1 && (
                        <div className="small text-muted">{row.video_count} versions</div>
                      )}
                    </>
                  ) : (
                    <span className="text-muted small">None yet</span>
                  )}
                </td>
                <td>
                  {row.video_id && (
                    <Link href={`/admin/ai-powered/review-videos/${row.video_id}`}>
                      <Button size="sm" variant="primary" className="me-2 mb-1">
                        Open
                      </Button>
                    </Link>
                  )}
                  <Button
                    size="sm"
                    variant={row.video_id ? "outline-primary" : "success"}
                    className="mb-1"
                    onClick={() => {
                      setPreset("standard");
                      setStartFor(row);
                    }}
                  >
                    {row.video_id ? "New version" : "Create video"}
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {totalPages > 1 && (
        <div className="d-flex align-items-center gap-2">
          <Button variant="outline-primary" disabled={page <= 1 || loading} onClick={() => setPage(page - 1)}>
            Previous
          </Button>
          <span>
            Page {page} of {totalPages}
          </span>
          <Button
            variant="outline-primary"
            disabled={page >= totalPages || loading}
            onClick={() => setPage(page + 1)}
          >
            Next
          </Button>
        </div>
      )}

      <Modal show={!!startFor} onHide={() => !starting && setStartFor(null)} centered>
        <Modal.Header closeButton={!starting}>
          <Modal.Title>Create review video</Modal.Title>
        </Modal.Header>
        <Modal.Body>
          <p className="mb-3">{startFor?.title}</p>
          <Form.Label>Length</Form.Label>
          {(Object.keys(LENGTH_PRESETS) as LengthPreset[]).map((key) => (
            <Form.Check
              key={key}
              type="radio"
              id={`preset-${key}`}
              name="preset"
              label={LENGTH_PRESETS[key].label}
              checked={preset === key}
              onChange={() => setPreset(key)}
            />
          ))}
          <p className="text-muted small mt-3 mb-0">
            Claude checks the article (searching the web only if something is missing) and
            writes the script, then the 16:9 and 9:16 videos are made, with no more clicks.
            This usually takes {TYPICAL_MINUTES.oneClick[preset]} minutes in total and costs well under $1. You
            can leave the page and come back. Afterwards you can edit the script, change the
            voice and render again.
          </p>
        </Modal.Body>
        <Modal.Footer>
          <Button variant="secondary" disabled={starting} onClick={() => setStartFor(null)}>
            Cancel
          </Button>
          <Button variant="success" disabled={starting} onClick={startVideo}>
            {starting ? "Starting..." : "Create video"}
          </Button>
        </Modal.Footer>
      </Modal>
    </div>
  );
}
