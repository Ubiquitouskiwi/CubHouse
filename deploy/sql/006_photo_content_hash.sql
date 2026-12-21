-- Duplicate-upload check: one SHA-256 per photo, per uploading person. Run
-- after 005_site_settings.sql (and 004_video.sql where that is applied), as
-- the MIGRATION role (owner), never as the app role:
--   psql "$MIGRATION_DATABASE_URL" -v ON_ERROR_STOP=1 -f deploy/sql/006_photo_content_hash.sql
--
-- The app writes the hash into the photo document (doc->>'contentHash'); the
-- two columns below are generated from the document, so the app role needs
-- no new grant and old rows simply have NULL (they are never matched).
--   content_hash  hex SHA-256 of the file as it was sent. Not the pixels and
--                 not reversible to them, never sent to any other person.
--   uploader_id   who uploaded it (doc->>'uploadedBy').
-- Duplicates are judged per uploader, so two family members may each upload
-- the same picture. A deleted photo's row goes away, and its hash with it.
--
-- Safe to run twice. Needs PostgreSQL 12 or newer (generated columns). It
-- rewrites app_photos once; for a family-sized table that is instant. No app
-- restart ordering is needed: deploy this BEFORE or WITH the new app version
-- (the new version reads the columns).

BEGIN;

ALTER TABLE app_photos
  ADD COLUMN IF NOT EXISTS content_hash text GENERATED ALWAYS AS (doc->>'contentHash') STORED;
ALTER TABLE app_photos
  ADD COLUMN IF NOT EXISTS uploader_id text GENERATED ALWAYS AS (doc->>'uploadedBy') STORED;

CREATE INDEX IF NOT EXISTS app_photos_uploader_hash_idx
  ON app_photos (uploader_id, content_hash)
  WHERE content_hash IS NOT NULL;

COMMIT;
