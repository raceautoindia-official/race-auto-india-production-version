-- Phase 3 of review videos: voiceover and rendering.
-- Run after 007_review_videos.sql.
--
-- New statuses used in review_videos.status:
--   render_queued  waiting for the video worker
--   rendering      the worker is making the videos
--   done           videos are ready and match the current script
-- A failed render sets status = 'failed' and failed_step = 'render'.

ALTER TABLE review_videos
  ADD COLUMN voice VARCHAR(32) NULL AFTER script_instructions,
  ADD COLUMN render_progress VARCHAR(255) NULL AFTER voice,
  ADD COLUMN render_started_at TIMESTAMP NULL AFTER render_progress,
  ADD COLUMN rendered_at TIMESTAMP NULL AFTER render_started_at,
  -- SHA-1 of the script_json the current videos were made from.
  ADD COLUMN rendered_hash CHAR(40) NULL AFTER rendered_at,
  ADD COLUMN output_landscape_key VARCHAR(1024) NULL AFTER rendered_hash,
  ADD COLUMN output_portrait_key VARCHAR(1024) NULL AFTER output_landscape_key,
  ADD COLUMN thumbnail_key VARCHAR(1024) NULL AFTER output_portrait_key,
  ADD COLUMN duration_seconds DECIMAL(8,2) NULL AFTER thumbnail_key,
  -- Seconds of voiceover generated, across all renders (for the cost estimate).
  ADD COLUMN voice_seconds DECIMAL(10,2) NOT NULL DEFAULT 0 AFTER web_searches;
