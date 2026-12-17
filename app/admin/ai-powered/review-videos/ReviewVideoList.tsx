/* eslint-disable react-hooks/exhaustive-deps */
/* eslint-disable @next/next/no-img-element */
"use client";

import React, { useEffect, useState } from "react";
import Link from "next/link";
import axios from "axios";
import { Badge, Button, Form, InputGroup } from "react-bootstrap";
import { formatDate } from "@/components/Time";
import CreateVideoDialog, { type CreateTarget } from "./CreateVideoDialog";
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
  const [rows, setRows] = useState<Row[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [searchInput, setSearchInput] = useState("");
  const [search, setSearch] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [startFor, setStartFor] = useState<CreateTarget | null>(null);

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

  return (
    <div className="my-3">
      <div className="d-flex flex-wrap align-items-center justify-content-between gap-2 mb-2">
        <h4 className="mb-0">Review Videos</h4>
        <Link href="/admin/article/create?review=1" className="btn btn-primary">
          + New review article
        </Link>
      </div>
      <p className="text-muted">
        Articles marked as reviews. Click Create video, add your own photos, videos and keywords
        if you have them, and the finished videos are made for you: Claude researches anything
        missing (rivals included) and writes the script, then the 16:9 and 9:16 MP4s are
        rendered. You can edit the script and render again afterwards. To write a new review,
        click New review article: you come back here once it is saved. Mark existing articles
        as reviews with the Review tick box on the article form, or from{" "}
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
                    onClick={() => setStartFor({ id: row.id, title: row.title, video_id: row.video_id })}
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

      <CreateVideoDialog target={startFor} onClose={() => setStartFor(null)} />
    </div>
  );
}
