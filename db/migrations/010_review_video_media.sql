-- Review videos: the editor's own photos and video clips, and keywords.
-- Run after 009_review_video_subtitles.sql.
--
-- media_json  the uploads chosen on the Create video form, as JSON text: exterior,
--             interior and competitor photos or clips, each with how many seconds
--             it shows and an optional note. The files themselves are in S3 under
--             uploads/review-videos/media/.
-- keywords    comma-separated words the script should work into the narration.
--
-- Additive only: existing rows keep working (both columns start empty).

ALTER TABLE review_videos
  ADD COLUMN media_json MEDIUMTEXT NULL AFTER script_instructions,
  ADD COLUMN keywords   TEXT       NULL AFTER media_json;
