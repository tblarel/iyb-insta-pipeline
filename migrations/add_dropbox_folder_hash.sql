-- Add dropbox_folder_hash and contact_sheet_path columns to shows table
-- Run this in your Supabase SQL editor

-- Add dropbox_folder_hash column to store hash of folder contents
ALTER TABLE shows
ADD COLUMN IF NOT EXISTS dropbox_folder_hash TEXT DEFAULT NULL;

-- Add contact_sheet_path column to track which shows have been processed
ALTER TABLE shows
ADD COLUMN IF NOT EXISTS contact_sheet_path TEXT DEFAULT NULL;

-- Add indexes for better query performance
CREATE INDEX IF NOT EXISTS idx_shows_dropbox_folder_hash ON shows(dropbox_folder_hash);
CREATE INDEX IF NOT EXISTS idx_shows_contact_sheet_path ON shows(contact_sheet_path);

-- Add comments for documentation
COMMENT ON COLUMN shows.dropbox_folder_hash IS 'SHA256 hash (first 16 chars) of sorted filename list in Dropbox folder. Used to detect changes and trigger re-processing.';
COMMENT ON COLUMN shows.contact_sheet_path IS 'Path to generated contact sheet image in Dropbox. NULL means show has not been processed yet.';
