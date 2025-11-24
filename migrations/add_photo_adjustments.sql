-- Add photo positioning and aspect ratio columns to post_candidates table
-- Run this in your Supabase SQL editor

-- Add photo_adjustments column to store image positioning data (scale, x, y for each photo)
ALTER TABLE post_candidates
ADD COLUMN IF NOT EXISTS photo_adjustments JSONB DEFAULT NULL;

-- Add aspect_ratio column to store selected aspect ratio (square, portrait, landscape)
ALTER TABLE post_candidates
ADD COLUMN IF NOT EXISTS aspect_ratio TEXT DEFAULT 'square';

-- Add caption_history column to track previous caption attempts
ALTER TABLE post_candidates
ADD COLUMN IF NOT EXISTS caption_history TEXT[] DEFAULT NULL;

-- Add indexes for better query performance
CREATE INDEX IF NOT EXISTS idx_post_candidates_aspect_ratio ON post_candidates(aspect_ratio);

-- Add comment for documentation
COMMENT ON COLUMN post_candidates.photo_adjustments IS 'JSONB object storing photo positioning data: { photoId: { scale: number, x: number, y: number } }';
COMMENT ON COLUMN post_candidates.aspect_ratio IS 'Instagram aspect ratio selection: square (1:1), portrait (4:5), or landscape (16:9)';
COMMENT ON COLUMN post_candidates.caption_history IS 'Array of previous caption drafts for AI reference when regenerating';
