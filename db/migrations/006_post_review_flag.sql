-- Migration: add a "review" flag to posts (review-video feature, phase 1)
-- Run this once against the race_news database.
--
-- Marks an article as a vehicle review so it can be listed, filtered and later
-- turned into a review video from the admin panel.
--
-- Additive only: one new column with a default, plus an index. Existing rows get
-- is_review = 0. The phase-1 code tolerates the column being absent (it logs a
-- warning and skips the flag), but run this before relying on the Reviews filter.
--
-- MySQL 8 adds a trailing column with a default as an instant metadata change, so
-- this does not rewrite or lock the posts table for long.

ALTER TABLE posts
  ADD COLUMN is_review TINYINT(1) NOT NULL DEFAULT 0;

CREATE INDEX idx_posts_is_review ON posts (is_review);
