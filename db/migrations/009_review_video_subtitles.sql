-- Phase 4 of review videos: subtitles.
-- Run after 008_review_video_render.sql.

ALTER TABLE review_videos
  -- Burn subtitles into the videos (the editor's choice when rendering).
  ADD COLUMN subtitles TINYINT(1) NOT NULL DEFAULT 1 AFTER voice,
  -- The .srt subtitle file of the current render, for uploading captions to YouTube.
  ADD COLUMN subtitles_key VARCHAR(1024) NULL AFTER thumbnail_key;
