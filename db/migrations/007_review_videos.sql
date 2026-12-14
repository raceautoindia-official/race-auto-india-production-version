-- Migration: review_videos table (review-video feature, phase 2)
-- Run this once against the race_news database, after 006_post_review_flag.sql.
--
-- One row per video attempt for an article. An article can have several rows
-- (regenerated or alternative versions); the newest row is shown by default.
--
-- status values:
--   researching   Claude is checking the article and searching the web for gaps
--   facts_ready   web facts found; waiting for an editor to approve them
--   scripting     Claude is writing the scene-by-scene script
--   script_ready  script written; editor can edit it (rendering comes in phase 3)
--   failed        a step failed; see failed_step and error_message
--
-- research_json and script_json hold JSON as text (LONGTEXT rather than JSON so
-- this works the same on MySQL and MariaDB).
--
-- Additive only: no existing table is modified.

CREATE TABLE IF NOT EXISTS review_videos (
  id                   INT AUTO_INCREMENT PRIMARY KEY,
  post_id              INT          NOT NULL,
  status               VARCHAR(32)  NOT NULL DEFAULT 'researching',
  length_preset        VARCHAR(16)  NOT NULL DEFAULT 'standard',   -- short | standard | long
  research_json        LONGTEXT     NULL,
  script_json          LONGTEXT     NULL,
  script_instructions  TEXT         NULL,       -- optional editor notes for a regenerated script
  failed_step          VARCHAR(32)  NULL,       -- research | script
  error_message        TEXT         NULL,
  input_tokens         INT          NOT NULL DEFAULT 0,   -- Claude usage, summed over all steps
  output_tokens        INT          NOT NULL DEFAULT 0,
  web_searches         INT          NOT NULL DEFAULT 0,
  created_by           INT          NULL,
  created_at           TIMESTAMP    DEFAULT CURRENT_TIMESTAMP,
  updated_at           TIMESTAMP    DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,

  KEY idx_post   (post_id),
  KEY idx_status (status)
);
