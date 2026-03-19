-- Add content column for raw text (for DBs created before this existed)
ALTER TABLE documents ADD COLUMN IF NOT EXISTS content TEXT;
