-- Add fields for semantic search: summary, key excerpts, combined search_text, and embedding.
-- search_text = title + author + categories + summary + excerpts (embedded for similarity search).
ALTER TABLE gutenberg_catalog ADD COLUMN IF NOT EXISTS summary TEXT;
ALTER TABLE gutenberg_catalog ADD COLUMN IF NOT EXISTS excerpts TEXT;
ALTER TABLE gutenberg_catalog ADD COLUMN IF NOT EXISTS search_text TEXT;
ALTER TABLE gutenberg_catalog ADD COLUMN IF NOT EXISTS embedding vector(384);

-- Vector index for similarity search (create after embedding catalog; optional for small catalogs)
-- Uncomment and run when you have embedded rows: CREATE INDEX idx_gutenberg_catalog_embedding ON gutenberg_catalog USING ivfflat (embedding vector_cosine_ops) WITH (lists = 100);
