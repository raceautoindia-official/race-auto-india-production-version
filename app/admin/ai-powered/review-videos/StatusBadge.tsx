"use client";

import React from "react";
import { Badge } from "react-bootstrap";

const STATUS: Record<string, { label: string; bg: string }> = {
  researching: { label: "Researching", bg: "info" },
  facts_ready: { label: "Facts to approve", bg: "warning" },
  scripting: { label: "Writing script", bg: "info" },
  script_ready: { label: "Script ready", bg: "success" },
  render_queued: { label: "Queued for render", bg: "secondary" },
  rendering: { label: "Rendering", bg: "info" },
  done: { label: "Video ready", bg: "primary" },
  failed: { label: "Failed", bg: "danger" },
};

export function StatusBadge({ status }: { status: string }) {
  const s = STATUS[status] || { label: status || "Unknown", bg: "secondary" };
  return (
    <Badge bg={s.bg} text={s.bg === "warning" ? "dark" : undefined}>
      {s.label}
    </Badge>
  );
}
