/* eslint-disable react-hooks/exhaustive-deps */
"use client";

import React, { useEffect, useState } from "react";
import Link from "next/link";
import Image from "next/image";
import axios from "axios";
import { Button, Form, InputGroup } from "react-bootstrap";
import { toast } from "react-toastify";
import { formatDate } from "@/components/Time";

type Suggestion = {
  id: number;
  title: string;
  title_slug: string;
  image_small: string | null;
  created_at: string;
  sub_category: string | null;
};

const ReviewSuggestions = () => {
  const [rows, setRows] = useState<Suggestion[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const [searchInput, setSearchInput] = useState("");
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const totalPages = Math.max(1, Math.ceil(total / pageSize));

  const load = async () => {
    setLoading(true);
    setError("");
    try {
      const res = await axios.get(
        `${process.env.NEXT_PUBLIC_BACKEND_URL}api/admin/review/suggestions`,
        { params: { page, q: search || undefined } }
      );
      setRows(res.data.data);
      setTotal(res.data.total);
      setPageSize(res.data.pageSize);
      setSelected(new Set());
    } catch (err: any) {
      setRows([]);
      setTotal(0);
      setError(
        err?.response?.data?.error || "Could not load articles. Please try again."
      );
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, [page, search]);

  const toggleOne = (id: number) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const allOnPageSelected =
    rows.length > 0 && rows.every((row) => selected.has(row.id));

  const toggleAll = () => {
    setSelected(allOnPageSelected ? new Set() : new Set(rows.map((r) => r.id)));
  };

  const markSelected = async () => {
    if (selected.size === 0) return;
    setSaving(true);
    try {
      const res = await axios.put(
        `${process.env.NEXT_PUBLIC_BACKEND_URL}api/admin/review/flag`,
        { ids: Array.from(selected), is_review: 1 }
      );
      toast.success(`${res.data.updated} article(s) marked as review`);
      // Marked rows drop out of the list; stay on a page that still exists.
      const remaining = total - selected.size;
      const lastPage = Math.max(1, Math.ceil(remaining / pageSize));
      if (page > lastPage) setPage(lastPage);
      else load();
    } catch (err: any) {
      toast.error(err?.response?.data?.error || "Failed to mark articles");
    } finally {
      setSaving(false);
    }
  };

  const applySearch = (e?: React.FormEvent) => {
    e?.preventDefault();
    setPage(1);
    setSearch(searchInput.trim());
  };

  const clearSearch = () => {
    setSearchInput("");
    setPage(1);
    setSearch("");
  };

  return (
    <div className="my-3">
      <Link href="/admin/article">
        <button className="btn btn-secondary mb-3">Back to articles</button>
      </Link>
      <h4>Find old reviews</h4>
      <p className="text-muted mb-3">
        {search ? (
          <>Published articles not yet marked as reviews whose title contains &ldquo;{search}&rdquo;.</>
        ) : (
          <>
            Published articles not yet marked as reviews whose title looks like a
            review (&ldquo;review&rdquo;, &ldquo;road test&rdquo;, &ldquo;test
            drive&rdquo;, &ldquo;first drive&rdquo;, &ldquo;first ride&rdquo;,
            &ldquo;track test&rdquo;). Tick the real reviews and mark them. To see
            reviews already marked, use the <strong>Type</strong> filter on the
            articles list.
          </>
        )}
      </p>

      <Form onSubmit={applySearch} className="mb-3" style={{ maxWidth: 520 }}>
        <InputGroup>
          <Form.Control
            placeholder="Or search titles, e.g. Tata Nexon"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
          />
          <Button type="submit" variant="primary">
            Search
          </Button>
          {search && (
            <Button variant="outline-secondary" onClick={clearSearch}>
              Clear
            </Button>
          )}
        </InputGroup>
      </Form>

      {error && <div className="alert alert-warning">{error}</div>}

      <div className="d-flex align-items-center gap-3 mb-2">
        <Button
          variant="success"
          disabled={selected.size === 0 || saving}
          onClick={markSelected}
        >
          {saving
            ? "Saving..."
            : selected.size > 0
            ? `Mark ${selected.size} selected as review`
            : "Mark selected as review"}
        </Button>
        <span className="text-muted">
          {loading ? "Loading..." : `${total} article(s) found`}
        </span>
      </div>

      <div className="table-responsive">
        <table className="table table-bordered align-middle">
          <thead>
            <tr>
              <th style={{ width: 40 }}>
                <Form.Check
                  type="checkbox"
                  aria-label="Select all on this page"
                  checked={allOnPageSelected}
                  onChange={toggleAll}
                  disabled={rows.length === 0}
                />
              </th>
              <th>Article</th>
              <th>Category</th>
              <th>Date</th>
            </tr>
          </thead>
          <tbody>
            {!loading && rows.length === 0 && !error && (
              <tr>
                <td colSpan={4} className="text-muted text-center">
                  No matching articles.
                </td>
              </tr>
            )}
            {rows.map((row) => (
              <tr
                key={row.id}
                onClick={() => toggleOne(row.id)}
                style={{ cursor: "pointer" }}
              >
                <td onClick={(e) => e.stopPropagation()}>
                  <Form.Check
                    type="checkbox"
                    aria-label={`Select ${row.title}`}
                    checked={selected.has(row.id)}
                    onChange={() => toggleOne(row.id)}
                  />
                </td>
                <td>
                  <div className="d-flex align-items-center">
                    {row.image_small && (
                      <Image
                        src={`${process.env.NEXT_PUBLIC_S3_BUCKET_URL}${row.image_small}`}
                        width={80}
                        height={45}
                        alt={row.title}
                      />
                    )}
                    <div className="ms-3">
                      <div>{row.title}</div>
                      <a
                        href={`/post/${row.title_slug}`}
                        target="_blank"
                        rel="noreferrer"
                        className="small"
                        onClick={(e) => e.stopPropagation()}
                      >
                        Open article
                      </a>
                    </div>
                  </div>
                </td>
                <td>{row.sub_category || "-"}</td>
                <td>{formatDate(row.created_at)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {totalPages > 1 && (
        <div className="d-flex align-items-center gap-2">
          <Button
            variant="outline-primary"
            disabled={page <= 1 || loading}
            onClick={() => setPage(page - 1)}
          >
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
    </div>
  );
};

export default ReviewSuggestions;
