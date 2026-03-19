-- Optional: track document source (e.g. Gutenberg) to avoid re-ingesting and to filter.
ALTER TABLE documents ADD COLUMN IF NOT EXISTS source_type TEXT;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS source_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_documents_source
  ON documents (source_type, source_id) WHERE source_type IS NOT NULL AND source_id IS NOT NULL;
